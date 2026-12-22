/**
 * The translation form as a member of the closed Shopify write forms, before it writes: every
 * place that switches over the forms names it, every one that would write for a run answers
 * nothing (fail-closed), and a preview reads under a grant of exactly its own bodies. Its bodies
 * are built only from the engine's own documents.
 */
import { describe, it, expect, vi } from 'vitest';
import { shopifyReadRequest, shopifyTranslationReadBodies, shopifyTranslationTargetKey, shopifyTranslationReadBody, shopifyTranslationRegisterBody, shopifyTranslationRemoveBody, shopifyShopLocalesReadBody, shopifyWriteRequest } from './shopify-graphql.js';
import { SHOPIFY_TRANSLATION_SCOPES, shopifyConsentBlock, shopifyTargetBeforeImage, shopifyTargetIo, shopifyTranslationBeforeImage, shopifyTranslationListItems, shopifyTranslationTargetIo, translationWriteAccess } from './bulk-shopify.js';
import { OAUTH_PRESETS, SHOPIFY_CONSENT_VERSION, SHOPIFY_TRANSLATION_CONSENT_VERSIONS } from './oauth-presets.js';
import { isMeasuredShopifyWrite } from './bulk-write-forms.js';
import { isOfferedListSource, isShopifyListForm, parseListSource, SHOPIFY_LIST_FORM, SHOPIFY_TRANSLATION_LIST_FORM, shopifyWriteFormOfList, type BulkListSource } from './bulk-list.js';
import { TRANSLATION_CONTEXT_FIELDS, contextFieldsOfListForm, judgeTemplate, normalizeJudgeRule } from './bulk-judge-rule.js';
import { seoFieldsOfListForm } from './seo-text.js';
import { htmlFieldsOfListForm } from './bulk-html.js';
import { externalWriter, graphqlWriteAnswer, type ExternalClient, type ExternalRead } from './bulk-external.js';
import { BulkWriteConflict } from './bulk-apply.js';
import { BULK_HALT_REASONS } from './bulk-ledger.js';
import { contractGrants, withShopifyApply, withShopifyRead } from '../tools/permission-guard.js';
import type { CapabilityContract } from '../types/capability-contract.js';
import { approvedRunContract, engineReadContract } from '../../tests/helpers/contract-brands.js';

const HOST = 'my-store.myshopify.com';
const ENDPOINT = `https://${HOST}/admin/api/2026-10/graphql.json`;
const P1 = 'gid://shopify/Product/101';
const D1 = '0123456789abcdef'.repeat(4);
const base: CapabilityContract = {
  version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: [],
  hostPatterns: [HOST], pathPatterns: [], paramConstraints: {},
};

describe('the translation form, before it is wired', () => {
  it('builds its write bodies only from its own builders', () => {
    expect(shopifyWriteRequest({ form: 'shopify_product_translation', op: 'register', gid: P1, after: { tr_title: 'Titre' }, locale: 'fr', digests: { tr_title: D1 } }))
      .toBe(shopifyTranslationRegisterBody(P1, { tr_title: 'Titre' }, 'fr', { tr_title: D1 }));
    expect(shopifyWriteRequest({ form: 'shopify_product_translation', op: 'remove', gid: P1, after: { tr_title: null }, locale: 'fr' }))
      .toBe(shopifyTranslationRemoveBody(P1, { tr_title: null }, 'fr'));
    expect(shopifyWriteRequest({ form: 'shopify_product_translation', op: 'register', gid: P1, after: { title: 'Titre' }, locale: 'fr', digests: { title: D1 } })).toBeNull();
  });

  it('reads with its own documents, and names what it read', () => {
    expect(shopifyReadRequest({ form: 'shopify_translation_read', gid: P1, locale: 'it' })).toEqual({ body: shopifyTranslationReadBody(P1, 'it'), detail: `shopify_translation_read ${P1} it` });
    expect(shopifyReadRequest({ form: 'shopify_shop_locales' })).toEqual({ body: shopifyShopLocalesReadBody(), detail: 'shopify_shop_locales shopLocales' });
    expect(shopifyReadRequest({ form: 'shopify_translation_read', gid: P1, locale: 'IT' })).toBeNull();
  });

  it('is no product: the product io reads nothing for it and writes nothing', async () => {
    const graphqlRead = vi.fn();
    const graphqlWrite = vi.fn();
    const io = shopifyTargetIo({ graphqlRead, graphqlWrite } as unknown as ExternalClient, ENDPOINT, 'shopify_product_translation');
    expect(await io.read(P1)).toEqual({ kind: 'ok', value: null });
    expect(await io.write(P1, { tr_title: 'Titre' })).toEqual({ kind: 'refused' });
    expect(graphqlRead).not.toHaveBeenCalled();
    expect(graphqlWrite).not.toHaveBeenCalled();
    expect(shopifyTargetBeforeImage('shopify_product_translation', { product: { id: P1, title: 'x' } }, P1)).toEqual({ invalid: 'before_not_object' });
  });

  it('has no measured write yet: no run of it has written', () => {
    expect(isMeasuredShopifyWrite('shopify_product_translation', { tr_title: 'Titre' })).toBe(false);
  });

  it('is granted no product read standing in for its own on an apply', () => {
    expect(() => withShopifyApply(approvedRunContract(base), HOST, { form: 'shopify_product_translation', reads: [P1], writes: [] }, 'run-approved')).toThrow(/can write/);
    expect(() => withShopifyApply(approvedRunContract(base), HOST, {
      form: 'shopify_product_translation', reads: [P1],
      writes: [{ form: 'shopify_product_translation', op: 'register', gid: P1, after: { tr_title: 'Titre' }, locale: 'fr', digests: { tr_title: D1 } }],
    }, 'run-approved')).toThrow(/can write/);
  });
});

