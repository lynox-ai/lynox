import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { BulkLedger, bulkSharedTitleForm } from './bulk-ledger.js';
import { OWNER_PRINCIPAL } from './request-principal.js';

/**
 * A target's handle (a WooCommerce product's slug) is kept beside its title from the same read, and
 * the targets route serves it only beside a title another target of the run shares: what tells the
 * two apart on the run's page (U-685), compared over the whole run, not the page asked for.
 */

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;
const RUN = 'run-handles';
const key = (i: number): string => `gid://shopify/Product/${String(i)}`;
const db = () => engineDb.getDb();

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-handles-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
});

afterEach(() => {
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A previewed run whose targets hold these titles and handles, as the preview's reads stored them. */
function previewed(rows: readonly [title: string | null, handle: string | null][]): void {
  db().prepare(`INSERT INTO bulk_runs (id, rule_hash, target_system, undo, phase) VALUES (?, 'h', 'https://shop.example.myshopify.com', 'restorable', 'previewed')`).run(RUN);
  const insert = db().prepare(`INSERT INTO bulk_targets (run_id, seq, target_key, change, target_title, target_handle) VALUES (?, ?, ?, 'unchanged', ?, ?)`);
  rows.forEach(([title, handle], i) => insert.run(RUN, i, engineDb.enc(key(i)), title === null ? null : engineDb.enc(title), handle === null ? null : engineDb.enc(handle)));
}

const shown = (opts: { offset?: number; limit?: number } = {}) =>
  ledger.getPreview(RUN, opts).map((t) => ({ seq: t.seq, title: t.title, titleShared: t.titleShared, handle: t.handle }));

describe('the targets route tells targets of one title apart', () => {
  it('serves the handle beside a title another target holds, regardless of spaces around it and letter case, and nothing beside a title of its own', () => {
    previewed([['Gift Card', 'gift-card'], ['Bio Tee', 'bio-tee'], [' gift card', 'gift-card-2'], ['Gift Cards', 'gift-cards']]);
    expect(shown()).toEqual([
      { seq: 0, title: 'Gift Card', titleShared: true, handle: 'gift-card' },
      { seq: 1, title: 'Bio Tee', titleShared: undefined, handle: undefined },
      { seq: 2, title: ' gift card', titleShared: true, handle: 'gift-card-2' },
      { seq: 3, title: 'Gift Cards', titleShared: undefined, handle: undefined },
    ]);
  });

  it('compares over the whole run: a target alone on its page is told apart from its namesake on another', () => {
    previewed([['Gift Card', 'gift-card'], ['Bio Tee', 'bio-tee'], ['Gift Card', 'gift-card-2']]);
    expect(shown({ offset: 2, limit: 1 })).toEqual([{ seq: 2, title: 'Gift Card', titleShared: true, handle: 'gift-card-2' }]);
    expect(shown({ offset: 1, limit: 1 })).toEqual([{ seq: 1, title: 'Bio Tee', titleShared: undefined, handle: undefined }]);
  });

  it('marks a shared title without a handle where the read gave none, and never counts a target without a title', () => {
    previewed([['Gift Card', null], ['Gift Card', 'gift-card-2'], [null, 'no-title'], [null, null]]);
    expect(shown()).toEqual([
      { seq: 0, title: 'Gift Card', titleShared: true, handle: undefined },
      { seq: 1, title: 'Gift Card', titleShared: true, handle: 'gift-card-2' },
      { seq: 2, title: undefined, titleShared: undefined, handle: undefined },
      { seq: 3, title: undefined, titleShared: undefined, handle: undefined },
    ]);
  });

  it('marks data-store rows of one name as shared, without a handle, and keeps a refused row\'s value beside it', () => {
    const row = (sku: string, artikel: string) => ({ sku, artikel, preis: 4.5 });
    const id = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'data_store', scope: 'data_store:sortiment', targetCollection: 'sortiment',
      targets: [
        { key: 'B01', before: { absent: false, value: row('B01', 'Apéro-Brot') }, after: { ...row('B01', 'Apéro-Brot'), preis: 4.8 }, title: 'Apéro-Brot' },
        { key: 'B02', invalid: 'bad_value', before: { absent: false, value: row('B02', 'apéro-brot ') }, rejected: { field: 'preis', value: 'plus 0.30' }, title: 'apéro-brot ' },
        { key: 'Z01', before: { absent: false, value: row('Z01', 'Zopf') }, after: { ...row('Z01', 'Zopf'), preis: 6 }, title: 'Zopf' },
      ],
    }).id;
    expect(ledger.getPreview(id).map((t) => ({ key: t.key, title: t.title, titleShared: t.titleShared, handle: t.handle, rejected: t.rejected }))).toEqual([
      { key: 'B01', title: 'Apéro-Brot', titleShared: true, handle: undefined, rejected: undefined },
      { key: 'B02', title: 'apéro-brot ', titleShared: true, handle: undefined, rejected: { field: 'preis', value: 'plus 0.30' } },
      { key: 'Z01', title: 'Zopf', titleShared: undefined, handle: undefined, rejected: undefined },
    ]);
  });

  it('folds a title as the page shows it: spaces around and between words, letter case, composed letters', () => {
    expect(bulkSharedTitleForm('  Gift CARD ')).toBe('gift card');
    expect(bulkSharedTitleForm('Gift  \tCard')).toBe(bulkSharedTitleForm('Gift Card'));
    expect(bulkSharedTitleForm('Gru\u0308ntee')).toBe(bulkSharedTitleForm('Gr\u00FCntee'));
    expect(bulkSharedTitleForm('Gift Cards')).not.toBe(bulkSharedTitleForm('Gift Card'));
  });
});

