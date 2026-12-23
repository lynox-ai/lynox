import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { OWNER_PRINCIPAL } from './request-principal.js';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn() },
}));

import dns from 'node:dns/promises';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { BulkLedger, BULK_HALT_REASONS, resourceKindOf, type BulkRunForApply } from './bulk-ledger.js';
import {
  BulkHostBudget, externalClient, externalWriter, mintBulkContract, planExternal, refuseExternalAfter, shownOnlyFieldOf, storedReadAddressOf,
  type BulkWriteMethod, type ExternalClient, type ExternalPlanned,
} from './bulk-external.js';
import { runBulkPreview } from './bulk-preview.js';
import { bulkWriterFor, runBulkEffect } from './bulk-apply.js';
import { judgeTemplate, normalizeJudgeRule } from './bulk-judge-rule.js';
import { setPinnedTransportForTests, type PinnedTransportInput } from './network-guard.js';
import { createToolContext } from './tool-context.js';
import { detectSecretInContent } from '../tools/builtin/http.js';
import { approvedRunContract } from '../../tests/helpers/contract-brands.js';

/**
 * A WooCommerce product's text is read as the shop stores it, never as a page shows it: in the
 * default `view` context WooCommerce answers a description through `wpautop` and `do_shortcode`,
 * and an undo built on that answer would write a shortcode's output and paragraphs the field never
 * held back into it. The shop below answers in the forms measured on a WooCommerce server
 * (WordPress 7.2, 2026-12-14); the gallery's figure is shortened. A field WooCommerce answers only
 * as shown, in every context, is never written.
 */

const HOST = 'shop.example.com';
const PRODUCT = '/wp-json/wc/v3/products/7';
const REVIEW = '/wp-json/wc/v3/products/reviews/5';
const VARIATION = '/wp-json/wc/v3/products/7/variations/9';
const at = (path: string): string => `https://${HOST}${path}`;

/** A masked shortcode, `[` doubled on both sides: shown as text, never run. Built from parts so no
 *  reader of this file takes it for a link between notes. */
const MASKED = ['[', '[maskiert]', ']'].join('');
/** As stored, and as the `edit` context answers it. */
const STORED_DESCRIPTION = `Erste Zeile\n\nZweite Zeile [gallery] und ${MASKED} und [embed]https://example.com/x[/embed]`;
const STORED_SHORT = 'Kurz [caption]c[/caption]';
const STORED_REVIEW = 'Gut\n\nSehr gut';
/** What WooCommerce made of them in `view`: paragraphs added, shortcodes run. */
const SHOWN_DESCRIPTION = `<p>Erste Zeile</p>\n<p>Zweite Zeile </p>\n<div id='gallery-1' class='gallery galleryid-0 gallery-columns-3 gallery-size-thumbnail'>\n<figure class='gallery-item'></figure></div>\n<p> und ${MASKED} und </p>\n`;
const SHOWN_SHORT = '<p>Kurz c</p>\n';
const SHOWN_REVIEW = '<p>Gut</p>\n<p>Sehr gut</p>\n';

interface Shop {
  stored: Map<string, Record<string, unknown>>;
  requests: { method: string; url: string }[];
}

/** Paragraphs and shortcodes, as `view` shows a stored text: the measured pairs, anything else wrapped. */
function shown(field: string, v: unknown): unknown {
  if (v === STORED_DESCRIPTION) return SHOWN_DESCRIPTION;
  if (v === STORED_SHORT) return SHOWN_SHORT;
  if (v === STORED_REVIEW) return SHOWN_REVIEW;
  return (field === 'description' || field === 'short_description' || field === 'review') && typeof v === 'string' ? `<p>${v}</p>\n` : v;
}

function shop(): Shop {
  return {
    stored: new Map([
      [PRODUCT, { id: 7, name: 'Teeschale', description: STORED_DESCRIPTION, short_description: STORED_SHORT, regular_price: '12.00' }],
      [REVIEW, { id: 5, review: STORED_REVIEW, rating: 5 }],
      [VARIATION, { id: 9, description: STORED_SHORT, regular_price: '9.00' }],
    ]),
    requests: [],
  };
}

