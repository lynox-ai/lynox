/**
 * A Shopify store as the source of a bulk run: its products listed, and each product's
 * before-image read, through the store's GraphQL API with the engine's own read documents
 * (`shopify-graphql.ts`). This module turns what the store answers into what the run records;
 * it sends nothing. What an answer is decides a fixed reason, and nothing of the store's text
 * reaches the model or a log.
 *
 * A list is read by id, not by page number: each page asks for the products after the last id
 * recorded (`id:>N`, ascending), so a read that goes on in a later tick neither repeats nor
 * skips. That holds only while the store answers in id order — a page that does not is refused
 * (`order`), not repaired.
 *
 * The before-image is the product's fields made flat: `title`, `descriptionHtml`, and the SEO
 * title and description as `seo_title` and `seo_description`. These are the only fields a
 * Shopify run's after-state may name.
 */
import { isPlainObject, type ExternalClient, type ExternalRead, type TargetIo } from './bulk-external.js';
import { BulkWriterHalt } from './bulk-apply.js';
import type { BulkInvalidReason, BulkRunStatus, ListPageImage, ListPageItem } from './bulk-ledger.js';
import type { BulkNotices, ShopifyFilterKind } from './bulk-notices.js';
import {
  SHOPIFY_LIST_PAGE_SIZE, SHOPIFY_MEDIA_LIST_PAGE_SIZE, SHOPIFY_METAFIELD_NAMESPACE, asciiLower, isShopifyMetafieldDigest, isShopifyMetafieldType, shopifyFilterValueCheck,
  mediaImageGidNumber, productGidNumber, shopifyFilterValues, shopifyMetafieldField, shopifyMetafieldKeyOf, shopifyMetafieldKeysOf, type ShopifyListFilterValue, type ShopifyWrite, type ShopifyWriteForm,
} from './shopify-graphql.js';
import { BULK_HALT_REASONS, type BulkMetafieldBinding } from './bulk-ledger.js';
import { isFeatureEnabled } from './features.js';
import { presetStoreHost, SHOPIFY_CONSENT_VERSION, SHOPIFY_TRANSLATION_CONSENT_VERSIONS } from './oauth-presets.js';
import { shopifyLocaleStanding, shopifyTranslationField, shopifyTranslationKeyOf, shopifyTranslationReadAnswer, type ShopifyTranslationReadAnswer } from './shopify-translation-shape.js';
import { shopifyTranslationTargetKey, shopifyTranslationTargetOf } from './shopify-graphql.js';
import type { ApiProfile } from './api-store.js';
import { MANDATE_TAG_PREFIX, isMandateTag } from './request-principal.js';

/**
 * What the store connection for `host` allows the bulk image form (`fileUpdate`):
 * - `writable`: the engine's own Shopify connection to that store (`presetStoreHost`, the same
 *   profile the write attaches) ASKED for `write_files` — so the owner confirmed it on the consent
 *   page before the link — and its grant, as Shopify answered it, holds it. A grant alone is not
 *   enough: Shopify grants the app's configured scopes whatever the link asked for, so
 *   `write_files` can arrive without the owner ever having confirmed it in lynox.
 * - `not_asked`: that connection never asked for `write_files`, so asking for it would change
 *   something: a new link with it in the scope.
 * - `not_granted`: it asked and Shopify did not grant it, or no grant names what was granted. A
 *   new link would ask for the same, so nothing is offered.
 * - `no_connection`: no single Shopify connection of this engine maps to `host` — none, another
 *   kind of profile, or one for another store. Nothing is known about what was asked or granted,
 *   so neither a refusal by Shopify nor a new link is the thing to say.
 * - `revoked`: Shopify ended the connection's authorization (`oauth_grant.state`, the verdict
 *   `fetch_token` records). No write gets through until the store is connected again, so what was
 *   asked or granted does not matter yet.
 * - `unbound`: the connection's token is not bound to the store (`oauth_grant.store_binding`
 *   absent): it came into the slot some other way than the connect callback, which alone writes
 *   the binding. The write refuses every request on it (`http.ts`, step 7) until the store is
 *   connected again.
 * - `expired`: a refresh of the connection's token failed (`oauth_grant.state` `refresh-dead`,
 *   which the refresh writes and which also drops the binding). It is written for several causes
 *   (for example the store refused the token, its answer was not usable, the vault changed meanwhile)
 *   and the grant does not record which, so no cause is named; only a new connect helps, since
 *   no refresh runs without the binding. Checked before the binding, which that refresh took away.
 * The dead states come before the scope: on a connection that cannot write at all, adding a
 * scope changes nothing.
 */
export type ShopifyMediaAccess = 'writable' | 'not_asked' | 'not_granted' | 'no_connection' | 'revoked' | 'expired' | 'unbound';

export function shopifyMediaAccess(profile: Pick<ApiProfile, 'base_url' | 'auth' | 'oauth_grant'> | undefined, host: string): ShopifyMediaAccess {
  // Only the Shopify preset derives its API host from the store (`apiOnDerivedHost`), so a match is that preset.
  if (profile === undefined || presetStoreHost(profile) !== host) return 'no_connection';
  if (profile.oauth_grant?.state === 'revoked') return 'revoked';
  if (profile.oauth_grant?.state === 'refresh-dead') return 'expired';
  if (typeof profile.oauth_grant?.store_binding !== 'string') return 'unbound';
  // What the person confirmed, as the connect callback recorded it — never the profile's scope,
  // which a save changes without a consent page. A grant from before it was recorded, or a
  // record that is no list, asked for nothing: a new link would ask, so that case is offered.
  const recorded: unknown = profile.oauth_grant?.asked_scope;
  const asked = Array.isArray(recorded) ? recorded.filter((s): s is string => typeof s === 'string') : [];
  if (!asked.includes('write_files')) return 'not_asked';
  return (profile.oauth_grant?.granted_scope ?? []).includes('write_files') ? 'writable' : 'not_granted';
}

/**
 * The fields a Shopify bulk run writes whatever customer text its connection was confirmed under:
 * the ones the text before the current one named (a product's title and its SEO texts).
 */
export const SHOPIFY_FIELDS_BEFORE_CONSENT_TEXT: readonly string[] = Object.freeze(['title', 'seo_title', 'seo_description']);

/**
 * Whether a Shopify connection's grant lets a bulk run change products. Asked is what the person
 * confirmed (the grant's `asked_scope`, as the connect callback recorded it), never the profile's
 * scope, as in {@link shopifyMediaAccess}: an app can grant `write_products` that lynox never asked
 * for, and then nobody saw the consent page, which is shown only for a link that asks for a write
 * scope. A grant from before `asked_scope` was recorded, or none, or a record that is no list,
 * asked for nothing.
 * - `writable`: asked for and granted.
 * - `not_asked`: not asked for, whatever was granted. The way on is a connection that asks.
 * - `not_granted`: asked for, but the store's app did not grant it.
 */
export type ShopifyProductWriteAccess = 'writable' | 'not_asked' | 'not_granted';

