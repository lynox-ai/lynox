/**
 * A Shopify store's product metafields as the targets of an external bulk run
 * (`shopify_product_metafields`). The store's answers below are the ones the development store
 * gave on 2026-12-09, word for word: a write whose digest is out of date, one whose digest names
 * a value that is gone, one whose type no longer fits the definition, and the removal of a
 * metafield that is already gone.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BulkWriteConflict, runBulkEffect } from './bulk-apply.js';
import { EngineDb } from './engine-db.js';
import { BULK_HALT_REASONS, BULK_IDLE_RETENTION_MS, BulkLedger, canonicalMetafieldBindings, type BulkMetafieldBinding } from './bulk-ledger.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { isOfferedListSource, listReadContract, parseListSource, type BulkListSource } from './bulk-list.js';
import { SHOPIFY_CONSENT_VERSION } from './oauth-presets.js';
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

// ── The run in the ledger ───────────────────────────────────────────────────

const HOST = 'acme.myshopify.com';
const product = (n: number): string => `gid://shopify/Product/${String(n)}`;
const scan = (): null => null;
const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const BINDINGS: BulkMetafieldBinding[] = [
  { namespace: 'custom', key: 'material', type: 'single_line_text_field' },
  { namespace: 'custom', key: 'delivery_date', type: 'date' },
];

describe('the metafield list source', () => {
  it('takes 1 to 5 metafields of custom, each set to text that is not empty', () => {
    const src = parseListSource(HOST, { form: 'shopify_metafields', after: { 'metafield:custom.material': 'Wool' } }, 'PATCH', scan);
    expect(src).toEqual({ form: 'shopify_metafields', path: '', filters: {}, idField: 'id', method: null, after: { 'metafield:custom.material': 'Wool' } });
    expect(isOfferedListSource(src)).toBe(true);
  });

  it.each([
    ['a field that is no metafield', { title: 'x' }],
    ['a namespace other than custom', { 'metafield:shopify.material': 'x' }],
    ['a key with upper-case letters', { 'metafield:custom.Material': 'x' }],
    ['an empty value', { 'metafield:custom.material': '' }],
    ['a cleared value', { 'metafield:custom.material': null }],
    ['a number', { 'metafield:custom.weight': 3 }],
    ['six metafields', Object.fromEntries(['aa', 'bb', 'cc', 'dd', 'ee', 'ff'].map((k) => [`metafield:custom.${k}`, 'x']))],
  ])('refuses %s', (_name, after) => {
    expect(() => parseListSource(HOST, { form: 'shopify_metafields', after }, 'PATCH', scan)).toThrow(/metafield/);
  });

  it('refuses a host that is no store, and a path, filters or id_field', () => {
    const after = { 'metafield:custom.material': 'Wool' };
    expect(() => parseListSource('shop.example.com', { form: 'shopify_metafields', after }, 'PATCH', scan)).toThrow(/myshopify/);
    expect(() => parseListSource(HOST, { form: 'shopify_metafields', after, path: '/x' }, 'PATCH', scan)).toThrow(/path/);
    expect(() => parseListSource(HOST, { form: 'shopify_metafields', after, filters: {} }, 'PATCH', scan)).toThrow(/filters/);
  });

  it('is not offered once its stored after-state no longer fits', () => {
    const stored: BulkListSource = { form: 'shopify_metafields', path: '', filters: {}, idField: 'id', method: null, after: { 'metafield:custom.material': '' } };
    expect(isOfferedListSource(stored)).toBe(false);
    expect(isOfferedListSource({ ...stored, after: { 'metafield:custom.material': 'Wool' }, filters: { vendor: 'x' } })).toBe(false);
  });
});

describe('canonicalMetafieldBindings', () => {
  it('sorts by namespace and key, and keeps only namespace, key and type', () => {
    const extra = BINDINGS.map((b) => ({ ...b, id: 'gid://shopify/MetafieldDefinition/1' }));
    expect(canonicalMetafieldBindings(extra)).toBe(JSON.stringify([
      { namespace: 'custom', key: 'delivery_date', type: 'date' },
      { namespace: 'custom', key: 'material', type: 'single_line_text_field' },
    ]));
  });

  it.each([
    ['none', []],
    ['another namespace', [{ namespace: 'shopify', key: 'material', type: 'single_line_text_field' }]],
    ['a key the engine does not write', [{ namespace: 'custom', key: 'Material', type: 'single_line_text_field' }]],
    ['a type outside the list', [{ namespace: 'custom', key: 'material', type: 'json' }]],
    ['a key twice', [BINDINGS[0]!, { ...BINDINGS[0]!, type: 'date' }]],
  ])('refuses %s', (_name, bindings) => {
    expect(canonicalMetafieldBindings(bindings as BulkMetafieldBinding[])).toBeNull();
  });
});

describe('a metafield run in the ledger', () => {
  let dir: string;
  let engineDb: EngineDb;
  let ledger: BulkLedger;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-shopify-metafields-')));
    engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
    ledger = new BulkLedger(engineDb);
    vi.stubEnv('LYNOX_FEATURE_SHOPIFY_BULK_READ', '1');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    engineDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const AFTER = { 'metafield:custom.material': 'Wool', 'metafield:custom.delivery_date': '2026-12-24' };

  /** A run listed and read as the preview would: two products, each read with a digest per field. */
  function listed(after: Record<string, unknown> = AFTER, digests: Record<string, string | null> = { 'metafield:custom.material': DIGEST_A, 'metafield:custom.delivery_date': null }): string {
    const src = parseListSource(HOST, { form: 'shopify_metafields', after }, 'PATCH', scan);
    const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source: src, readContract: listReadContract(HOST, src) });
    if (!out.ok) throw new Error(out.reason);
    const id = out.status.id;
    const started = ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! });
    if (!started.ok) throw new Error(started.reason);
    expect(ledger.recordListPage(id, { page: 1, items: [{ key: product(1), id: '1' }, { key: product(2), id: '2' }], bytes: 10 })).toMatchObject({ ok: true });
    expect(ledger.finishList(id, () => listReadContract(HOST, src))).toBe('listed');
    // Listed, the run stops for the owner to read on (`BULK_HALT_REASONS.listed`).
    expect(ledger.resumePreview(id).ok).toBe(true);
    for (const seq of ledger.listUnread(id)) {
      expect(ledger.recordRead(id, seq, { before: { 'metafield:custom.material': 'Cotton', 'metafield:custom.delivery_date': null }, digests })).toBe(true);
    }
    expect(ledger.finishPreview(id)).toBe(true);
    return id;
  }
  // An unmeasured form writes one target first (its probe).
  const approve = (id: string) => ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 });
  const setColumn = (id: string, value: string | null): void => {
    engineDb.getDb().prepare('UPDATE bulk_runs SET metafield_types = ? WHERE id = ?').run(value, id);
  };

  it('binds its definitions once, before it is approved, and reads them back by key', () => {
    const id = listed();
    expect(ledger.metafieldTypesOf(id)).toBeNull();
    expect(ledger.bindMetafieldTypes(id, BINDINGS)).toBe(true);
    expect(ledger.metafieldTypesOf(id)).toEqual({ delivery_date: 'date', material: 'single_line_text_field' });
    // A preview may bind again before the approval; the checksum moves with it.
    const before = ledger.computeChecksum(id);
    expect(ledger.bindMetafieldTypes(id, [BINDINGS[0]!, { ...BINDINGS[1]!, type: 'single_line_text_field' }])).toBe(true);
    expect(ledger.computeChecksum(id)).not.toBe(before);
  });

  it('refuses a binding that does not fit, and binds nothing on a run of another form', () => {
    const id = listed();
    expect(ledger.bindMetafieldTypes(id, [{ namespace: 'custom', key: 'material', type: 'json' }])).toBe(false);
    expect(ledger.metafieldTypesOf(id)).toBeNull();
    const src = parseListSource(HOST, { form: 'shopify', after: { title: 'x' } }, 'PATCH', scan);
    const other = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source: src, readContract: listReadContract(HOST, src) });
    if (!other.ok) throw new Error(other.reason);
    expect(ledger.bindMetafieldTypes(other.status.id, BINDINGS)).toBe(false);
  });

  it('is not approved, resumed or written without its binding', () => {
    const id = listed();
    expect(approve(id)).toEqual({ ok: false, reason: 'wrong_phase' });
    expect(ledger.shopifyApplyOf(id)).toBeNull();
    expect(ledger.bindMetafieldTypes(id, BINDINGS)).toBe(true);
    expect(approve(id)).toMatchObject({ ok: true });
    // A binding gone or edited after the approval: no resume, no grant.
    setColumn(id, null);
    expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 2 })).toEqual({ ok: false, reason: 'wrong_phase' });
    expect(ledger.shopifyApplyOf(id)).toBeNull();
    setColumn(id, JSON.stringify(BINDINGS));
    expect(ledger.metafieldTypesOf(id)).toBeNull();
    expect(ledger.shopifyApplyOf(id)).toBeNull();
  });

  it('freezes its binding with the approval', () => {
    const id = listed();
    expect(ledger.bindMetafieldTypes(id, BINDINGS)).toBe(true);
    expect(approve(id)).toMatchObject({ ok: true });
    expect(ledger.bindMetafieldTypes(id, [BINDINGS[0]!])).toBe(false);
    expect(ledger.metafieldTypesOf(id)).toEqual({ delivery_date: 'date', material: 'single_line_text_field' });
  });

  it('loses its binding when the idle run is emptied, and takes no new one afterwards', () => {
    const id = listed();
    expect(ledger.bindMetafieldTypes(id, BINDINGS)).toBe(true);
    expect(ledger.purgeIdleRuns(Date.now() + BULK_IDLE_RETENTION_MS + 86_400_000)).toBe(1);
    expect(engineDb.getDb().prepare('SELECT metafield_types FROM bulk_runs WHERE id = ?').get(id)).toEqual({ metafield_types: null });
    expect(ledger.bindMetafieldTypes(id, BINDINGS)).toBe(false);
    expect(engineDb.getDb().prepare('SELECT metafield_types FROM bulk_runs WHERE id = ?').get(id)).toEqual({ metafield_types: null });
  });

  it('halts at the checksum when its binding changes after the approval', async () => {
    const id = listed();
    expect(ledger.bindMetafieldTypes(id, BINDINGS)).toBe(true);
    expect(approve(id)).toMatchObject({ ok: true });
    const changed = canonicalMetafieldBindings([BINDINGS[0]!, { ...BINDINGS[1]!, type: 'single_line_text_field' }])!;
    setColumn(id, changed);
    const out = await runBulkEffect(id, 'bulk_apply', { ledger, trailFor: () => null, shopifyGrantOf: () => ({ consent_version: SHOPIFY_CONSENT_VERSION }), writerFor: () => null });
    expect(out.status).toBe('refused');
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.checksum);
    expect(ledger.resume(id, { checksum: 'x'.repeat(64), maxTargets: 2 })).toMatchObject({ ok: false });
  });

  it('grants each product\'s read over every bound field, and a set as the bound type with the digest it read', () => {
    const id = listed();
    expect(ledger.bindMetafieldTypes(id, BINDINGS)).toBe(true);
    const types = { delivery_date: 'date', material: 'single_line_text_field' };
    const write = (n: number) => ({ form: 'shopify_product_metafields', op: 'set', gid: product(n), after: AFTER, types, digests: { 'metafield:custom.material': DIGEST_A, 'metafield:custom.delivery_date': null } });
    expect(ledger.shopifyApplyOf(id)).toEqual({
      form: 'shopify_product_metafields', reads: [product(1), product(2)], writes: [write(1), write(2)], markupRuleChanged: false,
      metafields: { fields: ['metafield:custom.delivery_date', 'metafield:custom.material'], unguarded: [] },
    });
  });

  it('writes no target whose digest it did not read, and does not list it as one to count as a conflict', () => {
    const id = listed(AFTER, { 'metafield:custom.material': DIGEST_B });
    expect(ledger.bindMetafieldTypes(id, BINDINGS)).toBe(true);
    const apply = ledger.shopifyApplyOf(id)!;
    expect(apply.writes).toEqual([]);
    // Only an undo lists a target without a digest as unguarded; a run of its own halts at it (contract).
    expect(apply.metafields!.unguarded).toEqual([]);
  });

  it('writes no field the binding does not hold', () => {
    const id = listed();
    expect(ledger.bindMetafieldTypes(id, [BINDINGS[0]!])).toBe(true);
    expect(ledger.shopifyApplyOf(id)!.writes).toEqual([]);
  });

  it('keeps the digests out of what the preview shows', () => {
    const id = listed();
    const shown = ledger.getPreview(id);
    expect(shown).toHaveLength(2);
    for (const t of shown) expect(t.before).toEqual({ absent: false, value: { 'metafield:custom.material': 'Cotton', 'metafield:custom.delivery_date': null } });
    expect(JSON.stringify(shown)).not.toContain(DIGEST_A);
  });

  it('hashes the digests it read: the same values with another digest are another checksum', () => {
    const a = listed();
    const b = listed(AFTER, { 'metafield:custom.material': DIGEST_B, 'metafield:custom.delivery_date': null });
    expect(ledger.bindMetafieldTypes(a, BINDINGS)).toBe(true);
    const row = (id: string) => (engineDb.getDb().prepare('SELECT before FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id) as { before: string }[])[0]!.before;
    expect(JSON.parse(engineDb.dec(row(a))).digests['metafield:custom.material']).toBe(DIGEST_A);
    const approved = ledger.computeChecksum(a);
    engineDb.getDb().prepare('UPDATE bulk_targets SET before = ? WHERE run_id = ? AND seq = (SELECT MIN(seq) FROM bulk_targets WHERE run_id = ?)').run(row(b), a, a);
    expect(JSON.parse(engineDb.dec(row(a))).digests['metafield:custom.material']).toBe(DIGEST_B);
    expect(ledger.computeChecksum(a)).not.toBe(approved);
  });
});