function serve(s: Shop): () => void {
  vi.mocked(dns.lookup).mockResolvedValue([{ address: '93.184.216.34', family: 4 }] as unknown as Awaited<ReturnType<typeof dns.lookup>>);
  return setPinnedTransportForTests(async (input: PinnedTransportInput) => {
    const u = new URL(input.url);
    s.requests.push({ method: input.method, url: input.url });
    const item = s.stored.get(u.pathname);
    if (!item) return new Response(null, { status: 404 });
    if (input.method === 'GET') {
      const edit = u.searchParams.get('context') === 'edit';
      const answer = edit ? { ...item, generated_slug: 'teeschale' } : Object.fromEntries(Object.entries(item).map(([k, v]) => [k, shown(k, v)]));
      return new Response(JSON.stringify(answer), { status: 200 });
    }
    const body = JSON.parse(input.body!.toString('utf8')) as Record<string, unknown>;
    for (const [k, v] of Object.entries(body)) item[k] = v;
    return new Response(JSON.stringify(item), { status: 200 });
  });
}

function client(): ExternalClient {
  return externalClient({
    contract: approvedRunContract(mintBulkContract(HOST, [at(PRODUCT), at(REVIEW), at(VARIATION)])),
    hostPolicy: createToolContext({}),
    ackHosts: undefined,
    attach: async (_u, headers) => { headers['authorization'] = 'Bearer not-a-real-token-only-a-fixture'; return { id: 'fixture', grantId: 'grant-1' }; },
    rateLimit: () => null,
    rateLimitFreesInMs: () => null,
    scan: detectSecretInContent,
    connectedAccount: () => false,
    recordRead: null,
  });
}

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-woo-stored-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
});

