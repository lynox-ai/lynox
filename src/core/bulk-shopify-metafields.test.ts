/**
 * A Shopify store's product metafields as the targets of an external bulk run
 * (`shopify_product_metafields`). The store's answers below are the ones the development store
 * gave on 2026-12-09, word for word: a write whose digest is out of date, one whose digest names
 * a value that is gone, one whose type no longer fits the definition, and the removal of a
 * metafield that is already gone.
 */
import { describe, it, expect } from 'vitest';
import { BulkWriteConflict } from './bulk-apply.js';
import { externalWriter, graphqlWriteAnswer, refusedAnswer, type ExternalClient, type ExternalRead, type TargetIo } from './bulk-external.js';

const ok = (value: unknown): ExternalRead => ({ kind: 'ok', value });

/** `metafieldsSet` with a digest the metafield no longer has (also: a digest that is no digest, or `null` on one that exists). */
const STALE_OBJECT = { metafieldsSet: { metafields: [], userErrors: [{ field: ['metafields', '0'], message: 'The resource has been updated since it was loaded. Try again with an updated `compareDigest` value.', code: 'STALE_OBJECT' }] } };
/** `metafieldsSet` with a digest, on a product that no longer has the metafield. */
const INVALID_COMPARE_DIGEST = { metafieldsSet: { metafields: [], userErrors: [{ field: ['metafields', '0'], message: 'Invalid `compareDigest` value.', code: 'INVALID_COMPARE_DIGEST' }] } };
/** `metafieldsSet` with a type the definition does not have. */
const INVALID_TYPE = { metafieldsSet: { metafields: [], userErrors: [{ field: ['metafields', '0', 'type'], message: 'Type \'multi_line_text_field\' must be consistent with the definition\'s type: \'single_line_text_field\'.', code: 'INVALID_TYPE' }] } };
/** `metafieldsSet` with an empty value: refused, but not because the target moved on. */
const INVALID_VALUE = { metafieldsSet: { metafields: [], userErrors: [{ field: ['metafields', '0', 'value'], message: 'Value can\'t be blank.', code: 'INVALID_VALUE' }] } };
/** `metafieldsDelete` of a metafield that is already gone: no error, `null` in its place. */
const DELETED_ALREADY = { metafieldsDelete: { deletedMetafields: [null], userErrors: [] } };

describe('a metafield write the store refuses', () => {
  it('is stale when the digest is out of date, names a value that is gone, or the type no longer fits', () => {
    expect(graphqlWriteAnswer(ok(STALE_OBJECT))).toEqual({ kind: 'stale' });
    expect(graphqlWriteAnswer(ok(INVALID_COMPARE_DIGEST))).toEqual({ kind: 'stale' });
    expect(graphqlWriteAnswer(ok(INVALID_TYPE))).toEqual({ kind: 'stale' });
  });

  it('is refused for any other code, or an error without one', () => {
    expect(graphqlWriteAnswer(ok(INVALID_VALUE))).toEqual({ kind: 'refused' });
    expect(graphqlWriteAnswer(ok({ metafieldsSet: { metafields: [], userErrors: [{ field: ['metafields'], message: 'm' }] } }))).toEqual({ kind: 'refused' });
    expect(graphqlWriteAnswer(ok({ metafieldsSet: { metafields: [], userErrors: [{ field: ['metafields'], message: 'm', code: 'stale_object' }] } }))).toEqual({ kind: 'refused' });
  });

  it('counts as a write the host did not act on', () => {
    expect(refusedAnswer({ kind: 'stale' })).toBe(true);
  });

  it('passes a removal of a metafield already gone as an answer, for the caller to tell apart', () => {
    expect(graphqlWriteAnswer(ok(DELETED_ALREADY))).toEqual(ok(DELETED_ALREADY));
  });
});

describe('the writer, on a write the store refuses as stale', () => {
  const client = { track: () => () => [] } as unknown as ExternalClient;
  function writerAnswering(answer: unknown): { write: (after: Record<string, string>) => Promise<unknown>; refusals: () => number } {
    let refusals = 0;
    const io: TargetIo = {
      read: () => Promise.resolve(ok({})),
      async write(_key, _value, onSend, onRefused) {
        onSend?.();
        const got = graphqlWriteAnswer(ok(answer));
        if (refusedAnswer(got)) { refusals++; onRefused?.(); }
        return got;
      },
    };
    const w = externalWriter(client, { sleep: async () => {}, io });
    return { write: (after) => w.write('gid://shopify/Product/1', { absent: false, value: after }, () => {}, () => {}), refusals: () => refusals };
  }

  it.each([['STALE_OBJECT', STALE_OBJECT], ['INVALID_COMPARE_DIGEST', INVALID_COMPARE_DIGEST], ['INVALID_TYPE', INVALID_TYPE]])(
    'throws a conflict for %s, booked as a send the host refused',
    async (_code, answer) => {
      const w = writerAnswering(answer);
      await expect(w.write({ 'metafield:custom.material': 'Oak' })).rejects.toBeInstanceOf(BulkWriteConflict);
      expect(w.refusals()).toBe(1);
    },
  );

  it('throws no conflict for a refusal of another kind', async () => {
    const w = writerAnswering(INVALID_VALUE);
    const err = await w.write({ 'metafield:custom.material': 'Oak' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(BulkWriteConflict);
  });
});