describe('the apply of a translation run', () => {
  const T1 = `${P1}#fr/title`;
  const register = { form: 'shopify_product_translation', op: 'register', gid: P1, after: { tr_title: 'Titre' }, locale: 'fr', digests: { tr_title: D1 } } as const;
  const remove = { form: 'shopify_product_translation', op: 'remove', gid: P1, after: { tr_meta_title: null }, locale: 'fr' } as const;
  const sends = (c: CapabilityContract, body: string | null): boolean =>
    body !== null && contractGrants('http_request', { method: 'POST', url: ENDPOINT, headers: { 'content-type': 'application/json' }, body }, c);

  it('is granted its reads and exactly its writes, each with its value, locale and digest', () => {
    const c = withShopifyApply(approvedRunContract(base), HOST, { form: 'shopify_product_translation', reads: [T1, `${P1}#fr/meta_title`], writes: [register, remove] }, 'run-approved');
    expect(sends(c, shopifyShopLocalesReadBody())).toBe(true);
    expect(sends(c, shopifyTranslationReadBody(P1, 'fr'))).toBe(true);
    expect(sends(c, shopifyTranslationRegisterBody(P1, { tr_title: 'Titre' }, 'fr', { tr_title: D1 }))).toBe(true);
    expect(sends(c, shopifyTranslationRemoveBody(P1, { tr_meta_title: null }, 'fr'))).toBe(true);
    expect(sends(c, shopifyTranslationRegisterBody(P1, { tr_title: 'Autre' }, 'fr', { tr_title: D1 }))).toBe(false);
    expect(sends(c, shopifyTranslationRegisterBody(P1, { tr_title: 'Titre' }, 'it', { tr_title: D1 }))).toBe(false);
    expect(sends(c, shopifyTranslationRegisterBody(P1, { tr_title: 'Titre' }, 'fr', { tr_title: 'f'.repeat(64) }))).toBe(false);
    expect(sends(c, shopifyTranslationRemoveBody(P1, { tr_title: null }, 'fr'))).toBe(false);
  });

  it('writes only the write its grant holds for the target, and only its very value', async () => {
    const graphqlWrite = vi.fn(() => Promise.resolve({ kind: 'ok' as const, value: {} }));
    const graphqlRead = vi.fn((_e: string, read: { form: string }) => Promise.resolve({ kind: 'ok' as const, value: read.form === 'shopify_shop_locales'
      ? { shopLocales: [{ locale: 'de', primary: true, published: true }, { locale: 'fr', primary: false, published: true }] }
      : { translatableResource: { resourceId: P1, translatableContent: [{ key: 'title', digest: D1 }], translations: [] } } }));
    const io = shopifyTranslationTargetIo({ graphqlWrite, graphqlRead } as unknown as ExternalClient, ENDPOINT, [register, remove]);
    expect(await io.write(T1, { tr_title: 'Autre' })).toEqual({ kind: 'refused' });
    expect(await io.write(T1, { tr_title: 'Titre', tr_meta_title: 'x' })).toEqual({ kind: 'refused' });
    expect(await io.write(`${P1}#it/title`, { tr_title: 'Titre' })).toEqual({ kind: 'refused' });
    expect(graphqlWrite).not.toHaveBeenCalled();
    await io.write(T1, { tr_title: 'Titre' });
    await io.write(`${P1}#fr/meta_title`, { tr_meta_title: null });
    expect(graphqlWrite.mock.calls.map((c) => (c as unknown[])[1])).toEqual([register, remove]);
    expect(await io.read(T1)).toEqual({ kind: 'ok', value: { tr_title: null } });
    expect(graphqlRead).toHaveBeenCalledWith(ENDPOINT, { form: 'shopify_translation_read', gid: P1, locale: 'fr' });
    // The locales are read once, before the first write, and not again.
    expect(graphqlRead.mock.calls.filter((c) => (c as unknown[])[1] !== undefined && ((c as unknown[])[1] as { form: string }).form === 'shopify_shop_locales')).toHaveLength(1);
  });

  it('halts as a refused read, not a refused write, when the locales read before its first write is refused', async () => {
    for (const [answer, reason] of [[{ kind: 'unauthorized', status: 403 }, BULK_HALT_REASONS.forbiddenRead], [{ kind: 'unauthorized' }, BULK_HALT_REASONS.unauthorized]] as const) {
      const graphqlWrite = vi.fn();
      const graphqlRead = vi.fn(() => Promise.resolve(answer));
      const io = shopifyTranslationTargetIo({ graphqlWrite, graphqlRead } as unknown as ExternalClient, ENDPOINT, [register]);
      await expect(io.write(T1, { tr_title: 'Titre' })).rejects.toMatchObject({ name: 'BulkWriterHalt', reason });
      expect(graphqlWrite).not.toHaveBeenCalled();
    }
  });

  it('halts before its first write once its locale has become the primary one or is gone', async () => {
    for (const locales of [[{ locale: 'fr', primary: true, published: true }], [{ locale: 'de', primary: true, published: true }]]) {
      const graphqlWrite = vi.fn();
      const graphqlRead = vi.fn(() => Promise.resolve({ kind: 'ok' as const, value: { shopLocales: locales } }));
      const io = shopifyTranslationTargetIo({ graphqlWrite, graphqlRead } as unknown as ExternalClient, ENDPOINT, [register]);
      await expect(io.write(T1, { tr_title: 'Titre' })).rejects.toMatchObject({ name: 'BulkWriterHalt', reason: BULK_HALT_REASONS.contract });
      expect(graphqlWrite).not.toHaveBeenCalled();
    }
  });

  describe('a write whose answer cannot say on its own (measured 2026-12-15)', () => {
    const D2 = 'fedcba9876543210'.repeat(4);
    const R = `${P1}#fr/meta_title`;
    const LOCALES = { shopLocales: [{ locale: 'de', primary: true, published: true }, { locale: 'fr', primary: false, published: true }] };
    const ok = (value: unknown): ExternalRead => ({ kind: 'ok', value });
    const DIGEST_NOT_CURRENT: ExternalRead = { kind: 'refused', digestNotCurrent: true };
    const NOTHING_REMOVED: ExternalRead = { kind: 'graphql_error', nothingRemoved: true };
    const resource = (content: unknown[], translations: unknown[] = []): ExternalRead => ok({ translatableResource: { resourceId: P1, translatableContent: content, translations } });
    const frMeta = { key: 'meta_title', value: 'Titre SEO', locale: 'fr', outdated: false };
    const ioAnswering = (written: ExternalRead | ExternalRead[], reread: ExternalRead) => {
      const answers = Array.isArray(written) ? [...written] : [written];
      const graphqlWrite = vi.fn(() => Promise.resolve(answers.length > 1 ? answers.shift()! : answers[0]!));
      const graphqlRead = vi.fn((_e: string, read: { form: string }) => Promise.resolve(read.form === 'shopify_shop_locales' ? ok(LOCALES) : reread));
      const io = shopifyTranslationTargetIo({ graphqlWrite, graphqlRead } as unknown as ExternalClient, ENDPOINT, [register, remove]);
      const rereads = () => graphqlRead.mock.calls.filter((c) => c[1].form === 'shopify_translation_read');
      return { io, rereads, graphqlRead };
    };

    it('takes a refused register as a conflict only when a read again finds the text moved on from the digest sent', async () => {
      const { io, rereads, graphqlRead } = ioAnswering(DIGEST_NOT_CURRENT, resource([{ key: 'title', digest: D2 }]));
      expect(await io.write(T1, { tr_title: 'Titre' })).toEqual({ kind: 'stale' });
      expect(rereads()).toHaveLength(1);
      expect(graphqlRead).toHaveBeenCalledWith(ENDPOINT, { form: 'shopify_translation_read', gid: P1, locale: 'fr' });
    });

    it.each([
      ['the text still has the digest sent', resource([{ key: 'title', digest: D1 }])],
      ['the product is gone', ok({ translatableResource: null })],
      ['the product has no such text', resource([{ key: 'handle', digest: D2 }])],
      ['the read again is not readable', ok({})],
      ['the read again has no clear answer', { kind: 'graphql_error' } as ExternalRead],
      ['the read again is refused', { kind: 'refused' } as ExternalRead],
    ])('keeps a refused register a refusal when %s', async (_what, reread) => {
      const { io, rereads } = ioAnswering(DIGEST_NOT_CURRENT, reread);
      expect(await io.write(T1, { tr_title: 'Titre' })).toEqual(DIGEST_NOT_CURRENT);
      expect(rereads()).toHaveLength(1);
    });

    it.each([
      ['taken', ok({}), ok({})],
      ['without a clear answer', { kind: 'graphql_error' } as ExternalRead, { kind: 'graphql_error' }],
      ['refused for another cause', { kind: 'refused' } as ExternalRead, { kind: 'refused' }],
    ])('reads nothing again after a register the store has %s', async (_what, written, expected) => {
      const { io, rereads } = ioAnswering(written, resource([{ key: 'title', digest: D2 }]));
      expect(await io.write(T1, { tr_title: 'Titre' })).toEqual(expected);
      expect(rereads()).toHaveLength(0);
    });

    it.each([
      ['no translation at all', resource([{ key: 'meta_title', digest: D1 }])],
      ['only a translation of another text', resource([{ key: 'meta_title', digest: D1 }, { key: 'title', digest: D2 }], [{ key: 'title', value: 'Titre', locale: 'fr', outdated: false }])],
    ])('takes a removal that removed nothing as done, already gone, when a read again finds the product with %s', async (_what, reread) => {
      const { io, rereads } = ioAnswering(NOTHING_REMOVED, reread);
      expect(await io.write(R, { tr_meta_title: null })).toEqual({ kind: 'ok', value: null });
      expect(rereads()).toHaveLength(1);
      expect(io.foundRemoved(R)).toBe(true);
      expect(io.foundRemoved(T1)).toBe(false);
    });

    it.each([
      ['the translation is still there', resource([{ key: 'meta_title', digest: D1 }], [frMeta])],
      ['the product is gone', ok({ translatableResource: null })],
      ['the product has no such text', resource([{ key: 'title', digest: D1 }])],
      ['the read again is not readable', ok({})],
      ['the read again has no clear answer', { kind: 'graphql_error' } as ExternalRead],
      ['the read again is refused', { kind: 'refused' } as ExternalRead],
    ])('keeps a removal that removed nothing without a clear answer when %s', async (_what, reread) => {
      const { io, rereads } = ioAnswering(NOTHING_REMOVED, reread);
      expect(await io.write(R, { tr_meta_title: null })).toEqual(NOTHING_REMOVED);
      expect(rereads()).toHaveLength(1);
      expect(io.foundRemoved(R)).toBe(false);
    });

    it.each([
      ['refused (a product that is gone)', { kind: 'refused' } as ExternalRead],
      ['taken', ok({})],
      ['answered without a clear answer of another kind', { kind: 'graphql_error' } as ExternalRead],
    ])('reads nothing again after a removal the store has %s', async (_what, written) => {
      const { io, rereads } = ioAnswering(written, resource([{ key: 'meta_title', digest: D1 }]));
      expect(await io.write(R, { tr_meta_title: null })).toEqual(written);
      expect(rereads()).toHaveLength(0);
      expect(io.foundRemoved(R)).toBe(false);
    });

    it.each([
      ['a register', T1, { tr_title: 'Titre' }, DIGEST_NOT_CURRENT],
      ['a removal', R, { tr_meta_title: null }, NOTHING_REMOVED],
    ])('halts on a read again that halts any read, after %s', async (_what, key, value, written) => {
      for (const halt of [{ kind: 'reconnect', why: 'ended' }, { kind: 'not_granted' }, { kind: 'no_credential' }] as ExternalRead[]) {
        const { io } = ioAnswering(written, halt);
        expect(await io.write(key, value)).toEqual(halt);
        expect(io.foundRemoved(key)).toBe(false);
      }
    });

    it.each([
      ['a register', T1, { tr_title: 'Titre' }, DIGEST_NOT_CURRENT],
      ['a removal', R, { tr_meta_title: null }, NOTHING_REMOVED],
    ])('halts as a refused read when the read again after %s refuses the credential', async (_what, key, value, written) => {
      for (const [status, reason] of [[403, BULK_HALT_REASONS.forbiddenRead], [401, BULK_HALT_REASONS.unauthorized]] as const) {
        const { io } = ioAnswering(written, { kind: 'unauthorized', status });
        await expect(io.write(key, value)).rejects.toMatchObject({ name: 'BulkWriterHalt', reason });
        expect(io.foundRemoved(key)).toBe(false);
      }
    });

    it('halts the writer on a refused credential in the read again, before and after a write it accepted', async () => {
      for (const [status, reason] of [[403, BULK_HALT_REASONS.forbiddenRead], [401, BULK_HALT_REASONS.unauthorized]] as const) {
        // First the removal: no write accepted yet in the pass.
        const first = ioAnswering(NOTHING_REMOVED, { kind: 'unauthorized', status });
        const w = externalWriter({} as ExternalClient, { sleep: async () => {}, io: first.io, digestsOf: first.io.digestsOf, foundRemoved: first.io.foundRemoved });
        await expect(w.write(R, { absent: false, value: { tr_meta_title: null } }, () => {}, () => {})).rejects.toMatchObject({ name: 'BulkWriterHalt', reason });
        // Then a register taken, and the removal after it: a 403 is still the read's, never the target's alone.
        let rereadAnswer: ExternalRead = resource([{ key: 'title', digest: D1 }]);
        const graphqlWrite = vi.fn((_e: string, w2: { op: string }) => Promise.resolve(w2.op === 'register' ? ok({}) : NOTHING_REMOVED));
        const graphqlRead = vi.fn((_e: string, read: { form: string }) => Promise.resolve(read.form === 'shopify_shop_locales' ? ok(LOCALES) : rereadAnswer));
        const io = shopifyTranslationTargetIo({ graphqlWrite, graphqlRead } as unknown as ExternalClient, ENDPOINT, [register, remove]);
        const v = externalWriter({} as ExternalClient, { sleep: async () => {}, io, digestsOf: io.digestsOf, foundRemoved: io.foundRemoved });
        expect(await v.write(T1, { absent: false, value: { tr_title: 'Titre' } }, () => {}, () => {})).toMatchObject({ result: 'written' });
        rereadAnswer = { kind: 'unauthorized', status };
        await expect(v.write(R, { absent: false, value: { tr_meta_title: null } }, () => {}, () => {})).rejects.toMatchObject({ name: 'BulkWriterHalt', reason });
      }
    });

    it('forgets a removal found done once the target is written again, a write it refuses included', async () => {
      const { io } = ioAnswering([NOTHING_REMOVED, ok({}), NOTHING_REMOVED], resource([{ key: 'meta_title', digest: D1 }]));
      await io.write(R, { tr_meta_title: null });
      expect(io.foundRemoved(R)).toBe(true);
      await io.write(R, { tr_meta_title: null });
      expect(io.foundRemoved(R)).toBe(false);
      await io.write(R, { tr_meta_title: null });
      expect(io.foundRemoved(R)).toBe(true);
      expect(await io.write(R, { tr_meta_title: 'x' })).toEqual({ kind: 'refused' });
      expect(io.foundRemoved(R)).toBe(false);
    });

    it('reaches the writer: a removal found done is booked as already, a moved text as a conflict', async () => {
      const removing = ioAnswering(NOTHING_REMOVED, resource([{ key: 'meta_title', digest: D1 }]));
      const w = externalWriter({} as ExternalClient, { sleep: async () => {}, io: removing.io, digestsOf: removing.io.digestsOf, foundRemoved: removing.io.foundRemoved });
      expect(await w.write(R, { absent: false, value: { tr_meta_title: null } }, () => {}, () => {})).toMatchObject({ result: 'already' });
      const registering = ioAnswering(DIGEST_NOT_CURRENT, resource([{ key: 'title', digest: D2 }]));
      const v = externalWriter({} as ExternalClient, { sleep: async () => {}, io: registering.io, digestsOf: registering.io.digestsOf, foundRemoved: registering.io.foundRemoved });
      await expect(v.write(T1, { absent: false, value: { tr_title: 'Titre' } }, () => {}, () => {})).rejects.toBeInstanceOf(BulkWriteConflict);
    });
  });
});

