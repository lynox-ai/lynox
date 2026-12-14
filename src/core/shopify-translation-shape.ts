/**
 * What the engine assumes about Shopify's translation API, in one place. Every line here is
 * taken from Shopify's documentation and not yet measured against a store: a measurement that
 * differs is a change to this file and its test, nowhere else. Each assumption names the
 * measurement that settles it (M1 … M7).
 *
 * Constants and pure checks only: no request is built or sent from here. Nothing in this file
 * lets a run write; whether a store may be written to is decided by the connection's grant and
 * consent, elsewhere.
 */

/** The product texts a translation run writes. Never `handle` (it would change the address) and
 *  not `body_html` yet (its markup is not checked for this form). */
export const SHOPIFY_TRANSLATION_KEYS: readonly string[] = Object.freeze(['title', 'meta_title', 'meta_description']);

/** The prefix of a translated text's field in a flat image: `tr_title` for the key `title`. */
export const SHOPIFY_TRANSLATION_FIELD_PREFIX = 'tr_';

/**
 * The most characters a translated text of each key may hold. Unmeasured (M6 measures the
 * edges): Shopify documents 255 for a product title and 320 for an SEO description, and takes
 * the SEO title as a text of the same bound as the title.
 */
export const SHOPIFY_TRANSLATION_MAX_LENGTH: Readonly<Record<string, number>> = Object.freeze({
  title: 255,
  meta_title: 255,
  meta_description: 320,
});

/**
 * A locale as Shopify names one: two or three lower-case letters, then optionally a region
 * (`pt-BR`) or a script (`zh-Hant`). Narrower than Shopify's own, so a locale outside it is
 * not written. Unmeasured (M1 reads the store's locales).
 */
export const SHOPIFY_TRANSLATION_LOCALE = /^[a-z]{2,3}(?:-(?:[A-Z]{2}|[A-Z][a-z]{3}))?$/;

/**
 * The digest of a translatable text, as `translatableContent { digest }` answers it and as
 * `translationsRegister` takes it back in `translatableContentDigest`. Unmeasured (M1, M2):
 * assumed to be 64 lower-case hex digits, as a metafield's `compareDigest` measured. A digest
 * of another shape is not sent: if Shopify's differs, every write is refused until this line
 * is corrected.
 */
export const SHOPIFY_TRANSLATION_DIGEST = /^[0-9a-f]{64}$/;

/**
 * The read of one product's translatable texts and of their translation into one locale.
 * Unmeasured (M1): field names as documented for `translatableResource`. One operation, no
 * fragment, no mutation.
 */
export const SHOPIFY_TRANSLATION_READ_DOCUMENT =
  'query($id: ID!, $l: String!) { translatableResource(resourceId: $id) { resourceId translatableContent { key value digest locale } translations(locale: $l) { key value outdated locale } } }';

/** The read of the store's locales: which exist, which is the primary one, which are published.
 *  Unmeasured (M1, M5). One operation, no fragment, no mutation. */
export const SHOPIFY_SHOP_LOCALES_DOCUMENT = 'query { shopLocales { locale primary published } }';

/**
 * The write of one translated text: one key, one locale, the digest of the text it translates.
 * No `marketId` variable at all, so no market's translation is written. Unmeasured (M2: the
 * answer to a current, an old and an invented digest; M6: an empty value; M7: the primary locale).
 */
export const SHOPIFY_TRANSLATION_REGISTER_DOCUMENT =
  'mutation($id: ID!, $k: String!, $v: String!, $l: String!, $d: String!) { translationsRegister(resourceId: $id, translations: [{key: $k, value: $v, locale: $l, translatableContentDigest: $d}]) { translations { key value locale } userErrors { field message code } } }';

/**
 * The removal of one translated text, for an undo of a text that had none before. No `marketIds`,
 * so a market's own translation is not removed. Unmeasured (M3: the answer with a hit, without
 * one, and beside a market's translation).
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

/** Whether `value` is a text a translation of `key` may hold: not empty, not over the key's bound. */
export function isShopifyTranslationValue(key: string, value: unknown): value is string {
  if (typeof value !== 'string' || value === '') return false;
  const max = Object.hasOwn(SHOPIFY_TRANSLATION_MAX_LENGTH, key) ? SHOPIFY_TRANSLATION_MAX_LENGTH[key] : undefined;
  return max !== undefined && [...value].length <= max;
}