export function shopifyProductWriteAccess(grant: unknown): ShopifyProductWriteAccess {
  const list = (v: unknown): string[] => Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];
  if (!isPlainObject(grant) || !list(grant['asked_scope']).includes('write_products')) return 'not_asked';
  return list(grant['granted_scope']).includes('write_products') ? 'writable' : 'not_granted';
}

/** The scopes a translation run needs, each asked for and granted: it writes translations, reads
 *  the texts it translates with their digests, and reads the store's locales. */
export const SHOPIFY_TRANSLATION_SCOPES: readonly string[] = Object.freeze(['write_translations', 'read_translations', 'read_locales']);

/**
 * Whether a Shopify connection's grant lets a run write translations. Asked is what the person
 * confirmed (`asked_scope`), as in {@link shopifyProductWriteAccess}; Shopify grants the scope for
 * every translatable text of the store, so it is read nowhere else.
 * - `writable`: every scope of {@link SHOPIFY_TRANSLATION_SCOPES} asked for and granted, and the
 *   connection confirmed under a customer text that names translations
 *   ({@link SHOPIFY_TRANSLATION_CONSENT_VERSIONS}).
 * - `not_asked`: one was not asked for, whatever was granted.
 * - `not_granted`: all were asked for, but the store's app did not grant one.
 * - `consent_not_covering`: asked and granted, but the text the person confirmed does not name the
 *   writing of translations. A grant with more than was shown writes nothing.
 * Checked on every apply call, an undo's included, before its writer is built (bulk-apply.ts).
 */
export type ShopifyTranslationWriteAccess = 'writable' | 'not_asked' | 'not_granted' | 'consent_not_covering';

export function translationWriteAccess(grant: unknown): ShopifyTranslationWriteAccess {
  const list = (v: unknown): string[] => Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : [];
  if (!isPlainObject(grant)) return 'not_asked';
  const asked = list(grant['asked_scope']);
  if (!SHOPIFY_TRANSLATION_SCOPES.every((s) => asked.includes(s))) return 'not_asked';
  const granted = list(grant['granted_scope']);
  if (!SHOPIFY_TRANSLATION_SCOPES.every((s) => granted.includes(s))) return 'not_granted';
  const recorded: unknown = grant['consent_version'];
  return typeof recorded === 'string' && SHOPIFY_TRANSLATION_CONSENT_VERSIONS.includes(recorded) ? 'writable' : 'consent_not_covering';
}

/**
 * The fields of an apply that its connection does not cover yet, sorted; empty when it covers them
 * all. A connection covers every field once it was confirmed under the current customer text
 * ({@link SHOPIFY_CONSENT_VERSION}, recorded by the connect callback as `consent_version`), or
 * under the wider text that also names translations ({@link SHOPIFY_TRANSLATION_CONSENT_VERSIONS}).
 * Under any other version, or none recorded — a grant from before it was recorded, or no grant, or a
 * record that is no string — only {@link SHOPIFY_FIELDS_BEFORE_CONSENT_TEXT} on the product form,
 * and nothing on the image form. Every field an after-state names counts, whether or not its value
 * differs: the write sends it.
 */
export function shopifyConsentBlock(
  apply: { readonly form: ShopifyWriteForm; readonly writes: readonly { readonly after: Readonly<Record<string, unknown>> }[] },
  grant: unknown,
): string[] {
  const recorded: unknown = isPlainObject(grant) ? grant['consent_version'] : undefined;
  if (recorded === SHOPIFY_CONSENT_VERSION) return [];
  // The wider text says everything the product text says, plus translations (held sentence by
  // sentence in oauth-presets-shopify.test.ts), so a consent to it is one to that too.
  if (typeof recorded === 'string' && SHOPIFY_TRANSLATION_CONSENT_VERSIONS.includes(recorded)) return [];
  const allowed = new Set(apply.form === 'shopify_product' ? SHOPIFY_FIELDS_BEFORE_CONSENT_TEXT : []);
  const fields = new Set<string>();
  for (const w of apply.writes) for (const f of Object.keys(w.after)) if (!allowed.has(f)) fields.add(f);
  return [...fields].sort();
}

/**
 * Who set up the store connection a Shopify run writes through, where a mandate did: the owner who
 * approves the run reads over whose connection lynox writes. Null for the owner's own connection,
 * and where no single Shopify connection of this engine maps to `host` (nothing to name). The person
 * is the name the mandate's grant was shown under, else the address in its tag, else null (the page
 * then says "someone"), the same order as a plan's stamp.
 */
export function shopifyConnectedBy(
  profile: Pick<ApiProfile, 'base_url' | 'auth' | 'oauth_grant'> | undefined,
  host: string,
  displayNameOf: (mandateId: string) => string | null,
): { by: string | null } | null {
  if (profile === undefined || presetStoreHost(profile) !== host) return null;
  const tag = profile.oauth_grant?.connected_by;
  if (typeof tag !== 'string' || !isMandateTag(tag)) return null;
  const mandateId = profile.oauth_grant?.connected_mandate_id;
  const display = typeof mandateId === 'string' && mandateId !== '' ? displayNameOf(mandateId) : null;
  if (display !== null && display !== '') return { by: display };
  const address = tag.slice(MANDATE_TAG_PREFIX.length);
  return { by: address === '' ? null : address };
}

/** Whether this instance reads Shopify stores in bulk runs. Asked when a run is planned and on
 *  every tick of one, so turning it off stops a run that is already under way. */
export function shopifyBulkReadEnabled(): boolean {
  return isFeatureEnabled('shopify-bulk-read');
}

/** The fields of a product's flat before-image, and so of a Shopify run's after-state. */
export const SHOPIFY_PRODUCT_FIELDS = ['title', 'descriptionHtml', 'seo_title', 'seo_description'] as const;

/**
 * The fields behind a product page's SEO title and SEO description whose text, once the after-state
 * is written, holds an `&` more often than it does now. A theme may escape `page_title` and
 * `page_description` twice, and then the browser tab and a search result show `&amp;` (measured on
 * one theme, not on every one). lynox cannot tell which theme does, so the preview names the target
 * and refuses nothing: "A & B" is a legitimate text. Only `&` is counted, because the owner's note
 * names only `&`; a `<` or `>` a theme shows the same way is not marked.
 *
 * The page's title is the SEO title, or the product's title where the SEO title is empty (measured
 * on a store), so it is that text which is compared, and the field it comes from which is named. The
 * description's own fallback, the product description where the SEO description is empty, is not
 * followed: the description is HTML, where an `&` is mostly written `&amp;`, and how a theme shows
 * the text it takes from it is not measured.
 * A product not read yet holds no before-image to compare with, and is not named.
 */
export function shopifySeoEntityFields(prior: unknown, after: unknown): string[] {
  if (!isPlainObject(after) || !isPlainObject(prior)) return [];
  const next: Record<string, unknown> = { ...prior, ...after };
  const text = (image: Record<string, unknown>, field: string): string => {
    const value = image[field];
    return typeof value === 'string' ? value : '';
  };
  const titleField = (image: Record<string, unknown>): string => (text(image, 'seo_title') !== '' ? 'seo_title' : 'title');
  const ampersands = (value: string): number => value.split('&').length - 1;
  const shown: [string, string, string][] = [
    [titleField(next), text(next, titleField(next)), text(prior, titleField(prior))],
    ['seo_description', text(next, 'seo_description'), text(prior, 'seo_description')],
  ];
  return shown.filter(([, now, was]) => ampersands(now) > ampersands(was)).map(([field]) => field);
}

