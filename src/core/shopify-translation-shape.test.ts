/**
 * The translation form's assumptions about Shopify (one file, most measured 2026-12-15) and the bodies built from
 * them: the read of a product's translatable texts, the read of the store's locales, and the two
 * writes, register and remove. Each assumption is pinned here by name, so a measurement that
 * differs changes this file and the shape module, nothing else.
 */
import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import {
  SHOPIFY_SHOP_LOCALES_DOCUMENT, SHOPIFY_TRANSLATION_BODY_MAX_BYTES, isShopifyTranslationValue, SHOPIFY_TRANSLATION_DIGEST, SHOPIFY_TRANSLATION_KEYS, SHOPIFY_TRANSLATION_LOCALE,
  SHOPIFY_TRANSLATION_MAX_LENGTH, SHOPIFY_TRANSLATION_READ_DOCUMENT, SHOPIFY_TRANSLATION_REGISTER_DOCUMENT,
  SHOPIFY_TRANSLATION_REMOVE_DOCUMENT, shopifyLocaleStanding, shopifyTranslationField, shopifyTranslationKeyOf, shopifyTranslationReadAnswer,
} from './shopify-translation-shape.js';
import {
  shopifyProductWriteVariables, shopifyShopLocalesReadBody, shopifyTranslationReadBodies, shopifyTranslationReadBody, shopifyTranslationRegisterBody,
  shopifyTranslationRemoveBody, shopifyTranslationTargetKey, shopifyTranslationTargetOf,
} from './shopify-graphql.js';

const P1 = 'gid://shopify/Product/101';
const D1 = '0123456789abcdef'.repeat(4);
const sha = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex');
const body = (b: string | null): { query: string; variables: Record<string, unknown> } => JSON.parse(b!) as { query: string; variables: Record<string, unknown> };
const ALL_DOCUMENTS = [SHOPIFY_TRANSLATION_READ_DOCUMENT, SHOPIFY_SHOP_LOCALES_DOCUMENT, SHOPIFY_TRANSLATION_REGISTER_DOCUMENT, SHOPIFY_TRANSLATION_REMOVE_DOCUMENT];

describe('the assumptions', () => {
  it('writes the title, the two SEO texts and the description, never the handle', () => {
    expect(SHOPIFY_TRANSLATION_KEYS).toEqual(['title', 'meta_title', 'meta_description', 'body_html']);
    expect(Object.isFrozen(SHOPIFY_TRANSLATION_KEYS)).toBe(true);
    // Every key but the description is bounded by characters; the description by its bytes.
    expect(Object.keys(SHOPIFY_TRANSLATION_MAX_LENGTH).sort()).toEqual(SHOPIFY_TRANSLATION_KEYS.filter((k) => k !== 'body_html').sort());
  });

  it('takes a digest of 64 lower-case hex digits (measured) and no other shape', () => {
    expect(SHOPIFY_TRANSLATION_DIGEST.test(D1)).toBe(true);
    for (const d of [D1.toUpperCase(), D1.slice(1), `${D1}0`, `${D1.slice(1)}g`, '']) expect(SHOPIFY_TRANSLATION_DIGEST.test(d), d).toBe(false);
  });

  it('takes a locale of two or three letters with an optional region or script (measured for de, en, fr, it only)', () => {
    for (const l of ['fr', 'it', 'pt-BR', 'zh-Hant', 'fil']) expect(SHOPIFY_TRANSLATION_LOCALE.test(l), l).toBe(true);
    for (const l of ['FR', 'f', 'fr_FR', 'fr-fr', 'fr-', 'fr-BRA', 'fr/it', 'fr#x', ' fr', '']) expect(SHOPIFY_TRANSLATION_LOCALE.test(l), l).toBe(false);
  });

  it('each document holds one operation, no fragment, only scalar variables', () => {
    for (const doc of ALL_DOCUMENTS) {
      expect(doc.match(/\b(?:query|mutation|subscription)\b/g), doc).toHaveLength(1);
      expect(doc).not.toMatch(/\bfragment\b/);
      expect(doc).not.toContain('...');
      const declared = /^(?:query|mutation)(?:\(([^)]*)\))?/.exec(doc)![1] ?? '';
      for (const decl of declared.split(',').filter((d) => d.trim() !== '')) expect(decl.trim(), doc).toMatch(/^\$\w+: (?:ID!|String!)$/);
    }
  });

  it('reads with queries only, and writes one text of one locale without any market', () => {
    for (const doc of [SHOPIFY_TRANSLATION_READ_DOCUMENT, SHOPIFY_SHOP_LOCALES_DOCUMENT]) {
      expect(doc.startsWith('query')).toBe(true);
      expect(doc).not.toMatch(/\bmutation\b/);
    }
    expect(SHOPIFY_TRANSLATION_REGISTER_DOCUMENT).toContain('translationsRegister(resourceId: $id, translations: [{key: $k, value: $v, locale: $l, translatableContentDigest: $d}])');
    expect(SHOPIFY_TRANSLATION_REMOVE_DOCUMENT).toContain('translationsRemove(resourceId: $id, translationKeys: [$k], locales: [$l])');
    for (const doc of [SHOPIFY_TRANSLATION_REGISTER_DOCUMENT, SHOPIFY_TRANSLATION_REMOVE_DOCUMENT]) {
      expect(doc).not.toMatch(/market/i);
      expect(doc).toContain('userErrors { field message code }');
    }
  });
});

