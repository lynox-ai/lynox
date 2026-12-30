/**
 * What the engine assumes about Shopify's translation API, in one place. Each line is taken from
 * Shopify's documentation and says whether it was measured against a store (a dev store, API
 * 2026-10, 2026-12-15) or not: a measurement that differs is a change to this file and its test,
 * nowhere else.
 *
 * Constants and pure checks only: no request is built or sent from here. Nothing in this file
 * lets a run write; whether a store may be written to is decided by the connection's grant and
 * consent, elsewhere.
 */

import { createHash } from 'node:crypto';

/** The product texts a translation run writes. Never `handle` (it would change the address).
 *  `body_html` is HTML: its translation is written only once its markup matches the text it
 *  translates (`checkTranslatedMarkup`). */
export const SHOPIFY_TRANSLATION_KEYS: readonly string[] = Object.freeze(['title', 'meta_title', 'meta_description', 'body_html']);

/** The key of a product's description, the one translated text that is HTML. */
export const SHOPIFY_TRANSLATION_BODY_KEY = 'body_html';

/** The prefix of a translated text's field in a flat image: `tr_title` for the key `title`. */
export const SHOPIFY_TRANSLATION_FIELD_PREFIX = 'tr_';

/**
 * The most characters a translated text of each key may hold. Measured 2026-12-15 for the title:
 * 255 characters are taken, 256 refused (`FAILS_RESOURCE_VALIDATION`). The store takes an SEO title
 * of 256 and an SEO description of 321 characters; these bounds stay stricter on purpose (255 and
 * 320, as Shopify documents them for search results). An empty value the store refuses
 * (`FAILS_RESOURCE_VALIDATION`, measured); it is never sent.
 */
export const SHOPIFY_TRANSLATION_MAX_LENGTH: Readonly<Record<string, number>> = Object.freeze({
  title: 255,
  meta_title: 255,
  meta_description: 320,
});

/**
 * The most bytes, in UTF-8, a translated description may hold: 512 KiB. Not measured against a
 * store; a bound of its own because a description is HTML with no character bound in
 * {@link SHOPIFY_TRANSLATION_MAX_LENGTH}, and stricter than the run's cap on a whole target.
 */
export const SHOPIFY_TRANSLATION_BODY_MAX_BYTES = 512 * 1024;

/**
 * A locale as Shopify names one: two or three lower-case letters, then optionally a region
 * (`pt-BR`) or a script (`zh-Hant`). Narrower than Shopify's own, so a locale outside it is
 * not written. Measured 2026-12-15 only for `de`, `en`, `fr` and `it`.
 */
export const SHOPIFY_TRANSLATION_LOCALE = /^[a-z]{2,3}(?:-(?:[A-Z]{2}|[A-Z][a-z]{3}))?$/;

/**
 * The digest of a translatable text, as `translatableContent { digest }` answers it and as
 * `translationsRegister` takes it back in `translatableContentDigest`. Measured 2026-12-15: 64
 * lower-case hex digits, the SHA-256 of the text (an empty text has one too), the same again once a
 * text is changed back. A digest of another shape is not sent.
 */
export const SHOPIFY_TRANSLATION_DIGEST = /^[0-9a-f]{64}$/;

/**
 * The read of one product's translatable texts and of their translation into one locale.
 * Field names measured 2026-12-15 (read with `read_translations`). One operation, no fragment,
 * no mutation.
 */
export const SHOPIFY_TRANSLATION_READ_DOCUMENT =
  'query($id: ID!, $l: String!) { translatableResource(resourceId: $id) { resourceId translatableContent { key value digest locale } translations(locale: $l) { key value outdated locale } } }';

/** The read of the store's locales: which exist, which is the primary one, which are published.
 *  Measured 2026-12-15: it needs `read_locales` (without it the store answers `ACCESS_DENIED`), and
 *  an unpublished locale is written like a published one. One operation, no fragment, no mutation. */
export const SHOPIFY_SHOP_LOCALES_DOCUMENT = 'query { shopLocales { locale primary published } }';

/**
 * The write of one translated text: one key, one locale, the digest of the text it translates.
 * No `marketId` variable at all, so no market's translation is written. Measured 2026-12-15: a
 * current digest is written (`translations` holds it, `userErrors` empty); any other digest, old,
 * invented or another key's, is refused as `INVALID_TRANSLATABLE_CONTENT`; the primary locale as
 * `INVALID_LOCALE_FOR_SHOP`; a product that is gone as `RESOURCE_NOT_FOUND`.
 */