describe('the store\'s answer to a translation write, as measured 2026-12-15', () => {
  const answer = (data: unknown): ExternalRead => graphqlWriteAnswer({ kind: 'ok', value: data });
  const error = (code: string): unknown => ({ field: ['translations', '0', 'x'], message: 'm', code });

  it('marks a register refused for a digest that is not current, and only that', () => {
    expect(answer({ translationsRegister: { translations: [], userErrors: [error('INVALID_TRANSLATABLE_CONTENT')] } })).toEqual({ kind: 'refused', digestNotCurrent: true });
    for (const data of [
      { translationsRegister: { translations: [], userErrors: [error('INVALID_TRANSLATABLE_CONTENT'), error('FAILS_RESOURCE_VALIDATION')] } },
      { translationsRegister: { translations: [], userErrors: [error('INVALID_LOCALE_FOR_SHOP')] } },
      { translationsRegister: { translations: null, userErrors: [error('RESOURCE_NOT_FOUND')] } },
      { translationsRegister: { translations: [], userErrors: [{ message: 'no code' }] } },
      { productUpdate: { product: null, userErrors: [error('INVALID_TRANSLATABLE_CONTENT')] } },
    ]) expect(answer(data), JSON.stringify(data)).toEqual({ kind: 'refused' });
  });

  it('marks a removal answered with nothing at all, and only that', () => {
    expect(answer({ translationsRemove: { translations: null, userErrors: [] } })).toEqual({ kind: 'graphql_error', nothingRemoved: true });
    for (const data of [
      { translationsRemove: { translations: [], userErrors: [] } },
      { translationsRemove: { userErrors: [] , other: null } },
      { translationsRemove: { translations: null, userErrors: [], other: 1 } },
      { metafieldsDelete: { deletedMetafields: null, userErrors: [] } },
      { translationsRegister: { translations: null, userErrors: [] } },
    ]) expect(answer(data), JSON.stringify(data)).toEqual({ kind: 'graphql_error' });
    expect(answer({ translationsRemove: { translations: null, userErrors: [error('RESOURCE_NOT_FOUND')] } })).toEqual({ kind: 'refused' });
  });
});