afterEach(() => {
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const noSleep = async (): Promise<void> => {};

/** A probe the owner confirmed for the host, verb and kind of `path`: the fixture for a write. */
function seedProbe(method: BulkWriteMethod, path: string): void {
  const runId = `fixture-probe-${method}-${path}`;
  const db = engineDb.getDb();
  db.prepare(`INSERT OR IGNORE INTO bulk_runs (id, rule_hash, target_system, undo, phase, targets_total, targets_applied)
    VALUES (?, 'fixture', ?, 'restorable', 'done', 1, 1)`).run(runId, `http:${HOST}`);
  const probePath = `${resourceKindOf(path)}900`;
  db.prepare(`INSERT OR IGNORE INTO bulk_targets (run_id, seq, target_key, change, applied_at, result)
    VALUES (?, 0, ?, 'update', '2026-09-30T00:00:00.000Z', ?)`).run(runId, engineDb.enc(at(probePath)), engineDb.enc('written'));
  db.prepare('INSERT OR REPLACE INTO bulk_host_probes (host, method, kind, run_id, confirmed_at) VALUES (?, ?, ?, ?, ?)')
    .run(HOST, method, resourceKindOf(path), runId, '2026-09-30T00:00:00.000Z');
}

async function approvedRun(rows: { target: string; after: unknown }[], c: ExternalClient, method: BulkWriteMethod = 'PATCH', planned?: ExternalPlanned[]): Promise<string> {
  const targets = planned ?? planExternal(rows, HOST, detectSecretInContent);
  const out = ledger.recordExternalPlan({
    createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, targets, contract: mintBulkContract(HOST, targets.filter((t) => !('invalid' in t)).map((t) => t.key), method),
  });
  if (!out.ok) throw new Error(out.reason);
  if (!ledger.resumePreview(out.status.id).ok) throw new Error('not started');
  const preview = await runBulkPreview(out.status.id, { ledger, clientFor: () => c, budget: new BulkHostBudget(10_000, 0), sleep: noSleep });
  if (preview.status !== 'done') throw new Error(`preview ${preview.status}`);
  seedProbe(method, new URL(rows[0]!.target).pathname);
  // A variation's write form is unmeasured: the owner confirms it, as the run page asks.
  const approved = ledger.approve(out.status.id, { checksum: ledger.computeChecksum(out.status.id)!, ...(planned !== undefined ? { unmeasuredConfirmed: true } : {}) });
  if (!approved.ok) throw new Error(approved.reason);
  return out.status.id;
}

const writerFor = (c: ExternalClient, method: BulkWriteMethod) => (run: BulkRunForApply) => bulkWriterFor(run, null, () => externalWriter(c, { method, sleep: noSleep }));

describe('the address a read is sent to', () => {
  it('reads a WooCommerce product and review in edit context, in every spelling of its route', () => {
    for (const path of [
      '/wp-json/wc/v3/products/7', '/wp-json/wc/v2/products/7', '/wp-json/wc/v3/products/7/', '/shop/wp-json/wc/v3/products/7',
      '/WP-JSON/WC/V3/Products/7', '/wp-json/wc/v3/products/%37', '/wp-json/wc/v3/products/reviews/5', '/api/wc/v3/products/7',
    ]) {
      expect(storedReadAddressOf(at(path))).toBe(`${at(path)}?context=edit`);
    }
  });

  it('reads every other address at its key, and never adds to a query', () => {
    for (const path of ['/products/7', '/wp-json/wp/v2/posts/7', '/wp-json/wc/v1/products/7', '/wp-json/wc/v3/products/7/variations/9', '/wp-json/wc/v3/orders/7']) {
      expect(storedReadAddressOf(at(path))).toBe(at(path));
    }
    expect(storedReadAddressOf(`${at(PRODUCT)}?_fields=id`)).toBe(`${at(PRODUCT)}?_fields=id`);
  });
});

describe('a WooCommerce product', () => {
  it('reads, changes and undoes a description with shortcodes, masked brackets and paragraphs: the field holds its stored bytes again', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      const runId = await approvedRun([{ target: at(PRODUCT), after: { description: 'Neu', short_description: 'Kurz neu' } }], c);
      // The before-image is the stored text, not the page's.
      const before = engineDb.dec((engineDb.getDb().prepare('SELECT before FROM bulk_targets WHERE run_id = ?').get(runId) as { before: string }).before);
      expect(before).toContain(JSON.stringify(STORED_DESCRIPTION));
      expect(before).toContain(JSON.stringify(STORED_SHORT));
      expect(before).not.toContain('<p>');

      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c, 'PATCH') });
      expect(ledger.getStatus(runId)).toMatchObject({ phase: 'done', haltReason: null, applied: 1 });
      expect(s.stored.get(PRODUCT)!['description']).toBe('Neu');

      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! }).ok).toBe(true);
      expect((await runBulkEffect(undo.status.id, 'bulk_undo', { ledger, trailFor: () => null, writerFor: writerFor(c, 'PATCH') })).status).toBe('done');
      expect(ledger.getStatus(undo.status.id)).toMatchObject({ applied: 1, conflicts: 0 });

      expect(s.stored.get(PRODUCT)!['description']).toBe(STORED_DESCRIPTION);
      expect(s.stored.get(PRODUCT)!['short_description']).toBe(STORED_SHORT);
      // Every read of the product went to the edit context; no write carried a query.
      const reads = s.requests.filter((r) => r.method === 'GET');
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.every((r) => r.url === `${at(PRODUCT)}?context=edit`)).toBe(true);
      expect(s.requests.filter((r) => r.method !== 'GET').every((r) => r.url === at(PRODUCT))).toBe(true);
    } finally {
      restore();
    }
  });
});

describe('a WooCommerce product review', () => {
  it('is read as stored, without the paragraphs view adds', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const got = await client().get(at(REVIEW));
      expect(got.kind).toBe('ok');
      expect((got as { value: Record<string, unknown> }).value['review']).toBe(STORED_REVIEW);
      expect(s.requests).toEqual([{ method: 'GET', url: `${at(REVIEW)}?context=edit` }]);
    } finally {
      restore();
    }
  });
});