export const SHOPIFY_TRANSLATION_REGISTER_DOCUMENT =
  'mutation($id: ID!, $k: String!, $v: String!, $l: String!, $d: String!) { translationsRegister(resourceId: $id, translations: [{key: $k, value: $v, locale: $l, translatableContentDigest: $d}]) { translations { key value locale } userErrors { field message code } } }';

/**
 * The removal of one translated text, for an undo of a text that had none before. No `marketIds`,
 * so a market's own translation is not removed. Measured 2026-12-15: with a hit `translations`
 * holds what was removed; without one, and for a key or locale the product does not have, it is
 * `null` with no error; a product that is gone is `RESOURCE_NOT_FOUND`. Not measured: beside a
 * market's own translation (the measuring app has no markets scope).
 */
export const SHOPIFY_TRANSLATION_REMOVE_DOCUMENT =
  'mutation($id: ID!, $k: String!, $l: String!) { translationsRemove(resourceId: $id, translationKeys: [$k], locales: [$l]) { translations { key value locale } userErrors { field message code } } }';

/** Whether `key` is one of {@link SHOPIFY_TRANSLATION_KEYS}. */
export function isShopifyTranslationKey(key: string): boolean {
  return SHOPIFY_TRANSLATION_KEYS.includes(key);
}

/** Whether `locale` is a locale a translation run may write ({@link SHOPIFY_TRANSLATION_LOCALE}). */
export function isShopifyTranslationLocale(locale: unknown): locale is string {
  return typeof locale === 'string' && SHOPIFY_TRANSLATION_LOCALE.test(locale);
}

/** Whether `v` has the shape assumed for a translatable text's digest ({@link SHOPIFY_TRANSLATION_DIGEST}). */
export function isShopifyTranslationDigest(v: unknown): v is string {
  return typeof v === 'string' && SHOPIFY_TRANSLATION_DIGEST.test(v);
}

/** The field of the key `key` in a flat image. */
export function shopifyTranslationField(key: string): string {
  return `${SHOPIFY_TRANSLATION_FIELD_PREFIX}${key}`;
}

/** The key of a translation field, or null when `field` is not one a translation run writes. */
export function shopifyTranslationKeyOf(field: string): string | null {
  if (!field.startsWith(SHOPIFY_TRANSLATION_FIELD_PREFIX)) return null;
  const key = field.slice(SHOPIFY_TRANSLATION_FIELD_PREFIX.length);
  return isShopifyTranslationKey(key) ? key : null;
}

/** Whether `value` is a text a translation of `key` may hold: not empty, not over the key's bound
 *  (for a description, {@link SHOPIFY_TRANSLATION_BODY_MAX_BYTES}). */