describe('the translation field', () => {
  it('names a key with its prefix and reads back only a key a run writes', () => {
    expect(shopifyTranslationField('title')).toBe('tr_title');
    expect(shopifyTranslationKeyOf('tr_meta_description')).toBe('meta_description');
    expect(shopifyTranslationKeyOf('tr_body_html')).toBe('body_html');
    for (const field of ['tr_handle', 'tr_', 'title', 'tr_Title', 'xtr_title', 'dg_title']) expect(shopifyTranslationKeyOf(field), field).toBeNull();
  });

  it('is no field of the product write, so a translation never becomes a product body', () => {
    for (const key of SHOPIFY_TRANSLATION_KEYS) expect(shopifyProductWriteVariables({ [shopifyTranslationField(key)]: 'x' }), key).toBeNull();
    expect(shopifyProductWriteVariables({ title: 'x', tr_title: 'y' })).toBeNull();
  });
});

describe('the translation target', () => {
  it('holds the product, the locale and the key, and reads back only its own form', () => {
    const k = shopifyTranslationTargetKey(P1, 'fr', 'meta_title');
    expect(k).toBe('gid://shopify/Product/101#fr/meta_title');
    expect(shopifyTranslationTargetOf(k!)).toEqual({ gid: P1, locale: 'fr', key: 'meta_title' });
  });

  it('is no target for another product form, locale or key', () => {
    expect(shopifyTranslationTargetKey('gid://shopify/MediaImage/1', 'fr', 'title')).toBeNull();
    expect(shopifyTranslationTargetKey(P1, 'FR', 'title')).toBeNull();
    expect(shopifyTranslationTargetKey(P1, 'fr', 'handle')).toBeNull();
    for (const k of [P1, `${P1}#fr`, `${P1}#fr/handle`, `${P1}#fr/title/x`, `${P1}#fr#it/title`, `${P1}#FR/title`, 'gid://shopify/Product/0#fr/title', ` ${P1}#fr/title`, `${P1}#fr/title\n`]) {
      expect(shopifyTranslationTargetOf(k), JSON.stringify(k)).toBeNull();
    }
  });
});