/** The field of an image's before-image, and so of a media run's after-state. */
export const SHOPIFY_MEDIA_FIELDS = ['alt'] as const;

/**
 * The after-state a target is written with: `after`, and when it sets one `seo` field but not the
 * other, the other at its value in the before-image `value`. Shopify clears the `seo` field a write
 * leaves out once the other is sent (PRD shopify-preset §16.8 M10), so the pair is completed from
 * what the product holds and approved as a whole. A partner the product does not hold is added as
 * missing, which the before-image then refuses; `after` itself is returned when nothing is missing.
 */
export function shopifyPairedAfter(after: Readonly<Record<string, unknown>>, value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  const hasTitle = Object.hasOwn(after, 'seo_title');
  if (hasTitle === Object.hasOwn(after, 'seo_description')) return after;
  const partner = hasTitle ? 'seo_description' : 'seo_title';
  return { ...after, [partner]: Object.hasOwn(value, partner) ? value[partner] : undefined };
}

/** One page of the product list as read: its items for the ledger and the id the next page starts after. */
export type ShopifyListPage =
  | { readonly kind: 'page'; readonly items: readonly ListPageItem[]; readonly lastId: number; readonly count: number }
  /** `data.products.nodes` is not an array: not a page of the list. */
  | { readonly kind: 'not_a_list' }
  /** An id is not above the one before it, or not above the last id recorded. */
  | { readonly kind: 'order' };

/**
 * A page from a `shopify_products_list` answer's `data`, read after `afterId`. Every node must
 * carry a product GID whose number is above `afterId` and above the node before it; a node
 * whose id is no product GID is an invalid target and does not move the cursor, and a node out
 * of that order refuses the whole page. `count` is how many nodes the page held, for the
 * caller's "short page ends the list". On a full page, the unusable nodes after its last product
 * are left out: the next page starts after that product and holds them again, so they are
 * recorded once, from the page where they are not at the end.
 */
export function shopifyListPage(data: unknown, afterId: number): ShopifyListPage {
  const products = isPlainObject(data) ? data['products'] : undefined;
  const nodes = isPlainObject(products) ? products['nodes'] : undefined;
  if (!Array.isArray(nodes)) return { kind: 'not_a_list' };
  const items: ListPageItem[] = [];
  let last = afterId;
  for (const node of nodes) {
    if (!isPlainObject(node)) {
      items.push({ invalid: 'list_item_not_object' });
      continue;
    }
    const id = node['id'];
    if (typeof id !== 'string') {
      items.push({ invalid: id === undefined ? 'list_item_no_id' : 'list_item_bad_id' });
      continue;
    }
    const n = productGidNumber(id);
    if (n === null) {
      items.push({ invalid: 'list_item_bad_id' });
      continue;
    }
    if (n <= last) return { kind: 'order' };
    last = n;
    items.push({ key: id, id });
  }
  if (nodes.length >= SHOPIFY_LIST_PAGE_SIZE) {
    while (items.length > 0 && 'invalid' in items[items.length - 1]!) items.pop();
  }
  return { kind: 'page', items, lastId: last, count: nodes.length };
}

/**
 * The flat before-image of `gid` from a `shopify_product_read` answer's `data`, or why there is
 * none: `product: null` is a product that is gone; a product whose `id` is not the target's is
 * not the one that was listed. Only the fields of {@link SHOPIFY_PRODUCT_FIELDS} are taken, and
 * only those the answer holds; a missing one is the caller's `field_missing`.
 */
export function shopifyBeforeImage(data: unknown, gid: string): { value: Record<string, unknown> } | { invalid: BulkInvalidReason } {
  if (!isPlainObject(data) || !Object.hasOwn(data, 'product')) return { invalid: 'before_not_object' };
  const product = data['product'];
  if (product === null) return { invalid: 'not_found' };
  if (!isPlainObject(product)) return { invalid: 'before_not_object' };
  if (product['id'] !== gid) return { invalid: 'list_item_mismatch' };
  const value: Record<string, unknown> = {};
  if (Object.hasOwn(product, 'title')) value['title'] = product['title'];
  if (Object.hasOwn(product, 'descriptionHtml')) value['descriptionHtml'] = product['descriptionHtml'];
  const seo = product['seo'];
  if (isPlainObject(seo)) {
    if (Object.hasOwn(seo, 'title')) value['seo_title'] = seo['title'];
    if (Object.hasOwn(seo, 'description')) value['seo_description'] = seo['description'];
  }
  return { value };
}

/**
 * Whether a product, as the preview's `shopify_product_read` answered it, lies in the list's
 * filters (PRD shopify-preset §22.4, `not_in_filter`): each filter's field of the RAW answer
 * equals its value up to ASCII letter case. Shopify's search folds diacritics, so a search for
 * `Gemuse` lists `Gemüse` too; this check does not, and fails closed — `GEMÜSE` is not in a
 * `Gemüse` group, and an answer without the field, or with another key, is in none. A filter
 * with a list of values holds a product whose field equals any one of them, by the same rule; a
 * list with no value holds none. A list without filters holds every product it lists.
 */
export function shopifyInFilter(data: unknown, filters: Readonly<Record<string, ShopifyListFilterValue>>): boolean {
  const product = isPlainObject(data) && isPlainObject(data['product']) ? data['product'] : {};
  // `status` is answered in capitals (`ACTIVE`) and searched in small letters: ASCII case folds them.
  // A `title` holds the product whose whole title equals it, as the store's search takes it.
  const field: Readonly<Record<string, string>> = { product_type: 'productType', vendor: 'vendor', status: 'status', title: 'title' };
  return Object.entries(filters).every(([key, value]) => {
    const name = Object.hasOwn(field, key) ? field[key]! : null;
    const held = name === null ? undefined : product[name];
    // A value the rule does not take (a stored source no parse built) holds no product.
    if (!shopifyFilterValueCheck(key)(value)) return false;
    return typeof held === 'string' && shopifyFilterValues(value).some((v) => asciiLower(held) === asciiLower(v));
  });
}

/** Which filters a Shopify list has, for the sentences below; null for a list without filters. */
function filterKind(filters: Readonly<Record<string, ShopifyListFilterValue>>): ShopifyFilterKind | null {
  const type = filters['product_type'] !== undefined;
  const vendor = filters['vendor'] !== undefined;
  const status = filters['status'] !== undefined;
  // Products named by title: the title stands alone (`isShopifyListFilters`).
  if (filters['title'] !== undefined) return 'title';
  // A status alone: the group is the whole store, so only the status can be to blame.
  if (!type && !vendor) return status ? 'status' : null;
  // A group read among one status may match none for either reason: neither is named as the one,
  // and its sentence is the same for one value or several.
  if (status) return 'group_status';
  // With both, each value may match products while the pair matches none: no value is to blame.
  return type && vendor ? 'both' : type ? 'product_type' : 'vendor';
}