describe('the halt on writing translations', () => {
  const ALL = ['read_products', 'write_products', 'write_translations', 'read_translations', 'read_locales'];
  const grant = (asked: string[], granted: string[], consent?: unknown): Record<string, unknown> => ({ asked_scope: asked, granted_scope: granted, ...(consent === undefined ? {} : { consent_version: consent }) });

  it('needs all three scopes asked for, whatever was granted', () => {
    for (const missing of SHOPIFY_TRANSLATION_SCOPES) {
      expect(translationWriteAccess(grant(ALL.filter((s) => s !== missing), ALL, SHOPIFY_CONSENT_VERSION)), missing).toBe('not_asked');
    }
    expect(translationWriteAccess(undefined)).toBe('not_asked');
    expect(translationWriteAccess(null)).toBe('not_asked');
    expect(translationWriteAccess({ asked_scope: 'write_translations,read_translations,read_locales', granted_scope: ALL })).toBe('not_asked');
  });

  it('needs all three granted once asked for', () => {
    for (const missing of SHOPIFY_TRANSLATION_SCOPES) {
      expect(translationWriteAccess(grant(ALL, ALL.filter((s) => s !== missing), SHOPIFY_CONSENT_VERSION)), missing).toBe('not_granted');
    }
  });

  it('writes nothing under the current customer text, which does not name translations', () => {
    expect(translationWriteAccess(grant(ALL, ALL, SHOPIFY_CONSENT_VERSION))).toBe('consent_not_covering');
    expect(SHOPIFY_TRANSLATION_CONSENT_VERSIONS).not.toContain(SHOPIFY_CONSENT_VERSION);
  });

  it('writes only under the one text that names translations', () => {
    expect(SHOPIFY_TRANSLATION_CONSENT_VERSIONS).toHaveLength(1);
    expect(Object.isFrozen(SHOPIFY_TRANSLATION_CONSENT_VERSIONS)).toBe(true);
    expect(translationWriteAccess(grant(ALL, ALL, SHOPIFY_TRANSLATION_CONSENT_VERSIONS[0]))).toBe('writable');
    const wide = SHOPIFY_TRANSLATION_CONSENT_VERSIONS[0]!;
    for (const consent of [undefined, null, '', 'bd121d2355d89db5x', `${wide}x`, wide.toUpperCase(), 7, [wide]]) {
      expect(translationWriteAccess(grant(ALL, ALL, consent)), JSON.stringify(consent)).toBe('consent_not_covering');
    }
  });

  // The wider text says every sentence the product text says, plus translations, so a connection
  // confirmed under it may write what one confirmed under the product text may: its fields and its
  // images.
  it('opens product and image fields under the text that names translations, as under the product text', () => {
    const wide = SHOPIFY_TRANSLATION_CONSENT_VERSIONS[0]!;
    const product = { form: 'shopify_product' as const, writes: [{ after: { descriptionHtml: '<p>a</p>', title: 'a' } }] };
    const image = { form: 'shopify_media_alt' as const, writes: [{ after: { alt: 'a' } }] };
    const translation = { form: 'shopify_product_translation' as const, writes: [{ after: { tr_title: 'a' } }] };
    for (const apply of [product, image, translation]) {
      expect(shopifyConsentBlock(apply, { consent_version: wide }), apply.form).toEqual([]);
      expect(shopifyConsentBlock(apply, { consent_version: SHOPIFY_CONSENT_VERSION }), apply.form).toEqual([]);
    }
    expect(shopifyConsentBlock(product, { consent_version: `${wide}x` })).toEqual(['descriptionHtml']);
    expect(shopifyConsentBlock(translation, {})).toEqual(['tr_title']);
  });

  it('is asked for only when the profile names it', () => {
    const shopify = OAUTH_PRESETS.get('shopify')!;
    for (const scope of SHOPIFY_TRANSLATION_SCOPES) expect(shopify.allowedScopes, scope).toContain(scope);
    expect(shopify.requiredScopes).toEqual([]);
  });
});