describe('the bodies', () => {
  it('read a product in one locale, and the store locales', () => {
    expect(body(shopifyTranslationReadBody(P1, 'it'))).toEqual({ query: SHOPIFY_TRANSLATION_READ_DOCUMENT, variables: { id: P1, l: 'it' } });
    expect(shopifyTranslationReadBody('gid://shopify/Product/x', 'it')).toBeNull();
    expect(shopifyTranslationReadBody(P1, 'it-it')).toBeNull();
    expect(body(shopifyShopLocalesReadBody())).toEqual({ query: SHOPIFY_SHOP_LOCALES_DOCUMENT, variables: {} });
  });

  it('register one text with the digest the read found', () => {
    expect(body(shopifyTranslationRegisterBody(P1, { tr_title: 'Bonjour' }, 'fr', { tr_title: D1 }))).toEqual({
      query: SHOPIFY_TRANSLATION_REGISTER_DOCUMENT, variables: { id: P1, k: 'title', v: 'Bonjour', l: 'fr', d: D1 },
    });
  });

  it('register nothing without a digest of the assumed shape', () => {
    expect(shopifyTranslationRegisterBody(P1, { tr_title: 'x' }, 'fr', {})).toBeNull();
    expect(shopifyTranslationRegisterBody(P1, { tr_title: 'x' }, 'fr', { tr_title: null })).toBeNull();
    expect(shopifyTranslationRegisterBody(P1, { tr_title: 'x' }, 'fr', { tr_title: D1.slice(2) })).toBeNull();
    expect(shopifyTranslationRegisterBody(P1, { tr_title: 'x' }, 'fr', { tr_meta_title: D1 })).toBeNull();
  });

  it('register nothing that is not exactly one text of a key a run writes, within its bound', () => {
    const d = { tr_title: D1, tr_meta_title: D1, tr_handle: D1, tr_meta_description: D1 };
    expect(shopifyTranslationRegisterBody(P1, { tr_title: 'a', tr_meta_title: 'b' }, 'fr', d)).toBeNull();
    expect(shopifyTranslationRegisterBody(P1, {}, 'fr', d)).toBeNull();
    expect(shopifyTranslationRegisterBody(P1, { tr_handle: 'x' }, 'fr', d)).toBeNull();
    expect(shopifyTranslationRegisterBody(P1, { title: 'x' }, 'fr', { title: D1 })).toBeNull();
    expect(shopifyTranslationRegisterBody(P1, { tr_title: '' }, 'fr', d)).toBeNull();
    expect(shopifyTranslationRegisterBody(P1, { tr_title: null }, 'fr', d)).toBeNull();
    expect(shopifyTranslationRegisterBody(P1, { tr_title: 7 }, 'fr', d)).toBeNull();
    expect(shopifyTranslationRegisterBody(P1, { tr_title: 'x'.repeat(256) }, 'fr', d)).toBeNull();
    expect(shopifyTranslationRegisterBody(P1, { tr_title: 'x'.repeat(255) }, 'fr', d)).not.toBeNull();
    expect(shopifyTranslationRegisterBody(P1, { tr_meta_description: 'x'.repeat(321) }, 'fr', d)).toBeNull();
    expect(shopifyTranslationRegisterBody(P1, { tr_meta_description: 'x'.repeat(320) }, 'fr', d)).not.toBeNull();
  });

  it('bounds a description by its bytes in UTF-8, not by its characters', () => {
    expect(SHOPIFY_TRANSLATION_BODY_MAX_BYTES).toBe(512 * 1024);
    expect(isShopifyTranslationValue('body_html', 'x'.repeat(SHOPIFY_TRANSLATION_BODY_MAX_BYTES))).toBe(true);
    expect(isShopifyTranslationValue('body_html', 'x'.repeat(SHOPIFY_TRANSLATION_BODY_MAX_BYTES + 1))).toBe(false);
    expect(isShopifyTranslationValue('body_html', 'ö'.repeat(SHOPIFY_TRANSLATION_BODY_MAX_BYTES / 2))).toBe(true);
    expect(isShopifyTranslationValue('body_html', `${'ö'.repeat(SHOPIFY_TRANSLATION_BODY_MAX_BYTES / 2)}x`)).toBe(false);
    expect(isShopifyTranslationValue('body_html', '')).toBe(false);
    expect(isShopifyTranslationValue('handle', 'x')).toBe(false);
  });

  it('register nothing for another resource or locale', () => {
    expect(shopifyTranslationRegisterBody('gid://shopify/Collection/1', { tr_title: 'x' }, 'fr', { tr_title: D1 })).toBeNull();
    expect(shopifyTranslationRegisterBody(P1, { tr_title: 'x' }, 'fr-fr', { tr_title: D1 })).toBeNull();
  });

  it('remove one text only for a null value, never by writing an empty one', () => {
    expect(body(shopifyTranslationRemoveBody(P1, { tr_meta_title: null }, 'it'))).toEqual({
      query: SHOPIFY_TRANSLATION_REMOVE_DOCUMENT, variables: { id: P1, k: 'meta_title', l: 'it' },
    });
    expect(shopifyTranslationRemoveBody(P1, { tr_meta_title: '' }, 'it')).toBeNull();
    expect(shopifyTranslationRemoveBody(P1, { tr_meta_title: 'x' }, 'it')).toBeNull();
    expect(shopifyTranslationRemoveBody(P1, { tr_title: null, tr_meta_title: null }, 'it')).toBeNull();
    expect(shopifyTranslationRemoveBody(P1, { tr_handle: null }, 'it')).toBeNull();
    expect(shopifyTranslationRemoveBody(P1, { tr_title: null }, 'IT')).toBeNull();
  });
});