describe('a field WooCommerce answers only as shown', () => {
  const invalidOf = (path: string, after: Record<string, unknown>): string | null => {
    const [t] = planExternal([{ target: at(path), after }], HOST, detectSecretInContent);
    return t !== undefined && 'invalid' in t ? t.invalid : null;
  };

  it('refuses a wc/v1 product\'s description, short description and purchase note, and passes its other fields', () => {
    for (const field of ['description', 'short_description', 'purchase_note']) {
      expect(invalidOf('/wp-json/wc/v1/products/7', { [field]: 'Neu' })).toBe('shown_form_only');
      expect(invalidOf('/api/wc/v1/products/7', { [field]: 'Neu' })).toBe('shown_form_only');
    }
    expect(invalidOf('/wp-json/wc/v1/products/7', { name: 'Neu', regular_price: '9.00' })).toBeNull();
  });

  it('refuses a variation\'s description under wc/v2 and wc/v3, in every spelling of the route, and passes its price', () => {
    for (const path of ['/wp-json/wc/v2/products/7/variations/9', '/wp-json/wc/v3/products/7/variations/9', '/shop/WP-JSON/wc/v3/products/7/variations/9/', '/wp-json/wc/v3/products/7/variations/%39', '/api/wc/v3/products/7/variations/9']) {
      expect(invalidOf(path, { description: 'Neu', regular_price: '9.00' })).toBe('shown_form_only');
    }
    expect(invalidOf('/wp-json/wc/v3/products/7/variations/9', { regular_price: '9.00' })).toBeNull();
  });

  it('CONTROL: passes the same fields on a wc/v3 product, which edit context reads as stored', () => {
    expect(invalidOf(PRODUCT, { description: 'Neu', short_description: 'Neu', purchase_note: 'Neu' })).toBeNull();
    expect(shownOnlyFieldOf(at(PRODUCT), { description: 'Neu' })).toBeNull();
  });

  it('refuses a judged run on a variation\'s description when it is planned, and the check each verdict passes refuses the field', () => {
    const rule = normalizeJudgeRule({ rule: 'Rewrite the description.', schema: { description: { type: 'string', maxLength: 500 } } });
    expect(invalidOf('/wp-json/wc/v3/products/7/variations/9', judgeTemplate(rule))).toBe('shown_form_only');
    // The judge checks each verdict with the same function before it is recorded.
    expect(refuseExternalAfter(at('/wp-json/wc/v3/products/7/variations/9'), { description: 'Neu' }, detectSecretInContent)).toBe('shown_form_only');
  });

  it('never sends a write that sets the field, whatever planned it: a run from before the refusal, or its undo', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      expect((await c.write(at(VARIATION), 'PATCH', { description: 'Neu' })).kind).toBe('shown_form_only');
      expect((await c.write(at(VARIATION), 'PATCH', { regular_price: '8.00', description: '<p>Kurz c</p>' })).kind).toBe('shown_form_only');
      expect(s.requests).toEqual([]);
      expect(s.stored.get(VARIATION)!['description']).toBe(STORED_SHORT);
      // CONTROL: the same address takes a write that leaves the field alone.
      expect((await c.write(at(VARIATION), 'PATCH', { regular_price: '8.00' })).kind).toBe('ok');
      expect(s.stored.get(VARIATION)!['regular_price']).toBe('8.00');
    } finally {
      restore();
    }
  });

  it('halts a run planned before the refusal on a reason of its own, not as outside the contract, and writes nothing to the target', async () => {
    const s = shop();
    const restore = serve(s);
    try {
      const c = client();
      // As planned before the refusal: the target and its after-image, unchecked by today's plan.
      const planned: ExternalPlanned[] = [{ key: at(VARIATION), after: { regular_price: '8.00', description: 'Neu' } }];
      const runId = await approvedRun([{ target: at(VARIATION), after: null }], c, 'PATCH', planned);
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: writerFor(c, 'PATCH') });
      expect(ledger.getStatus(runId)).toMatchObject({ haltReason: BULK_HALT_REASONS.shownFormOnly, applied: 0 });
      expect(ledger.getStatus(runId)!.haltReason).not.toBe(BULK_HALT_REASONS.contract);
      // The reason the agent reads names the way for a write run and for an undo, which has no field to leave out.
      expect(BULK_HALT_REASONS.shownFormOnly).toContain('For a write run, plan it again without that field.');
      expect(BULK_HALT_REASONS.shownFormOnly).toContain('An undo stops at this target and undoes nothing more: the owner resets the values not yet undone in WordPress under Products');
      expect(s.requests.filter((r) => r.method !== 'GET')).toEqual([]);
      expect(s.stored.get(VARIATION)).toMatchObject({ description: STORED_SHORT, regular_price: '9.00' });
    } finally {
      restore();
    }
  });
});