describe('the translation list', () => {
  const source = (over: Partial<BulkListSource> = {}): BulkListSource => ({
    form: SHOPIFY_TRANSLATION_LIST_FORM, path: '', filters: {}, idField: 'id', method: null, after: { tr_title: null, tr_meta_title: null }, locale: 'fr', ...over,
  });

  it('is a Shopify list written with the translation form', () => {
    expect(isShopifyListForm(SHOPIFY_TRANSLATION_LIST_FORM)).toBe(true);
    expect(shopifyWriteFormOfList(SHOPIFY_TRANSLATION_LIST_FORM)).toBe('shopify_product_translation');
  });

  it('is read as stored only with its locale and translation fields', () => {
    expect(isOfferedListSource(source())).toBe(true);
    expect(isOfferedListSource(source({ after: { tr_title: 'Titre' } }))).toBe(true);
    const { locale: _dropped, ...noLocale } = source();
    void _dropped;
    for (const bad of [
      noLocale as BulkListSource, source({ locale: 'FR' }), source({ locale: 'fr/it' }), source({ after: {} }),
      source({ after: { tr_handle: null } }), source({ after: { title: null } }), source({ after: { tr_title: 'x', tr_meta_title: null } }),
      source({ after: { tr_title: '' } }), source({ path: '/x' }), source({ filters: { vendor: 'x' } }), source({ method: 'PATCH' }),
    ]) expect(isOfferedListSource(bad), JSON.stringify(bad)).toBe(false);
  });

  it('is the only list that names a locale', () => {
    expect(isOfferedListSource({ form: SHOPIFY_LIST_FORM, path: '', filters: {}, idField: 'id', method: null, after: { title: 'x' }, locale: 'fr' })).toBe(false);
    expect(isOfferedListSource({ form: SHOPIFY_LIST_FORM, path: '', filters: {}, idField: 'id', method: null, after: { title: 'x' } })).toBe(true);
  });

  it('is planned from a model\'s input only with a judge, as the judge\'s template', () => {
    const input = { form: SHOPIFY_TRANSLATION_LIST_FORM, locale: 'fr', after: { tr_title: null } };
    expect(() => parseListSource(HOST, input, 'PATCH', () => null)).toThrow(/is planned with a judge/);
    expect(parseListSource(HOST, input, 'PATCH', () => null, { judged: true })).toEqual({ form: SHOPIFY_TRANSLATION_LIST_FORM, path: '', filters: {}, idField: 'id', method: null, after: { tr_title: null }, locale: 'fr' });
    // A judged plan sets no text of its own: one text the owner confirmed would be every product's translation.
    expect(() => parseListSource(HOST, { ...input, after: { tr_title: 'Huile' } }, 'PATCH', () => null, { judged: true })).toThrow(/as the judge's template/);
    expect(() => parseListSource('example.com', input, 'PATCH', () => null, { judged: true })).toThrow(/target_host must be <store>\.myshopify\.com/);
  });

  it('takes the description as a judge\'s template, its length bounded as HTML', () => {
    // Read again from the ledger when a run is started, so it holds whatever a planner may name.
    const rule = normalizeJudgeRule(
      { rule: 'Translate faithfully.', schema: { tr_body_html: { type: 'string', maxLength: 20000 } }, context: TRANSLATION_CONTEXT_FIELDS },
      { idField: 'id', contextFields: contextFieldsOfListForm(SHOPIFY_TRANSLATION_LIST_FORM), htmlFields: htmlFieldsOfListForm(SHOPIFY_TRANSLATION_LIST_FORM), translation: true },
    );
    expect(rule.schema.properties['tr_body_html']).toEqual(expect.objectContaining({ type: 'string', maxLength: 20000 }));
    const parsed = parseListSource(HOST, { form: SHOPIFY_TRANSLATION_LIST_FORM, locale: 'it', after: judgeTemplate(rule) }, 'PATCH', () => null, { judged: true });
    expect(parsed.after).toEqual({ tr_body_html: null });
    expect(isOfferedListSource(parsed)).toBe(true);
  });

  it('has its title and SEO texts checked as SEO texts, and its description as HTML', () => {
    expect(seoFieldsOfListForm(SHOPIFY_TRANSLATION_LIST_FORM)).toEqual(['tr_title', 'tr_meta_title', 'tr_meta_description']);
    expect(htmlFieldsOfListForm(SHOPIFY_TRANSLATION_LIST_FORM)).toEqual(['tr_body_html']);
  });
});

describe('the reads of a translation run', () => {
  const t = (n: number, key: string, locale = 'fr'): string => shopifyTranslationTargetKey(`gid://shopify/Product/${String(n)}`, locale, key)!;
  const sends = (c: CapabilityContract, body: string | null): boolean =>
    body !== null && contractGrants('http_request', { method: 'POST', url: ENDPOINT, headers: { 'content-type': 'application/json' }, body }, c);

  it('grants the locales and each product\'s read in the run\'s locale, and nothing else', () => {
    const targets = [t(101, 'title'), t(101, 'meta_title'), t(102, 'title')];
    const c = withShopifyRead(engineReadContract(base), HOST, { phase: 'translations', targets });
    for (const b of shopifyTranslationReadBodies(targets)!) expect(sends(c, b)).toBe(true);
    expect(sends(c, shopifyTranslationReadBody('gid://shopify/Product/101', 'it'))).toBe(false);
    expect(sends(c, shopifyTranslationReadBody('gid://shopify/Product/103', 'fr'))).toBe(false);
    expect(sends(c, shopifyTranslationRegisterBody(P1, { tr_title: 'x' }, 'fr', { tr_title: D1 }))).toBe(false);
  });

  it('grants nothing for targets of two locales', () => {
    expect(() => withShopifyRead(engineReadContract(base), HOST, { phase: 'translations', targets: [t(101, 'title'), t(102, 'title', 'it')] })).toThrow(/only granted/);
  });

  it('lists one target per product and text, an unusable item kept as it is', () => {
    expect(shopifyTranslationListItems([{ key: P1, id: '101' }, { invalid: 'list_item_no_id' }], { tr_title: 'a', tr_meta_description: 'b' }, 'fr')).toEqual([
      { key: `${P1}#fr/title`, id: '101/title' },
      { key: `${P1}#fr/meta_description`, id: '101/meta_description' },
      { invalid: 'list_item_no_id' },
    ]);
    expect(shopifyTranslationListItems([{ key: 'gid://shopify/ProductImage/1', id: '1' }], { tr_title: 'a' }, 'fr')).toEqual([{ invalid: 'bad_key' }]);
  });

  it('reads a target\'s before-image as its one text, its digest, the text it translates, its mark and its product\'s title', () => {
    const data = { translatableResource: { resourceId: P1, translatableContent: [{ key: 'title', value: 'Olivenöl', digest: D1 }], translations: [{ key: 'title', value: 'Huile', outdated: false, locale: 'fr' }] } };
    expect(shopifyTranslationBeforeImage(data, `${P1}#fr/title`)).toEqual({ value: { tr_title: 'Huile' }, digests: { tr_title: D1 }, sources: { tr_title: 'Olivenöl' }, sourceLocale: null, outdated: false, title: 'Olivenöl' });
    expect(shopifyTranslationBeforeImage(data, `${P1}#fr/meta_title`)).toEqual({ invalid: 'field_missing', title: 'Olivenöl' });
    expect(shopifyTranslationBeforeImage({ translatableResource: null }, `${P1}#fr/title`)).toEqual({ invalid: 'not_found' });
    expect(shopifyTranslationBeforeImage({}, `${P1}#fr/title`)).toEqual({ invalid: 'before_not_object' });
    expect(shopifyTranslationBeforeImage(data, P1)).toEqual({ invalid: 'bad_key' });
  });
});