describe('a product\'s translation as read (measured)', () => {
  const resource = (over: Record<string, unknown> = {}): unknown => ({
    translatableResource: {
      resourceId: P1,
      translatableContent: [{ key: 'title', value: 'Olivenöl', digest: D1, locale: 'de' }, { key: 'body_html', value: '<p>x</p>', digest: sha('<p>x</p>'), locale: 'de' }],
      translations: [{ key: 'title', value: 'Huile', outdated: true, locale: 'fr' }],
      ...over,
    },
  });

  it('answers the digest, the text translated, the translation and its mark for the key read', () => {
    expect(shopifyTranslationReadAnswer(resource(), P1, 'title', 'fr')).toEqual({ kind: 'ok', digest: D1, source: 'Olivenöl', sourceLocale: 'de', translation: 'Huile', outdated: true, title: 'Olivenöl' });
  });

  it('answers the text translated of the key read, never of another key', () => {
    const answer = shopifyTranslationReadAnswer(resource(), P1, 'body_html', 'fr');
    expect(answer).toMatchObject({ kind: 'ok', source: '<p>x</p>' });
  });

  it('reads a description only with the digest of the text read (its SHA-256), a title with any digest of the shape', () => {
    const withBody = (value: unknown, digest: string): unknown => resource({ translatableContent: [{ key: 'title', value: 'Olivenöl', digest: D1, locale: 'de' }, { key: 'body_html', value, digest, locale: 'de' }] });
    expect(shopifyTranslationReadAnswer(withBody('<p>Öl</p>', sha('<p>Öl</p>')), P1, 'body_html', 'fr')).toMatchObject({ kind: 'ok', digest: sha('<p>Öl</p>'), source: '<p>Öl</p>' });
    expect(shopifyTranslationReadAnswer(withBody('<p>Öl</p>', sha('<p>Ol</p>')), P1, 'body_html', 'fr')).toEqual({ kind: 'unreadable' });
    expect(shopifyTranslationReadAnswer(withBody('<p>Öl</p>', D1), P1, 'body_html', 'fr')).toEqual({ kind: 'unreadable' });
    expect(shopifyTranslationReadAnswer(withBody(null, sha('')), P1, 'body_html', 'fr')).toEqual({ kind: 'unreadable' });
    expect(shopifyTranslationReadAnswer(withBody('<p>Öl</p>', sha('<p>Ol</p>')), P1, 'title', 'fr')).toMatchObject({ kind: 'ok', digest: D1, source: 'Olivenöl' });
  });

  it('answers no text translated where the store answers none as a string', () => {
    for (const value of [undefined, null, 7, { de: 'x' }]) {
      const content = [{ key: 'title', ...(value === undefined ? {} : { value }), digest: D1, locale: 'de' }];
      expect(shopifyTranslationReadAnswer(resource({ translatableContent: content }), P1, 'title', 'fr')).toEqual({ kind: 'ok', digest: D1, source: null, sourceLocale: 'de', translation: 'Huile', outdated: true, title: null });
    }
  });

  it('answers the product\'s title in the store\'s own language beside any text read, never its translation, and none where it is not one string', () => {
    expect(shopifyTranslationReadAnswer(resource(), P1, 'body_html', 'fr')).toMatchObject({ kind: 'ok', title: 'Olivenöl' });
    const twoTitles = [{ key: 'title', value: 'Olivenöl', digest: D1, locale: 'de' }, { key: 'title', value: 'Öl', digest: D1, locale: 'de' }, { key: 'body_html', value: '<p>x</p>', digest: sha('<p>x</p>'), locale: 'de' }];
    expect(shopifyTranslationReadAnswer(resource({ translatableContent: twoTitles }), P1, 'body_html', 'fr')).toMatchObject({ kind: 'ok', title: null });
    const noTitle = [{ key: 'body_html', value: '<p>x</p>', digest: sha('<p>x</p>'), locale: 'de' }];
    expect(shopifyTranslationReadAnswer(resource({ translatableContent: noTitle }), P1, 'body_html', 'fr')).toMatchObject({ kind: 'ok', title: null });
    // A text the product does not have still names the product.
    expect(shopifyTranslationReadAnswer(resource(), P1, 'meta_title', 'fr')).toEqual({ kind: 'no_source', title: 'Olivenöl' });
  });

  it('answers the locale the store names the text\'s language by, and none where it is no locale a page could name', () => {
    const at = (locale: unknown) => shopifyTranslationReadAnswer(resource({ translatableContent: [{ key: 'title', value: 'Olivenöl', digest: D1, ...(locale === undefined ? {} : { locale }) }] }), P1, 'title', 'fr');
    for (const locale of ['de', 'en', 'pt-BR', 'zh-Hant']) expect(at(locale)).toMatchObject({ kind: 'ok', source: 'Olivenöl', sourceLocale: locale });
    // A text whose language is not named is still read: the language is only shown.
    for (const locale of [undefined, null, 7, '', 'DE', 'de_CH', 'de<b>']) expect(at(locale)).toMatchObject({ kind: 'ok', source: 'Olivenöl', sourceLocale: null });
  });

  it('answers no translation for a text that has none', () => {
    expect(shopifyTranslationReadAnswer(resource({ translations: [] }), P1, 'title', 'fr')).toEqual({ kind: 'ok', digest: D1, source: 'Olivenöl', sourceLocale: 'de', translation: null, outdated: false, title: 'Olivenöl' });
  });

  it('tells a product that is gone and a text the product does not have apart', () => {
    expect(shopifyTranslationReadAnswer({ translatableResource: null }, P1, 'title', 'fr')).toEqual({ kind: 'not_found' });
    expect(shopifyTranslationReadAnswer(resource(), P1, 'meta_title', 'fr')).toEqual({ kind: 'no_source', title: 'Olivenöl' });
  });

  it.each([
    ['no data', null],
    ['no translatableResource field', {}],
    ['another product', resource({ resourceId: 'gid://shopify/Product/102' })],
    ['a digest of another shape', resource({ translatableContent: [{ key: 'title', value: 'x', digest: D1.toUpperCase() }] })],
    ['the key twice in the texts', resource({ translatableContent: [{ key: 'title', digest: D1 }, { key: 'title', digest: D1 }] })],
    ['the key twice in the translations', resource({ translations: [{ key: 'title', value: 'a', outdated: false, locale: 'fr' }, { key: 'title', value: 'b', outdated: false, locale: 'fr' }] })],
    ['a translation of another locale', resource({ translations: [{ key: 'title', value: 'Olio', outdated: false, locale: 'it' }] })],
    ['a mark that is not a boolean', resource({ translations: [{ key: 'title', value: 'Huile', outdated: 'yes', locale: 'fr' }] })],
    ['translations that are not a list', resource({ translations: {} })],
  ])('is unreadable for %s', (_name, data) => {
    expect(shopifyTranslationReadAnswer(data, P1, 'title', 'fr')).toEqual({ kind: 'unreadable' });
  });
});