export function isShopifyTranslationValue(key: string, value: unknown): value is string {
  if (typeof value !== 'string' || value === '') return false;
  if (key === SHOPIFY_TRANSLATION_BODY_KEY) return new TextEncoder().encode(value).length <= SHOPIFY_TRANSLATION_BODY_MAX_BYTES;
  const max = Object.hasOwn(SHOPIFY_TRANSLATION_MAX_LENGTH, key) ? SHOPIFY_TRANSLATION_MAX_LENGTH[key] : undefined;
  return max !== undefined && [...value].length <= max;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One text of a product as {@link SHOPIFY_TRANSLATION_READ_DOCUMENT} answers it for one key. */
export type ShopifyTranslationReadAnswer =
  /** The product is gone: `translatableResource` is `null` (measured 2026-12-15). */
  | { readonly kind: 'not_found' }
  /** Not the answer to this product, or not in the shape assumed. */
  | { readonly kind: 'unreadable' }
  /** The product has no translatable text of the key; its title as in `ok`, to name it by. */
  | { readonly kind: 'no_source'; readonly title: string | null }
  | {
    readonly kind: 'ok';
    /** The digest of the text translated, as a write of it must send it. */
    readonly digest: string;
    /** The text translated, in the store's primary language, as this read answered it; `null` where
     *  the store answers none as a string. The digest pins it: a text changed since is a text of
     *  another digest. */
    readonly source: string | null;
    /** The locale the store names that text's language by; `null` where it answers none a page could
     *  name ({@link SHOPIFY_TRANSLATION_LOCALE}). Shown to the owner, never part of a check or a write. */
    readonly sourceLocale: string | null;
    /** The translation into the locale read, `null` where there is none. */
    readonly translation: string | null;
    /** Whether Shopify marks that translation as older than the text it translates. */
    readonly outdated: boolean;
    /** The product's title in the store's primary language, from the same read's `title` entry, to
     *  name the target by; `null` where the read holds none as one string. Never the translation's. */
    readonly title: string | null;
  };

/**
 * The text `key` of the product `gid` from a read's `data`, in `locale`. Measured 2026-12-15: the
 * field names, `null` for a product that is gone, one entry per key in `translatableContent` and in
 * `translations`, `outdated` as a boolean (true once the text changed), and no entry at all for an
 * SEO text the product does not have. A second entry for the key, an entry of another
 * locale, or a digest of another shape is unreadable, never guessed. For a description the digest
 * must also be the SHA-256 of the text read (measured 2026-12-15 that it is): a description read
 * with a digest of another text is unreadable, so a translation is never checked against one text
 * and written against another.
 */
export function shopifyTranslationReadAnswer(data: unknown, gid: string, key: string, locale: string): ShopifyTranslationReadAnswer {
  if (!isObject(data) || !Object.hasOwn(data, 'translatableResource')) return { kind: 'unreadable' };
  const resource = data['translatableResource'];
  if (resource === null) return { kind: 'not_found' };
  if (!isObject(resource) || resource['resourceId'] !== gid) return { kind: 'unreadable' };
  const content = resource['translatableContent'];
  const translations = resource['translations'];
  if (!Array.isArray(content) || !Array.isArray(translations)) return { kind: 'unreadable' };
  const title = productTitleOfContent(content);
  const sources = content.filter((c) => isObject(c) && c['key'] === key);
  if (sources.length === 0) return { kind: 'no_source', title };
  const source = sources[0];
  if (sources.length > 1 || !isObject(source) || !isShopifyTranslationDigest(source['digest'])) return { kind: 'unreadable' };
  const sourceText = typeof source['value'] === 'string' ? source['value'] : null;
  if (key === SHOPIFY_TRANSLATION_BODY_KEY && (sourceText === null || createHash('sha256').update(sourceText, 'utf8').digest('hex') !== source['digest'])) return { kind: 'unreadable' };
  const sourceLocale = isShopifyTranslationLocale(source['locale']) ? source['locale'] : null;
  const found = translations.filter((t) => isObject(t) && t['key'] === key);
  if (found.length > 1) return { kind: 'unreadable' };
  const translation = found[0];
  if (translation === undefined) return { kind: 'ok', digest: source['digest'], source: sourceText, sourceLocale, translation: null, outdated: false, title };
  if (!isObject(translation) || translation['locale'] !== locale || typeof translation['value'] !== 'string' || typeof translation['outdated'] !== 'boolean') return { kind: 'unreadable' };
  return { kind: 'ok', digest: source['digest'], source: sourceText, sourceLocale, translation: translation['value'], outdated: translation['outdated'], title };
}

/** The product's title among a read's `translatableContent`: its one `title` entry's value, in the
 *  store's primary language; `null` for none, two, or one not a string. It names the target only. */
function productTitleOfContent(content: readonly unknown[]): string | null {
  const titles = content.filter((c) => isObject(c) && c['key'] === 'title');
  const entry = titles[0];
  return titles.length === 1 && isObject(entry) && typeof entry['value'] === 'string' ? entry['value'] : null;
}

/** How a store's locales, as {@link SHOPIFY_SHOP_LOCALES_DOCUMENT} answers them, stand to a locale a run writes. */
export type ShopifyLocaleStanding = 'published' | 'unpublished' | 'primary' | 'missing' | 'unreadable';

/**
 * Where `locale` stands in the store from a locales read's `data`. Measured 2026-12-15: the field
 * names and `primary`/`published` as booleans. The primary locale is never written: it is the
 * text a translation is made from.
 */
export function shopifyLocaleStanding(data: unknown, locale: string): ShopifyLocaleStanding {
  if (!isObject(data) || !Array.isArray(data['shopLocales'])) return 'unreadable';
  const list = data['shopLocales'] as unknown[];
  if (!list.every((l) => isObject(l) && typeof l['locale'] === 'string' && typeof l['primary'] === 'boolean' && typeof l['published'] === 'boolean')) return 'unreadable';
  const entries = (list as Record<string, unknown>[]).filter((l) => l['locale'] === locale);
  if (entries.length > 1) return 'unreadable';
  const entry = entries[0];
  if (entry === undefined) return 'missing';
  if (entry['primary'] === true) return 'primary';
  return entry['published'] === true ? 'published' : 'unpublished';
}
