/**
 * A Shopify translation run in the ledger whose connection may not write translations: whatever
 * its app granted, under a confirmed customer text that does not name translations its apply
 * halts before a writer is built, so nothing is sent.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runBulkEffect } from './bulk-apply.js';
import { EngineDb } from './engine-db.js';
import { BULK_HALT_REASONS, BulkLedger } from './bulk-ledger.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { listReadContract, SHOPIFY_TRANSLATION_LIST_FORM, type BulkListSource } from './bulk-list.js';
import { SHOPIFY_CONSENT_VERSION } from './oauth-presets.js';
import { shopifyTranslationTargetKey } from './shopify-graphql.js';

const HOST = 'my-store.myshopify.com';
const ALL = ['read_products', 'write_products', 'write_translations', 'read_translations', 'read_locales'];
const SOURCE: BulkListSource = { form: SHOPIFY_TRANSLATION_LIST_FORM, path: '', filters: {}, idField: 'id', method: null, after: { tr_title: 'Titre' }, locale: 'fr' };

describe('a translation run in the ledger', () => {
  let dir: string;
  let engineDb: EngineDb;
  let ledger: BulkLedger;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-shopify-translation-')));
    engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
    ledger = new BulkLedger(engineDb);
    vi.stubEnv('LYNOX_FEATURE_SHOPIFY_BULK_READ', '1');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    engineDb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A run listed, read and approved as a preview would leave it: two products' titles in French. */
  function approved(): string {
    const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source: SOURCE, readContract: listReadContract(HOST, SOURCE) });
    if (!out.ok) throw new Error(out.reason);
    const id = out.status.id;
    const started = ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! });
    if (!started.ok) throw new Error(started.reason);
    const items = [1, 2].map((n) => ({ key: shopifyTranslationTargetKey(`gid://shopify/Product/${String(n)}`, 'fr', 'title')!, id: String(n) }));
    expect(ledger.recordListPage(id, { page: 1, items, bytes: 10 })).toMatchObject({ ok: true });
    expect(ledger.finishList(id, () => listReadContract(HOST, SOURCE))).toBe('listed');
    expect(ledger.resumePreview(id).ok).toBe(true);
    for (const seq of ledger.listUnread(id)) expect(ledger.recordRead(id, seq, { before: { tr_title: null }, digests: { tr_title: 'a'.repeat(64) }, sources: { tr_title: 'Titel' } })).toBe(true);
    expect(ledger.finishPreview(id)).toBe(true);
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    return id;
  }

  /** As {@link approved}, for two products' descriptions: the German one the read stored as source. */
  function approvedBody(source: string, translated: string): string {
    const body: BulkListSource = { ...SOURCE, after: { tr_body_html: translated } };
    const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source: body, readContract: listReadContract(HOST, body) });
    if (!out.ok) throw new Error(out.reason);
    const id = out.status.id;
    const started = ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! });
    if (!started.ok) throw new Error(started.reason);
    const items = [1, 2].map((n) => ({ key: shopifyTranslationTargetKey(`gid://shopify/Product/${String(n)}`, 'fr', 'body_html')!, id: String(n) }));
    expect(ledger.recordListPage(id, { page: 1, items, bytes: 10 })).toMatchObject({ ok: true });
    expect(ledger.finishList(id, () => listReadContract(HOST, body))).toBe('listed');
    expect(ledger.resumePreview(id).ok).toBe(true);
    for (const seq of ledger.listUnread(id)) expect(ledger.recordRead(id, seq, { before: { tr_body_html: null }, digests: { tr_body_html: 'a'.repeat(64) }, sources: { tr_body_html: source } })).toBe(true);
    expect(ledger.finishPreview(id)).toBe(true);
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    return id;
  }

  it('grants no write for a description whose source holds more attribute text than the reading bounds, and counts it as the markup check refusing it', () => {
    // One `title` of 200,000 characters the parser copies into each of 2,400 paragraphs: under a
    // megabyte as written, far more attribute text once parsed.
    const copied = `<p><b title="${'t'.repeat(200_000)}">Hallo${'<p>Welt'.repeat(2400)}</b></p>`;
    expect(Buffer.byteLength(copied)).toBeLessThan(1024 * 1024);
    const id = approvedBody('<p>Hallo Welt</p>', '<p>Bonjour le monde</p>');
    // CONTROL: within the bounds, each description is granted.
    expect(ledger.shopifyApplyOf(id)?.writes).toHaveLength(2);
    engineDb.getDb().prepare('UPDATE bulk_targets SET before = ? WHERE run_id = ?')
      .run(engineDb.enc(JSON.stringify({ absent: false, value: { tr_body_html: null }, digests: { tr_body_html: 'a'.repeat(64) }, sources: { tr_body_html: copied } })), id);
    const start = performance.now();
    expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [], markupRuleChanged: false });
    expect(performance.now() - start).toBeLessThan(3000);
    // A run previewed under an older markup rule halts with that cause.
    engineDb.getDb().prepare('UPDATE bulk_runs SET markup_rule_version = NULL WHERE id = ?').run(id);
    expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [], markupRuleChanged: true });
  }, 30_000);

  it('is a run that writes translations', () => {
    const id = approved();
    expect(ledger.writesTranslations(id)).toBe(true);
  });

  it('grants each target\'s read and its text registered against the digest its preview read', () => {
    const id = approved();
    const gid = (n: number): string => `gid://shopify/Product/${String(n)}`;
    expect(ledger.shopifyApplyOf(id)).toEqual({
      form: 'shopify_product_translation',
      reads: [`${gid(1)}#fr/title`, `${gid(2)}#fr/title`],
      writes: [1, 2].map((n) => ({ form: 'shopify_product_translation', op: 'register', gid: gid(n), after: { tr_title: 'Titre' }, locale: 'fr', digests: { tr_title: 'a'.repeat(64) } })),
      markupRuleChanged: false,
    });
  });

  it('grants no write for a text whose stored digest is gone or not a digest', () => {
    const id = approved();
    const set = (seq: number, digests: unknown): void => {
      engineDb.getDb().prepare('UPDATE bulk_targets SET before = ? WHERE run_id = ? AND seq = ?')
        .run(engineDb.enc(JSON.stringify({ absent: false, value: { tr_title: null }, digests })), id, seq);
    };
    const seqs = (engineDb.getDb().prepare('SELECT seq FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id) as { seq: number }[]).map((r) => r.seq);
    set(seqs[0]!, {});
    set(seqs[1]!, { tr_title: 'A'.repeat(64) });
    expect(ledger.shopifyApplyOf(id)).toMatchObject({ reads: [expect.any(String), expect.any(String)], writes: [] });
  });

  it('grants no write for a text its stored source does not vouch for, or without one', () => {
    const id = approved();
    const set = (seq: number, sources: unknown): void => {
      const image = { absent: false, value: { tr_title: null }, digests: { tr_title: 'a'.repeat(64) }, ...(sources === undefined ? {} : { sources }) };
      engineDb.getDb().prepare('UPDATE bulk_targets SET before = ? WHERE run_id = ? AND seq = ?').run(engineDb.enc(JSON.stringify(image)), id, seq);
    };
    const seqs = (engineDb.getDb().prepare('SELECT seq FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id) as { seq: number }[]).map((r) => r.seq);
    const gid = (n: number): string => `gid://shopify/Product/${String(n)}`;
    // Both translate to `Titre 500`: the first German text states the number, the second does not.
    engineDb.getDb().prepare('UPDATE bulk_targets SET after_planned = ? WHERE run_id = ?').run(engineDb.enc(JSON.stringify({ tr_title: 'Titre 500' })), id);
    set(seqs[0]!, { tr_title: 'Titel 500' });
    set(seqs[1]!, { tr_title: 'Titel' });
    const granted = ledger.shopifyApplyOf(id);
    expect(granted?.writes.map((w) => w.gid)).toEqual([gid(1)]);
    // Without a stored source, or with none the store answered, nothing is granted.
    set(seqs[0]!, undefined);
    set(seqs[1]!, { tr_title: null });
    expect(ledger.shopifyApplyOf(id)).toMatchObject({ reads: [expect.any(String), expect.any(String)], writes: [] });
  });

  it('grants no removal to a run that is not an undo: a translation is only removed by taking a write back', () => {
    const id = approved();
    engineDb.getDb().prepare('UPDATE bulk_targets SET after_planned = ? WHERE run_id = ?').run(engineDb.enc(JSON.stringify({ tr_title: null })), id);
    engineDb.getDb().prepare('UPDATE bulk_targets SET before = ? WHERE run_id = ?')
      .run(engineDb.enc(JSON.stringify({ absent: false, value: { tr_title: 'Ancien' }, digests: { tr_title: 'a'.repeat(64) } })), id);
    expect(ledger.shopifyApplyOf(id)).toMatchObject({ reads: [expect.any(String), expect.any(String)], writes: [] });
  });

  it('halts before a writer is built, with every scope granted and the product text confirmed', async () => {
    const id = approved();
    const writerFor = vi.fn(() => null);
    const out = await runBulkEffect(id, 'bulk_apply', {
      ledger, trailFor: () => null, writerFor,
      shopifyGrantOf: () => ({ asked_scope: ALL, granted_scope: ALL, consent_version: SHOPIFY_CONSENT_VERSION }),
    });
    expect(out.status).toBe('refused');
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.contract);
    expect(writerFor).not.toHaveBeenCalled();
    expect(ledger.sentCount(id)).toBe(0);
  });

  it('halts without a connection too', async () => {
    const id = approved();
    const writerFor = vi.fn(() => null);
    const out = await runBulkEffect(id, 'bulk_apply', { ledger, trailFor: () => null, writerFor, shopifyGrantOf: () => undefined });
    expect(out.status).toBe('refused');
    expect(writerFor).not.toHaveBeenCalled();
  });
});