/**
 * What a filtered Shopify list that matched no product tells the model and the owner, by the
 * filters it has ({@link BulkNotices.listNoMatch}); null for a list without filters. The value is
 * not repeated: no summary of this code echoes the planner's input, and the model has it in its
 * own plan.
 */
export function shopifyNoMatchSentence(filters: Readonly<Record<string, ShopifyListFilterValue>>, say: BulkNotices): string | null {
  const kind = filterKind(filters);
  return kind === null ? null : say.listNoMatch(kind, Object.values(filters).some((v) => typeof v !== 'string'));
}

/** A title as the store's search matches it: letter case and diacritics folded (measured, M-F2). */
function searchFolded(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/**
 * The titles of a list of products named by title that no product the store listed holds, in the
 * filter's order and spelling; null for a list not named by title. `titles` are the titles the
 * preview's reads stored ({@link BulkLedger.targetTitles}), `listed` how many targets the list
 * holds. A title is found where a listed product's title matches it as the store's search does,
 * diacritics folded: a product spelled otherwise (`Grüntee` for `Gruntee`) is not named as missing,
 * though the check after the read ({@link shopifyInFilter}) leaves it out of the run, and its own
 * row says so. Null where a read kept no title (`titles` fewer than `listed`): a title only that
 * product holds would be named as one the store does not have.
 */
export function shopifyTitlesNotFound(
  filters: Readonly<Record<string, ShopifyListFilterValue>>, titles: readonly string[], listed: number,
): readonly string[] | null {
  const named = filters['title'];
  if (named === undefined || titles.length < listed) return null;
  const held = new Set(titles.map(searchFolded));
  return shopifyFilterValues(named).filter((t) => !held.has(searchFolded(t)));
}

/** What a list of products named by title adds to the summary the model reads once its preview or
 *  its judge is done: how many named titles no listed product holds, never which ({@link BulkNotices.titlesNotFound}).
 *  Empty where every title was found, the list is not named by title, or a read kept no title. */
export function shopifyTitlesNotFoundSentence(
  filters: Readonly<Record<string, ShopifyListFilterValue>>, titles: readonly string[], listed: number, say: BulkNotices,
): string {
  const missing = shopifyTitlesNotFound(filters, titles, listed);
  const named = filters['title'];
  return missing === null || missing.length === 0 || named === undefined ? '' : ` ${say.titlesNotFound(missing.length, shopifyFilterValues(named).length)}`;
}

/**
 * What a filtered list says when its search listed products and every one fell out as
 * `not_in_filter` (PRD shopify-preset §22.2 item 7, §22.4): products were found, none spelled as
 * the filter ({@link BulkNotices.listNoneLeft}), so neither the model nor the owner reads it as
 * "the store has no such products". Null otherwise: a target left out for another reason (a read
 * that failed) may have matched, and the run does not say that none did.
 */
export function shopifyNoneLeftSentence(
  filters: Readonly<Record<string, ShopifyListFilterValue>>, status: Pick<BulkRunStatus, 'total' | 'invalidReasons'> | null, say: BulkNotices,
): string | null {
  if (status === null || status.invalidReasons.not_in_filter !== status.total) return null;
  const kind = filterKind(filters);
  return kind === null ? null : say.listNoneLeft(kind, Object.values(filters).some((v) => typeof v !== 'string'));
}

/**
 * The context C of a product from the same `shopify_product_read` answer as its before-image
 * (PRD shopify-preset §20.2 item 7): each of `fields` flat, as {@link SHOPIFY_CONTEXT_FIELDS} names
 * them (`seo.title` → `seo_title`), `null` where the answer holds none, and `tags` only as a list
 * of texts. Read only, for the judge: never part of the before-image, so never compared or written.
 * Call it only on an answer {@link shopifyBeforeImage} took as the target, or, for a metafield run,
 * one {@link shopifyMetafieldBeforeImage} took (the same product, its id checked against the target).
 */
export function shopifyContextOf(data: unknown, fields: readonly string[]): Record<string, unknown> {
  const product = isPlainObject(data) && isPlainObject(data['product']) ? data['product'] : {};
  const seo = isPlainObject(product['seo']) ? product['seo'] : {};
  const text = (v: unknown): string | null => typeof v === 'string' ? v : null;
  const flat: Record<string, unknown> = {
    title: text(product['title']), descriptionHtml: text(product['descriptionHtml']),
    seo_title: text(seo['title']), seo_description: text(seo['description']),
    productType: text(product['productType']), vendor: text(product['vendor']),
    tags: Array.isArray(product['tags']) && product['tags'].every((t) => typeof t === 'string') ? product['tags'] : null,
  };
  return Object.fromEntries(fields.map((f) => [f, Object.hasOwn(flat, f) ? flat[f] : null]));
}

/**
 * How an approved Shopify run reaches a product: its read and its write go to the store's GraphQL
 * endpoint with the engine's documents (`shopify-graphql.ts`), and the run's contract grants each
 * body byte for byte (`withShopifyApply`). A read answers the flat before-image: a product that is
 * gone is `not_found`, and one that is not the target (another id, no product object) answers no
 * object, which the writer reads as changed by someone else — a conflict, never overwritten.
 */
export function shopifyTargetIo(client: ExternalClient, endpoint: string, form: ShopifyWriteForm = 'shopify_product'): TargetIo {
  const single = form === 'shopify_product' || form === 'shopify_media_alt' ? form : null;
  return {
    async read(key): Promise<ExternalRead> {
      // A translation target is no product: it is not read as one here, and nothing is sent.
      if (form === 'shopify_product_translation') return { kind: 'ok', value: null };
      const got = await client.graphqlRead(endpoint, form === 'shopify_media_alt' ? { form: 'shopify_media_read', gid: key } : { form: 'shopify_product_read', gid: key });
      if (got.kind !== 'ok') return got;
      const image = shopifyTargetBeforeImage(form, got.value, key);
      if ('invalid' in image) return image.invalid === 'not_found' ? { kind: 'not_found' } : { kind: 'ok', value: null };
      return { kind: 'ok', value: image.value };
    },
    // The metafield and translation forms write with the digests (and types, locale) their run bound,
    // which this io does not hold: it sends nothing here (fail-closed).
    write: single === null
      ? () => Promise.resolve({ kind: 'refused' })
      : (key, value, onSend, onRefused) =>
        client.graphqlWrite(endpoint, { form: single, gid: key, after: value }, undefined, onSend, onRefused),
  };
}

/** The answers to a definition read the writer handles itself: a wait, or a halt it names. */
const DEFINITION_ANSWERS_PASSED: ReadonlySet<ExternalRead['kind']> = new Set([
  'rate_limited', 'retry_after', 'no_credential', 'store_refused', 'unauthorized', 'reconnect', 'blocked', 'store_request_refused',
  'not_granted', 'unrecorded', 'secret', 'redirect', 'shop_inactive', 'form_cost',
]);

/** A metafield run's io beyond {@link TargetIo}: what its reads answered besides the values. */
export interface ShopifyMetafieldIo extends TargetIo {
  /** The digest per field the last read of `key` answered, or undefined before one. */
  digestsOf(key: string): Readonly<Record<string, string | null>> | undefined;
  /** Whether the last write to `key` found every field it was to remove already gone (`[null]`)
   *  and set nothing: the target holds the planned state, but not by this run's write. */
  foundRemoved(key: string): boolean;
}

/** Whether a write's answer is about the target it was sent for alone: the store refused or failed
 *  that request (a 403 included: the caller has an accepted set of this pass, so the access may
 *  write). Every other answer is about the run (a credential, the connection, the document) and
 *  halts it, so it is never folded into one target's failure. */
function aboutTarget(got: ExternalRead): boolean {
  switch (got.kind) {
    case 'failed': case 'graphql_error': case 'stale': case 'refused': case 'not_found': case 'not_json': case 'too_large': return true;
    case 'unauthorized': return got.status === 403;
    default: return false;
  }
}

/**
 * How an approved metafield run reaches a product, through its store's GraphQL endpoint:
 * - Before the first target of a pass, the definition of every field is read again and must
 *   still be the one the run is bound to (`types`); one that is gone or changed halts the run for
 *   good (`metafieldDefinitionRefused`), before anything is read or sent.
 * - A read answers the run's fields, and keeps the digest each answered.
 * - A write sends exactly the writes the run's grant holds for the target (`writes`, from
 *   `shopifyApplyOf`), and only for the very value the loop passes:
 *   the set first, guarded by its digests, then a removal — only while the read just before
 *   still found the run's own write in each field (`metafieldsDelete` takes no digest; checked
 *   before the set is sent, and again on a fresh read after a rate limit), a field already gone
 *   counted apart. A refused set leaves every field as it was, and its answer (a 403 too) goes
 *   to the caller as any write's. A removal that cannot follow a set that went through leaves
 *   the target half written, nothing removed: a failure whose send stays open, so the owner
 *   checks it by hand.
 */
export function shopifyMetafieldTargetIo(client: ExternalClient, endpoint: string, apply: {
  readonly writes: readonly ShopifyWrite[];
  readonly fields: readonly string[];
  readonly types: Readonly<Record<string, string>>;
  /** Targets without a write because no digest guards one: each answers as a conflict. */
  readonly unguarded?: readonly string[];
}): ShopifyMetafieldIo {
  const unguarded = new Set(apply.unguarded ?? []);
  const digests = new Map<string, Readonly<Record<string, string | null>>>();
  const removedAlready = new Set<string>();
  const removedBy = new Set<string>();
  const setBy = new Set<string>();
  // Targets whose set or removal a rate limit held back while a removal is still to come: the
  // retry reads them fresh before it compares.
  const reread = new Set<string>();
  const byKey = new Map<string, { set?: ShopifyWrite; removal?: Extract<ShopifyWrite, { op: 'delete' }> }>();
  for (const w of apply.writes) {
    if (w.form !== 'shopify_product_metafields') continue;
    const at = byKey.get(w.gid) ?? {};
    if (w.op === 'delete') at.removal = w; else at.set = w;
    byKey.set(w.gid, at);
  }
  let checked = 0;
  // A rate limit on a definition read is the writer's to wait out once; a second one before every
  // definition is checked — on the same field or the next — halts the pass rather than counting as
  // the read of the target it came before.
  let limited = false;
  const definitionsHold = async (): Promise<ExternalRead | null> => {
    for (; checked < apply.fields.length; checked++) {
      const key = shopifyMetafieldKeyOf(apply.fields[checked]!);
      if (key === null) throw new BulkWriterHalt(BULK_HALT_REASONS.contract);
      const got = await client.graphqlRead(endpoint, { form: 'shopify_metafield_definition', key });
      // A wait or a halt the writer knows is its own; any other answer says nothing about this
      // target, and the run halts until the store answers, rather than blaming the target.
      if (got.kind === 'rate_limited' || got.kind === 'retry_after') {
        if (limited) throw new BulkWriterHalt(BULK_HALT_REASONS.unavailable);
        limited = true;
        return got;
      }
      if (got.kind !== 'ok') {
        if (DEFINITION_ANSWERS_PASSED.has(got.kind)) return got;
        throw new BulkWriterHalt(BULK_HALT_REASONS.unavailable);
      }
      const binding = shopifyMetafieldDefinitionOf(got.value, key);
      if (binding === null || apply.types[key] !== binding.type) throw new BulkWriterHalt(BULK_HALT_REASONS.metafieldDefinitionRefused);
    }
    limited = false;
    return null;
  };
  const read = async (key: string): Promise<ExternalRead> => {
    const unanswered = await definitionsHold();
    if (unanswered !== null) return unanswered;
    const got = await client.graphqlRead(endpoint, { form: 'shopify_metafield_value_read', gid: key, fields: apply.fields });
    if (got.kind !== 'ok') return got;
    const image = shopifyMetafieldBeforeImage(got.value, key, apply.fields);
    if ('invalid' in image) return image.invalid === 'not_found' ? { kind: 'not_found' } : { kind: 'ok', value: null };
    digests.set(key, image.digests);
    return { kind: 'ok', value: image.value };
  };
  return {
    read,
    async write(key, value, onSend, onRefused): Promise<ExternalRead> {
      removedAlready.delete(key);
      if (unguarded.has(key)) return { kind: 'stale' };
      const at = byKey.get(key);
      if (at === undefined) return { kind: 'not_granted' };
      const planned = { ...(at.removal?.after ?? {}), ...(at.set?.after ?? {}) };
      // A field a judge did not find, on a product that has none, stays empty: its null is in the
      // target's after-state but in no write of it (`shopifyMetafieldApplyOf`), so it is not sent.
      // Every other field must be one the grant holds, with the very value it holds.
      const sent = Object.keys(value).filter((f) => !(value[f] === null && !Object.hasOwn(planned, f)));
      if (sent.length !== Object.keys(planned).length || sent.some((f) => !Object.hasOwn(planned, f) || planned[f] !== value[f])) return { kind: 'not_granted' };
      // The set goes first, so a refused set leaves every field as it was: nothing is removed
      // before the set went through. A retry of this write (after a 429) sends neither a set nor
      // a removal that went through again.
      const removalPending = at.removal !== undefined && !removedBy.has(key);
      // Whether the set went through: from here a removal that cannot follow leaves the target
      // half written, the set fields new and the removed ones as they were — a failure whose send
      // stays open, so the owner checks it by hand; never a conflict, which reads as nothing written.
      const half = (): boolean => at.set !== undefined && setBy.has(key);
      const removalHolds = (): boolean => {
        const now = digests.get(key);
        const own = at.removal!.digests;
        return now !== undefined && !Object.keys(at.removal!.after).some((f) => now[f] !== own[f]);
      };
      if (removalPending && reread.has(key)) {
        // After a wait (a rate limit on the set or on the removal) only a fresh read vouches for the
        // field. An answer that is not ok goes to the caller, which halts on it or fails the target
        // (one limited again too: the caller waits only once). One that finds no image leaves no
        // digest: a conflict, or a failure once the set went through. Nothing is removed in either
        // case; a resume (where the pass halts) or a new undo reads it fresh.
        reread.delete(key);
        digests.delete(key);
        const fresh = await read(key);
        // A refusal halts as on any read (a 403 as a refused read): the caller would take a 403
        // here as the write's own, about this target only.
        if (fresh.kind === 'unauthorized') throw new BulkWriterHalt(fresh.status === 403 ? BULK_HALT_REASONS.forbiddenRead : BULK_HALT_REASONS.unauthorized);
        if (fresh.kind !== 'ok') return fresh;
      }
      // The removal's guard is checked before the set is sent: a field someone changed since is a
      // conflict while nothing of the target is written yet.
      if (removalPending && !removalHolds()) return half() ? { kind: 'failed' } : { kind: 'stale' };
      if (at.set !== undefined && !setBy.has(key)) {
        const got = await client.graphqlWrite(endpoint, at.set, undefined, onSend, onRefused);
        // A set held back by a rate limit is sent again after the wait, and the removal's field
        // read afresh before it: the digests read before the wait no longer vouch for it.
        if ((got.kind === 'retry_after' || got.kind === 'rate_limited') && removalPending) reread.add(key);
        if (got.kind !== 'ok') return got;
        setBy.add(key);
      }
      if (removalPending) {
        const got = await client.graphqlWrite(endpoint, at.removal!, undefined, onSend, onRefused);
        // A removal held back by a rate limit is waited out like any request, and sent again only
        // against a fresh read: the digests read before the wait no longer vouch for the field.
        if (got.kind === 'retry_after' || got.kind === 'rate_limited') reread.add(key);
        // Once the set went through, an answer about this target fails it, never a conflict. Any
        // other answer (a refused credential, a lost connection, a document refused for every
        // target) goes to the caller as it came, which halts the run on it.
        if (got.kind !== 'ok') return half() && aboutTarget(got) ? { kind: 'failed' } : got;
        removedBy.add(key);
        const deleted = isPlainObject(got.value) && isPlainObject(got.value['metafieldsDelete']) ? got.value['metafieldsDelete']['deletedMetafields'] : undefined;
        // One entry per removed field, in the order sent: that field, or null where it was already gone.
        const keys = Object.keys(at.removal!.after).map((f) => shopifyMetafieldKeyOf(f)).sort();
        if (!Array.isArray(deleted) || deleted.length !== keys.length || deleted.some((d, i) => d !== null && !(isPlainObject(d) && d['ownerId'] === key && d['namespace'] === 'custom' && d['key'] === keys[i]))) return { kind: 'graphql_error' };
        if (deleted.every((d) => d === null) && !half()) removedAlready.add(key);
      }
      return { kind: 'ok', value: null };
    },
    digestsOf: (key) => digests.get(key),
    foundRemoved: (key) => removedAlready.has(key),
  };
}

/**
 * A page from a `shopify_media_list` answer's `data`, read after `afterId`: the images of the
 * products on it, as targets. The cursor is the product id, held to the order of
 * {@link shopifyListPage}; a node that is not a product with a product GID does not move it.
 * Only media of type `IMAGE` whose id is an image's GID become targets — a video or a 3D model has
 * no `alt` the write document sets, and is left out. A product whose media go past the page
 * (`hasNextPage`) adds one invalid item, so a cut list is counted, not silent. `count` is the
 * number of products the page held, for the caller's "short page ends the list"; on a full page,
 * the invalid items after its last product with an id are left out, as there. Each image carries
 * where it sits ({@link ListPageImage}), from this answer alone: its product's title, its position
 * among the product's images, how many there are only where `hasNextPage` is `false`, and the
 * product's number — so the owner reads the target by its product, never by its GID.
 */
export function shopifyMediaListPage(data: unknown, afterId: number): ShopifyListPage {
  const products = isPlainObject(data) ? data['products'] : undefined;
  const nodes = isPlainObject(products) ? products['nodes'] : undefined;
  if (!Array.isArray(nodes)) return { kind: 'not_a_list' };
  const items: ListPageItem[] = [];
  let last = afterId;
  let lastProductEnd = 0;
  for (const node of nodes) {
    if (!isPlainObject(node)) {
      items.push({ invalid: 'list_item_not_object' });
      continue;
    }
    const id = node['id'];
    const n = typeof id === 'string' ? productGidNumber(id) : null;
    if (n === null) {
      items.push({ invalid: id === undefined ? 'list_item_no_id' : 'list_item_bad_id' });
      continue;
    }
    if (n <= last) return { kind: 'order' };
    last = n;
    const media = node['media'];
    const mediaNodes = isPlainObject(media) ? media['nodes'] : undefined;
    if (!Array.isArray(mediaNodes)) {
      items.push({ invalid: 'list_item_not_object' });
    } else {
      const rawTitle = node['title'];
      const title = typeof rawTitle === 'string' && rawTitle !== '' ? rawTitle : undefined;
      const pageInfo = isPlainObject(media) ? media['pageInfo'] : undefined;
      const whole = isPlainObject(pageInfo) && pageInfo['hasNextPage'] === false;
      // Each image's position among the product's IMAGE media as the store answered them: one with
      // an unusable id still counts, so "image 2" is the second image the store lists.
      let count = 0;
      const images: { key: string; id: string; image: ListPageImage }[] = [];
      for (const m of mediaNodes) {
        if (!isPlainObject(m)) {
          items.push({ invalid: 'list_item_not_object' });
          continue;
        }
        if (m['mediaContentType'] !== 'IMAGE') continue;
        count += 1;
        const mid = m['id'];
        if (typeof mid !== 'string' || mediaImageGidNumber(mid) === null) {
          items.push({ invalid: mid === undefined ? 'list_item_no_id' : 'list_item_bad_id' });
          continue;
        }
        const target = { key: mid, id: mid, image: { ...(title !== undefined ? { title } : {}), n: count, parent: n } };
        images.push(target);
        items.push(target);
      }
      // How many images the product has: only where the answer held all its media.
      if (whole) for (const target of images) target.image = { ...target.image, of: count };
      if (!whole) items.push({ invalid: 'list_item_truncated' });
    }
    lastProductEnd = items.length;
  }
  if (nodes.length >= SHOPIFY_MEDIA_LIST_PAGE_SIZE) items.length = lastProductEnd;
  return { kind: 'page', items, lastId: last, count: nodes.length };
}

/**
 * The flat before-image of the image `gid` from a `shopify_media_read` answer's `data`, or why
 * there is none: `node: null` is an image that is gone; a `node` without fields (another type —
 * the read's type condition answers `{}` for it, measured, PRD shopify-preset §16.8 M9) or with
 * another id is not the image that was listed. A `null` `alt` is read as `""`: Shopify ignores a
 * written `null` and clears with `""` (M9), so the empty string is what an undo can write back.
 */
export function shopifyMediaBeforeImage(data: unknown, gid: string): { value: Record<string, unknown> } | { invalid: BulkInvalidReason } {
  if (!isPlainObject(data) || !Object.hasOwn(data, 'node')) return { invalid: 'before_not_object' };
  const node = data['node'];
  if (node === null) return { invalid: 'not_found' };
  if (!isPlainObject(node)) return { invalid: 'before_not_object' };
  if (node['id'] !== gid) return { invalid: 'list_item_mismatch' };
  if (!Object.hasOwn(node, 'alt')) return { value: {} };
  const alt = node['alt'];
  return { value: { alt: alt === null ? '' : alt } };
}

/** The before-image of `gid` from a read answer of `form`'s target. A metafield target is read
 *  over its fields ({@link shopifyMetafieldBeforeImage}): never as a product here. */
export function shopifyTargetBeforeImage(form: ShopifyWriteForm, data: unknown, gid: string): { value: Record<string, unknown> } | { invalid: BulkInvalidReason } {
  switch (form) {
    case 'shopify_media_alt': return shopifyMediaBeforeImage(data, gid);
    case 'shopify_product': return shopifyBeforeImage(data, gid);
    case 'shopify_product_metafields': return { invalid: 'before_not_object' };
    case 'shopify_product_translation': return { invalid: 'before_not_object' };
  }
}

/**
 * A product's metafields `fields` as one read answered them: each field's value (`null` for one
 * the product does not have) and the `compareDigest` a write of it must still find (`null` there
 * too), and the product's title to name it by, with its handle to tell it from another of that
 * title. Every field must answer as the one asked for, with text and a digest, or the answer is not
 * one lynox can write from.
 */
export function shopifyMetafieldBeforeImage(data: unknown, gid: string, fields: readonly string[]):
  { value: Record<string, string | null>; digests: Record<string, string | null>; title: string | null; handle: string | null } | { invalid: BulkInvalidReason } {
  const keys = shopifyMetafieldKeysOf(fields);
  if (keys === null || !isPlainObject(data) || !Object.hasOwn(data, 'product')) return { invalid: 'before_not_object' };
  const product = data['product'];
  if (product === null) return { invalid: 'not_found' };
  if (!isPlainObject(product)) return { invalid: 'before_not_object' };
  if (product['id'] !== gid) return { invalid: 'list_item_mismatch' };
  const value: Record<string, string | null> = {};
  const digests: Record<string, string | null> = {};
  for (const [i, key] of keys.entries()) {
    const field = shopifyMetafieldField(key);
    const m = product[`m${String(i)}`];
    if (m === null) { value[field] = null; digests[field] = null; continue; }
    if (!isPlainObject(m) || m['key'] !== key || typeof m['value'] !== 'string' || !isShopifyMetafieldDigest(m['compareDigest'])) return { invalid: 'before_not_object' };
    value[field] = m['value'];
    digests[field] = m['compareDigest'];
  }
  const title = typeof product['title'] === 'string' ? product['title'] : null;
  return { value, digests, title, handle: shopifyProductHandleOf(data) };
}

/** The handle a product read answered (`shopify_product_read` and the metafield reads ask for it):
 *  what tells two products of one title apart on the run's page. Null without a product or a
 *  handle as text. */
export function shopifyProductHandleOf(data: unknown): string | null {
  const product = isPlainObject(data) && isPlainObject(data['product']) ? data['product'] : null;
  return product !== null && typeof product['handle'] === 'string' ? product['handle'] : null;
}

/** A product read's answer without its handle: the handle is the store's address of the product,
 *  not text the product states, so its digits are no source a new text could take a number from
 *  (`sourceTokensOf`). Any other answer as it came. */
export function shopifyReadWithoutHandle(data: unknown): unknown {
  if (!isPlainObject(data) || !isPlainObject(data['product']) || !Object.hasOwn(data['product'], 'handle')) return data;
  const { handle: _handle, ...product } = data['product'];
  return { ...data, product };
}

/**
 * The binding of the metafield `key` from its definition read: exactly one definition, of
 * products, in `custom`, under that key, of a type on the closed list. Null for anything else —
 * none, two, another owner, namespace or key, or a type lynox does not write.
 */
export function shopifyMetafieldDefinitionOf(data: unknown, key: string): BulkMetafieldBinding | null {
  if (!isPlainObject(data)) return null;
  const defs = data['metafieldDefinitions'];
  if (!isPlainObject(defs) || !Array.isArray(defs['nodes']) || defs['nodes'].length !== 1) return null;
  const node: unknown = defs['nodes'][0];
  if (!isPlainObject(node) || node['namespace'] !== SHOPIFY_METAFIELD_NAMESPACE || node['key'] !== key || node['ownerType'] !== 'PRODUCT') return null;
  const type = isPlainObject(node['type']) ? node['type']['name'] : undefined;
  return typeof type === 'string' && isShopifyMetafieldType(type) ? { namespace: SHOPIFY_METAFIELD_NAMESPACE, key, type } : null;
}

/**
 * A translation list's targets from a page of the product list: for each product, one target per
 * text the list writes (`after`'s fields), each keyed by product, locale and text
 * ({@link shopifyTranslationTargetKey}). An unusable item stays unusable; a product whose key
 * cannot be built is one too.
 */
export function shopifyTranslationListItems(items: readonly ListPageItem[], after: Readonly<Record<string, unknown>>, locale: string): ListPageItem[] {
  const keys = Object.keys(after).map(shopifyTranslationKeyOf);
  const out: ListPageItem[] = [];
  for (const item of items) {
    if ('invalid' in item) { out.push(item); continue; }
    for (const key of keys) {
      const target = key === null ? null : shopifyTranslationTargetKey(item.key, locale, key);
      out.push(target === null ? { invalid: 'bad_key' } : { key: target, id: `${item.id}/${key as string}` });
    }
  }
  return out;
}

/**
 * The before-image of a translation target from its product's read: its one text in the run's
 * locale (`null` where it has no translation), the digest of the text it translates, whether
 * Shopify marks the translation as outdated, and the text it translates (`sources`) with the locale
 * the store names its language by (`sourceLocale`). That text is
 * beside the value, never in it: a run's after-state and value hold only the translation, and the
 * checks of a translation against its source take the source from here, as this read answered it.
 * The product's title (`title`, primary language) comes from the same read, to name the target by.
 */
export function shopifyTranslationBeforeImage(data: unknown, targetKey: string):
  { value: Record<string, string | null>; digests: Record<string, string>; sources: Record<string, string | null>; sourceLocale: string | null; outdated: boolean; title: string | null } | { invalid: BulkInvalidReason; title?: string | null } {
  const target = shopifyTranslationTargetOf(targetKey);
  if (target === null) return { invalid: 'bad_key' };
  const answer = shopifyTranslationReadAnswer(data, target.gid, target.key, target.locale);
  switch (answer.kind) {
    case 'not_found': return { invalid: 'not_found' };
    case 'unreadable': return { invalid: 'before_not_object' };
    // A text the product does not have leaves the target out; the product is still named.
    case 'no_source': return { invalid: 'field_missing', title: answer.title };
    case 'ok': {
      const field = shopifyTranslationField(target.key);
      return { value: { [field]: answer.translation }, digests: { [field]: answer.digest }, sources: { [field]: answer.source }, sourceLocale: answer.sourceLocale, outdated: answer.outdated, title: answer.title };
    }
  }
}

/** The answers to the read again of a translation target that halt the run, as they would on any read
 *  (a refused credential aside, which `answerNow` halts on itself). */
const READ_AGAIN_HALTS: ReadonlySet<ExternalRead['kind']> = new Set<ExternalRead['kind']>([
  'no_credential', 'store_refused', 'reconnect', 'blocked', 'store_request_refused', 'not_granted',
  'shown_form_only', 'unrecorded', 'secret', 'redirect', 'shop_inactive', 'form_cost',
]);

/**
 * How an approved translation run reaches a product's text, through its store's GraphQL endpoint:
 * a read answers the target's one text in the run's locale, as the preview read it; a write sends
 * exactly the write the run's grant holds for the target (`writes`, from `shopifyApplyOf`) and only
 * for the very value the loop passes — anything else sends nothing (refused).
 *
 * Two answers of the store say less than they seem (measured 2026-12-15), so the target is read
 * again before they are taken:
 *  - a register it refuses with `INVALID_TRANSLATABLE_CONTENT` alone (`digestNotCurrent`) names any
 *    digest that is not the text's current one, an out-of-date one as well as one that never was.
 *    It is a conflict only when the read again finds the text's digest moved on from the one the
 *    write sent; otherwise, and for any other refusal, it stays a refusal;
 *  - a removal that removed nothing answers `translations: null` with no error at all
 *    (`nothingRemoved`), as it does for a key or a locale the product does not have. It is done, as
 *    already gone, only when the read again finds the product and no translation of the key in the
 *    locale; otherwise, and for any other answer without a clear meaning, it stays unclear. A
 *    product that is gone answers `RESOURCE_NOT_FOUND`, a refusal.
 * A read again that halts the run on any read halts it here too.
 */
export function shopifyTranslationTargetIo(client: ExternalClient, endpoint: string, writes: readonly ShopifyWrite[]):
  TargetIo & { digestsOf(key: string): Readonly<Record<string, string | null>> | undefined; foundRemoved(key: string): boolean } {
  const byKey = new Map<string, ShopifyWrite>();
  // Targets whose removal found nothing left to remove, confirmed by a read: written as `already`.
  const removedAlready = new Set<string>();
  // The target's text as the store answers it now, for a write's answer that cannot say on its own.
  const answerNow = async (w: Extract<ShopifyWrite, { form: 'shopify_product_translation' }>): Promise<{ field: string; answer: ShopifyTranslationReadAnswer } | { halt: ExternalRead } | null> => {
    const field = Object.keys(w.after)[0];
    if (field === undefined) return null;
    const textKey = shopifyTranslationKeyOf(field);
    if (textKey === null) return null;
    const got = await client.graphqlRead(endpoint, { form: 'shopify_translation_read', gid: w.gid, locale: w.locale });
    if (got.kind === 'ok') return { field, answer: shopifyTranslationReadAnswer(got.value, w.gid, textKey, w.locale) };
    // A credential refused on this read halts the run as a refused read, as the locales read does:
    // passed back as the write's answer, a 403 would read as a refused write, or fail the target alone.
    if (got.kind === 'unauthorized') throw new BulkWriterHalt(got.status === 403 ? BULK_HALT_REASONS.forbiddenRead : BULK_HALT_REASONS.unauthorized);
    // Any other answer that halts the run on any read halts it here too, as the write's answer: its
    // halt does not depend on the request being a write. The write was refused or is without a clear
    // answer, and the run stops before its next target.
    return READ_AGAIN_HALTS.has(got.kind) ? { halt: got } : null;
  };
  // The digest of the text translated, as the last read of each target answered it: kept with the
  // read-back, so an undo registers its text against the digest the run left.
  const digests = new Map<string, Readonly<Record<string, string | null>>>();
  // Before the first write the store's locales are read again, as the preview read them: a locale
  // that has become the primary one, or is gone, halts the run before anything is sent. The store
  // itself refuses a register into its primary locale (`INVALID_LOCALE_FOR_SHOP`, measured
  // 2026-12-15), but a removal there answers with no error, so the halt does not lean on it.
  let localesHeld = false;
  const localesHold = async (locale: string): Promise<ExternalRead | null> => {
    if (localesHeld) return null;
    const got = await client.graphqlRead(endpoint, { form: 'shopify_shop_locales' });
    // A refusal halts as on any read (a 403 as a refused read), not as a refused write.
    if (got.kind === 'unauthorized') throw new BulkWriterHalt(got.status === 403 ? BULK_HALT_REASONS.forbiddenRead : BULK_HALT_REASONS.unauthorized);
    if (got.kind !== 'ok') return got;
    const standing = shopifyLocaleStanding(got.value, locale);
    if (standing !== 'published' && standing !== 'unpublished') throw new BulkWriterHalt(BULK_HALT_REASONS.contract);
    localesHeld = true;
    return null;
  };
  for (const w of writes) {
    if (w.form !== 'shopify_product_translation') continue;
    const field = Object.keys(w.after)[0];
    const key = field === undefined ? null : shopifyTranslationKeyOf(field);
    const target = key === null ? null : shopifyTranslationTargetKey(w.gid, w.locale, key);
    if (target !== null) byKey.set(target, w);
  }
  return {
    async read(key): Promise<ExternalRead> {
      const target = shopifyTranslationTargetOf(key);
      if (target === null) return { kind: 'ok', value: null };
      const got = await client.graphqlRead(endpoint, { form: 'shopify_translation_read', gid: target.gid, locale: target.locale });
      if (got.kind !== 'ok') return got;
      const image = shopifyTranslationBeforeImage(got.value, key);
      digests.delete(key);
      if ('invalid' in image) return image.invalid === 'not_found' ? { kind: 'not_found' } : { kind: 'ok', value: null };
      digests.set(key, image.digests);
      return { kind: 'ok', value: image.value };
    },
    digestsOf: (key) => digests.get(key),
    foundRemoved: (key) => removedAlready.has(key),
    async write(key, value, onSend, onRefused) {
      removedAlready.delete(key);
      const w = byKey.get(key);
      if (w === undefined || !isPlainObject(value) || !sameJson(value, w.after) || w.form !== 'shopify_product_translation') return { kind: 'refused' };
      const unanswered = await localesHold(w.locale);
      if (unanswered !== null) return unanswered;
      const got = await client.graphqlWrite(endpoint, w, undefined, onSend, onRefused);
      if (w.op === 'register' && got.kind === 'refused' && got.digestNotCurrent === true) {
        const now = await answerNow(w);
        if (now !== null && 'halt' in now) return now.halt;
        const sent = now === null ? undefined : w.digests[now.field];
        return now !== null && now.answer.kind === 'ok' && typeof sent === 'string' && now.answer.digest !== sent ? { kind: 'stale' } : got;
      }
      if (w.op === 'remove' && got.kind === 'graphql_error' && got.nothingRemoved === true) {
        const now = await answerNow(w);
        if (now !== null && 'halt' in now) return now.halt;
        if (now === null || now.answer.kind !== 'ok' || now.answer.translation !== null) return got;
        removedAlready.add(key);
        return { kind: 'ok', value: null };
      }
      return got;
    },
  };
}

/** Whether two flat after-states hold the same fields with the same values. */
function sameJson(a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && a[k] === b[k]);
}