describe('a store\'s locales as read (measured)', () => {
  const locales = (...l: unknown[]): unknown => ({ shopLocales: l });
  const de = { locale: 'de', primary: true, published: true };

  it('names the primary locale, a published and an unpublished one, and one the store lacks', () => {
    const data = locales(de, { locale: 'fr', primary: false, published: true }, { locale: 'it', primary: false, published: false });
    expect(shopifyLocaleStanding(data, 'de')).toBe('primary');
    expect(shopifyLocaleStanding(data, 'fr')).toBe('published');
    expect(shopifyLocaleStanding(data, 'it')).toBe('unpublished');
    expect(shopifyLocaleStanding(data, 'es')).toBe('missing');
  });

  it.each([
    ['no list', {}],
    ['an entry without a flag', locales(de, { locale: 'fr', published: true })],
    ['the locale twice', locales(de, { locale: 'fr', primary: false, published: true }, { locale: 'fr', primary: false, published: false })],
  ])('is unreadable for %s', (_name, data) => {
    expect(shopifyLocaleStanding(data, 'fr')).toBe('unreadable');
  });
});

describe('the reads of a translation run\'s targets', () => {
  const t = (n: number, key: string, locale = 'fr'): string => shopifyTranslationTargetKey(`gid://shopify/Product/${String(n)}`, locale, key)!;

  it('reads the locales first, then each product once, however many of its texts are targets', () => {
    expect(shopifyTranslationReadBodies([t(1, 'title'), t(1, 'meta_title'), t(2, 'title')])).toEqual([
      shopifyShopLocalesReadBody(),
      shopifyTranslationReadBody('gid://shopify/Product/1', 'fr'),
      shopifyTranslationReadBody('gid://shopify/Product/2', 'fr'),
    ]);
  });

  it('reads nothing for targets of two locales or a key that is no translation target', () => {
    expect(shopifyTranslationReadBodies([t(1, 'title'), t(2, 'title', 'it')])).toBeNull();
    expect(shopifyTranslationReadBodies([t(1, 'title'), 'gid://shopify/Product/2'])).toBeNull();
  });
});

