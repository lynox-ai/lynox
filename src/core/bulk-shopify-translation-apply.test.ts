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
import { BULK_NOTICES } from './bulk-notices.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { listReadContract, SHOPIFY_TRANSLATION_LIST_FORM, type BulkListSource } from './bulk-list.js';
import { SHOPIFY_CONSENT_VERSION, SHOPIFY_TRANSLATION_CONSENT_VERSIONS } from './oauth-presets.js';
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
      priceRuleChanged: false,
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

  /** Every target of the run translates `source` as `title`, as a preview before the price rule left them. */
  function translateAll(id: string, title: string, source: string): void {
    engineDb.getDb().prepare('UPDATE bulk_targets SET after_planned = ?, before = ? WHERE run_id = ?').run(
      engineDb.enc(JSON.stringify({ tr_title: title })),
      engineDb.enc(JSON.stringify({ absent: false, value: { tr_title: null }, digests: { tr_title: 'a'.repeat(64) }, sources: { tr_title: source } })),
      id,
    );
  }

  it('names the price rule for a text it refuses in a run previewed before that rule', () => {
    const id = approved();
    // CONTROL: a number that names no price is granted, and the price rule is not named.
    translateAll(id, 'Titre 500', 'Titel 500');
    expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [expect.anything(), expect.anything()], markupRuleChanged: false, priceRuleChanged: false });
    translateAll(id, 'Titre 20 CHF', 'Titel 20 CHF');
    expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [], markupRuleChanged: false, priceRuleChanged: true });
  });

  it('names the price rule for a description it refuses, as for a title', () => {
    const id = approvedBody('<p>Hallo Welt</p>', '<p>Bonjour le monde</p>');
    const setBody = (german: string, french: string): void => {
      engineDb.getDb().prepare('UPDATE bulk_targets SET after_planned = ?, before = ? WHERE run_id = ?').run(
        engineDb.enc(JSON.stringify({ tr_body_html: french })),
        engineDb.enc(JSON.stringify({ absent: false, value: { tr_body_html: null }, digests: { tr_body_html: 'a'.repeat(64) }, sources: { tr_body_html: german } })),
        id,
      );
    };
    // CONTROL: a number that names no price is granted.
    setBody('<p>Hallo Welt 500</p>', '<p>Bonjour le monde 500</p>');
    expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [expect.anything(), expect.anything()], priceRuleChanged: false });
    setBody('<p>Hallo Welt 20 CHF</p>', '<p>Bonjour le monde 20 CHF</p>');
    expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [], markupRuleChanged: false, priceRuleChanged: true });
  });

  it('names no price rule for a text another check refuses, nor for a target already written', () => {
    const id = approved();
    // A new number is refused before the price is read, so the run halts outside its contract.
    translateAll(id, 'Titre 30 CHF', 'Titel 20 CHF');
    expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [], priceRuleChanged: false });
    // A target already written is not sent again, so its price holds nothing back.
    translateAll(id, 'Titre 20 CHF', 'Titel 20 CHF');
    engineDb.getDb().prepare('UPDATE bulk_targets SET applied_at = ? WHERE run_id = ?').run(Date.now(), id);
    expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [], priceRuleChanged: false });
  });

  // The cause in DE and EN, whether anything was written, the way, and the push's short form.
  it('tells the price rule\'s halt in DE and EN, in full and as pushed', () => {
    const cause = {
      de: 'lynox lässt Texte, die einen Preis nennen, inzwischen aus Übersetzungen heraus. Bei der Vorschau dieses Laufs galt das noch nicht, und in einem Text des Laufs hat lynox einen Preis erkannt.',
      en: 'lynox now leaves texts that name a price out of translations. At this run\'s preview that did not apply yet, and lynox found a price in a text of the run.',
    };
    expect(BULK_NOTICES.de.priceRuleChanged(true)).toBe(`lynox hat nichts geschrieben. ${cause.de} Bitte lynox im Chat, den Lauf neu zu planen.`);
    expect(BULK_NOTICES.de.priceRuleChanged(false)).toBe(`lynox schreibt in diesem Lauf nichts mehr. Was schon geschrieben ist, bleibt. ${cause.de} Bitte lynox im Chat, den Lauf neu zu planen.`);
    expect(BULK_NOTICES.en.priceRuleChanged(true)).toBe(`lynox wrote nothing. ${cause.en} Ask lynox in the chat to plan the run again.`);
    expect(BULK_NOTICES.en.priceRuleChanged(false)).toBe(`lynox writes nothing more in this run. What it already wrote stays. ${cause.en} Ask lynox in the chat to plan the run again.`);
    expect(BULK_NOTICES.de.halted('apply', BULK_HALT_REASONS.priceRuleChanged)).toContain('lynox lässt Texte mit Preis jetzt aus Übersetzungen heraus und hat in diesem Lauf einen erkannt. Bitte lynox im Chat, den Lauf neu zu planen.');
    expect(BULK_NOTICES.en.halted('apply', BULK_HALT_REASONS.priceRuleChanged)).toContain('lynox now leaves texts with a price out of translations and found one in this run. Ask lynox in the chat to plan the run again.');
  });

  it('halts a run previewed before the price rule with that rule as its cause, before a writer is built', async () => {
    // Approved as a preview before the rule left it: the title names a price, and the approval holds it.
    const id = approved();
    translateAll(id, 'Titre 20 CHF', 'Titel 20 CHF');
    engineDb.getDb().prepare('UPDATE bulk_runs SET approval_checksum = ? WHERE id = ?').run(ledger.computeChecksum(id), id);
    const writerFor = vi.fn(() => null);
    // A connection that may write translations: nothing else holds the run back.
    const out = await runBulkEffect(id, 'bulk_apply', {
      ledger, trailFor: () => null, writerFor,
      shopifyGrantOf: () => ({ asked_scope: ALL, granted_scope: ALL, consent_version: SHOPIFY_TRANSLATION_CONSENT_VERSIONS[0] }),
    });
    expect(out.status).toBe('refused');
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.priceRuleChanged);
    expect(out.summary).toContain(BULK_NOTICES.en.priceRuleChanged(true));
    expect(out.pushSummary).toContain(BULK_NOTICES.en.halted('apply', BULK_HALT_REASONS.priceRuleChanged));
    expect(writerFor).not.toHaveBeenCalled();
    expect(ledger.sentCount(id)).toBe(0);
  });

  it('says what stays when the price rule halts a run that already wrote a target', async () => {
    const id = approved();
    translateAll(id, 'Titre 20 CHF', 'Titel 20 CHF');
    engineDb.getDb().prepare('UPDATE bulk_runs SET approval_checksum = ? WHERE id = ?').run(ledger.computeChecksum(id), id);
    // The first target was written in an earlier pass; the second, still to send, names a price.
    const first = (engineDb.getDb().prepare('SELECT MIN(seq) AS seq FROM bulk_targets WHERE run_id = ?').get(id) as { seq: number }).seq;
    engineDb.getDb().prepare('UPDATE bulk_targets SET applied_at = ? WHERE run_id = ? AND seq = ?').run(Date.now(), id, first);
    engineDb.getDb().prepare('UPDATE bulk_runs SET targets_applied = 1 WHERE id = ?').run(id);
    const out = await runBulkEffect(id, 'bulk_apply', {
      ledger, trailFor: () => null, writerFor: vi.fn(() => null),
      shopifyGrantOf: () => ({ asked_scope: ALL, granted_scope: ALL, consent_version: SHOPIFY_TRANSLATION_CONSENT_VERSIONS[0] }),
    });
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.priceRuleChanged);
    expect(out.summary).toContain(BULK_NOTICES.en.priceRuleChanged(false));
    expect(out.summary).not.toContain(BULK_NOTICES.en.priceRuleChanged(true));
  });

  it('does not say nothing was written when a send went out whose answer is unclear, though nothing counts as applied', async () => {
    const id = approved();
    translateAll(id, 'Titre 20 CHF', 'Titel 20 CHF');
    engineDb.getDb().prepare('UPDATE bulk_runs SET approval_checksum = ? WHERE id = ?').run(ledger.computeChecksum(id), id);
    // A write went out for the first target and its answer was lost: sent, not applied.
    const first = (engineDb.getDb().prepare('SELECT MIN(seq) AS seq FROM bulk_targets WHERE run_id = ?').get(id) as { seq: number }).seq;
    engineDb.getDb().prepare('UPDATE bulk_targets SET write_sent = 1 WHERE run_id = ? AND seq = ?').run(id, first);
    const out = await runBulkEffect(id, 'bulk_apply', {
      ledger, trailFor: () => null, writerFor: vi.fn(() => null),
      shopifyGrantOf: () => ({ asked_scope: ALL, granted_scope: ALL, consent_version: SHOPIFY_TRANSLATION_CONSENT_VERSIONS[0] }),
    });
    expect(ledger.getStatus(id)).toMatchObject({ haltReason: BULK_HALT_REASONS.priceRuleChanged, applied: 0 });
    expect(out.summary).toContain(BULK_NOTICES.en.priceRuleChanged(false));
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