describe('recordRead keeps the handle beside the title of the same read', () => {
  /** A planned run with one target to read, as a plan leaves it. */
  function planned(): void {
    db().prepare(`INSERT INTO bulk_runs (id, rule_hash, target_system, undo, phase) VALUES (?, 'h', 'https://shop.example.myshopify.com', 'restorable', 'planned')`).run(RUN);
    db().prepare(`INSERT INTO bulk_targets (run_id, seq, target_key, change, after_planned) VALUES (?, 0, ?, 'update', ?)`)
      .run(RUN, engineDb.enc(key(0)), engineDb.enc(JSON.stringify({ descriptionHtml: '<p>neu</p>' })));
  }
  const stored = (): { title: string | null; handle: string | null } => {
    const r = db().prepare('SELECT target_title AS t, target_handle AS h FROM bulk_targets WHERE run_id = ? AND seq = 0').get(RUN) as { t: string | null; h: string | null };
    return { title: r.t === null ? null : engineDb.dec(r.t), handle: r.h === null ? null : engineDb.dec(r.h) };
  };

  it('stores it encrypted with an image read', () => {
    planned();
    expect(ledger.recordRead(RUN, 0, { before: { descriptionHtml: '<p>alt</p>' } }, null, undefined, 'Gift Card', undefined, undefined, 'gift-card-2')).toBe(true);
    expect(stored()).toEqual({ title: 'Gift Card', handle: 'gift-card-2' });
    const raw = db().prepare('SELECT target_handle AS h FROM bulk_targets WHERE run_id = ?').get(RUN) as { h: string };
    expect(raw.h).not.toContain('gift-card');
  });

  it('stores it with a target left out for what its read held', () => {
    planned();
    expect(ledger.recordRead(RUN, 0, { invalid: 'not_in_filter' }, null, undefined, 'Gift Card', undefined, undefined, 'gift-card-2')).toBe(true);
    expect(stored()).toEqual({ title: 'Gift Card', handle: 'gift-card-2' });
  });

  it('stores none where the read gave none', () => {
    planned();
    expect(ledger.recordRead(RUN, 0, { before: { descriptionHtml: '<p>alt</p>' } }, null, undefined, 'Gift Card')).toBe(true);
    expect(stored()).toEqual({ title: 'Gift Card', handle: null });
  });
});
