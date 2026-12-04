import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import {
  BulkLedger, BULK_HALT_REASONS, BULK_IDLE_RETENTION_MS, BULK_PURGED_TARGET_KEY, type BeforeImage,
} from './bulk-ledger.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { mintBulkContract } from './bulk-external.js';
import { parseListSource } from './bulk-list.js';
import { markupAddedByHost } from './bulk-html.js';
import { runBulkEffect, type TargetWriter } from './bulk-apply.js';
import { judgeTemplate, normalizeJudgeRule } from './bulk-judge-rule.js';
import type { CapabilityContract } from '../types/capability-contract.js';

// Emptying a bulk run family 90 days after its last activity: what is cleared, what stays, which
// families are left alone, and what an emptied run refuses.

const DAY = 86_400_000;
const LATER = (): number => Date.now() + BULK_IDLE_RETENTION_MS + DAY;
const HOST = 'shop.example.com';
const LIST = `https://${HOST}/wp-json/wc/v3/products`;
const SCRIPT = '<script>steal()</script>';
const readContract: CapabilityContract = {
  version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['GET'],
  hostPatterns: [HOST], pathPatterns: ['/wp-json/wc/v3/products'], paramConstraints: {},
};
/** The target columns that hold content; each is NULL on an emptied target. */
const CONTENT = ['before', 'after_planned', 'after_actual', 'result', 'context', 'link_domain', 'target_title', 'refusal_detail'] as const;

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;
const db = () => engineDb.getDb();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-bulk-retention-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
});
afterEach(() => {
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
  delete process.env['LYNOX_FEATURE_BULK_RETENTION'];
});

/** A local run over two targets, approved and fully written. */
function writtenLocalRun(): string {
  const id = ledger.recordDryRun({
    createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
    targets: [
      { key: 'anna@example.com', before: { absent: false, value: 'before-value-secret' }, after: 'after-value-secret' },
      { key: 'k1', before: { absent: true }, after: 'w1' },
    ],
  }).id;
  const ok = ledger.approve(id, { checksum: ledger.computeChecksum(id)! });
  if (!ok.ok) throw new Error(ok.reason);
  db().prepare('UPDATE bulk_targets SET applied_at = ?, result = ? WHERE run_id = ?').run(new Date().toISOString(), engineDb.enc('written'), id);
  db().prepare(`UPDATE bulk_runs SET phase = 'done', targets_applied = 2 WHERE id = ?`).run(id);
  return id;
}

function plannedUndo(sourceId: string): string {
  const undo = ledger.planUndo(sourceId);
  if (!undo.ok) throw new Error(undo.reason);
  return undo.status.id;
}

/** Every time column of the runs and their targets that holds a time, set to `at`. */
function backdate(ids: readonly string[], at: string): void {
  for (const id of ids) {
    db().prepare(`UPDATE bulk_runs SET created_at = @at,
        approved_at = CASE WHEN approved_at IS NULL THEN NULL ELSE @at END,
        expires_at = CASE WHEN expires_at IS NULL THEN NULL ELSE @at END,
        stop_requested_at = CASE WHEN stop_requested_at IS NULL THEN NULL ELSE @at END,
        judge_started_at = CASE WHEN judge_started_at IS NULL THEN NULL ELSE @at END WHERE id = @id`).run({ at, id });
    db().prepare(`UPDATE bulk_targets SET
        applied_at = CASE WHEN applied_at IS NULL THEN NULL ELSE @at END,
        claimed_at = CASE WHEN claimed_at IS NULL THEN NULL ELSE @at END,
        undone_at = CASE WHEN undone_at IS NULL THEN NULL ELSE @at END,
        judged_at = CASE WHEN judged_at IS NULL THEN NULL ELSE @at END,
        judge_claimed_at = CASE WHEN judge_claimed_at IS NULL THEN NULL ELSE @at END,
        deselected_at = CASE WHEN deselected_at IS NULL THEN NULL ELSE @at END WHERE run_id = @id`).run({ at, id });
  }
}

type RawTarget = Record<string, unknown> & { target_key: string; markup_key_hmac: string | null; shop_added_markup: number };
const rawTargets = (id: string): RawTarget[] => db().prepare('SELECT * FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id) as RawTarget[];
const rawRun = (id: string) => db().prepare('SELECT * FROM bulk_runs WHERE id = ?').get(id) as Record<string, unknown>;

/** Every text cell of every bulk row, decrypted where it decrypts: what the database still says. */
function everyCell(): string {
  const out: string[] = [];
  for (const table of ['bulk_runs', 'bulk_targets', 'bulk_host_probes']) {
    for (const row of db().prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]) {
      for (const v of Object.values(row)) if (typeof v === 'string') out.push(engineDb.dec(v));
    }
  }
  return out.join('\n');
}

describe('purgeIdleRuns: what goes', () => {
  it('empties every run of an idle family whole, the undo with the copies it holds included', () => {
    const src = writtenLocalRun();
    const undo = plannedUndo(src);
    // The undo holds copies of the source's values: the family's contents are in both runs.
    expect(rawTargets(undo).some((t) => t['before'] !== null)).toBe(true);
    // Viewing the runs is no activity: it reads, and the family is still emptied.
    ledger.getStatus(src); ledger.getPreview(src); ledger.listRuns(); ledger.getPreview(undo);
    expect(ledger.purgeIdleRuns(LATER())).toBe(2);
    for (const id of [src, undo]) {
      expect(ledger.isPurged(id)).toBe(true);
      expect(ledger.getStatus(id)).toMatchObject({ purged: true });
      for (const t of rawTargets(id)) {
        expect(t.target_key).toBe(BULK_PURGED_TARGET_KEY);
        for (const c of CONTENT) expect(t[c], `${id} ${c}`).toBeNull();
      }
    }
    // Counts and phase stand.
    expect(ledger.getStatus(src)).toMatchObject({ phase: 'done', applied: 2, total: 2 });
    const cells = everyCell();
    for (const secret of ['anna@example.com', 'before-value-secret', 'after-value-secret']) expect(cells).not.toContain(secret);
  });

  it('empties the rule, the list source and the start domains, keeps the list form and drops the contract\'s paths', () => {
    const rule = normalizeJudgeRule({ rule: 'Write a better title for Anna.', schema: { title: { type: 'string', maxLength: 40 } } });
    const id = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'data_store', scope: 'products', targetCollection: 'products',
      targets: [{ key: 'A', before: { absent: false, value: { sku: 'A', title: 'old' } }, after: judgeTemplate(rule) }],
      judge: rule,
    }).id;
    // A list run of the woo form, with a contract that names its paths.
    const source = parseListSource(HOST, { path: '/wp-json/wc/v3/products', after: { description: '<p>x</p>' } }, 'PUT', () => null);
    const list = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source, readContract });
    if (!list.ok) throw new Error(list.reason);
    db().prepare('UPDATE bulk_runs SET start_domains = ? WHERE id = ?').run(engineDb.enc(JSON.stringify(['anna.example'])), list.status.id);
    expect(rawRun(id)['judge_rule']).not.toBeNull();
    expect(ledger.purgeIdleRuns(LATER())).toBe(2);
    expect(rawRun(id)).toMatchObject({ judge_rule: null, list_source: null, start_domains: null });
    expect(rawRun(list.status.id)).toMatchObject({ judge_rule: null, list_source: null, start_domains: null, list_form: source.form });
    const contract = JSON.parse(rawRun(list.status.id)['contract_json'] as string) as CapabilityContract;
    expect(contract).toMatchObject({ pathPatterns: [], paramConstraints: {}, hostPatterns: [HOST] });
    expect(everyCell()).not.toContain('Write a better title');
    expect(everyCell()).not.toContain('anna.example');
  });

  it('empties a halted approved run like a finished one, and refuses to resume it', () => {
    const id = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
      targets: [{ key: 'k0', before: { absent: false, value: 'v0' }, after: 'w0' }],
    }).id;
    const ok = ledger.approve(id, { checksum: ledger.computeChecksum(id)! });
    if (!ok.ok) throw new Error(ok.reason);
    const checksum = ledger.computeChecksum(id)!;
    ledger.halt(id, BULK_HALT_REASONS.expired);
    expect(ledger.purgeIdleRuns(LATER())).toBe(1);
    expect(ledger.isPurged(id)).toBe(true);
    expect(ledger.resume(id, { checksum })).toEqual({ ok: false, reason: 'purged' });
  });
});

describe('purgeIdleRuns: what stays', () => {
  it('measures the last activity over the whole family and in both time formats', () => {
    const src = writtenLocalRun();
    const undo = plannedUndo(src);
    // Every time of the family at 10:00 in ISO; the undo's plan at 12:00 in SQLite's own format.
    // Compared as text the ISO time would read later ('T' > ' '); as time 12:00 is the last.
    backdate([src, undo], '2026-03-15T10:00:00.000Z');
    db().prepare('UPDATE bulk_runs SET created_at = ? WHERE id = ?').run('2026-03-15 12:00:00', undo);
    const at = (iso: string): number => Date.parse(iso) + BULK_IDLE_RETENTION_MS;
    expect(ledger.purgeIdleRuns(at('2026-03-15T11:00:00.000Z'))).toBe(0);
    expect(ledger.isPurged(src)).toBe(false);
    expect(rawTargets(src)[0]!['before']).not.toBeNull();
    // An act on the source's target is the family's activity too.
    db().prepare('UPDATE bulk_targets SET undone_at = ? WHERE run_id = ?').run('2026-03-15T13:00:00.000Z', src);
    expect(ledger.purgeIdleRuns(at('2026-03-15T12:30:00.000Z'))).toBe(0);
    expect(ledger.isPurged(undo)).toBe(false);
    expect(ledger.purgeIdleRuns(at('2026-03-15T13:30:00.000Z'))).toBe(2);
    expect([ledger.isPurged(src), ledger.isPurged(undo)]).toEqual([true, true]);
  });

  it('leaves a family alone while one of its runs may write', () => {
    const src = writtenLocalRun();
    const undo = plannedUndo(src);
    const ok = ledger.approve(undo, { checksum: ledger.computeChecksum(undo)! });
    if (!ok.ok) throw new Error(ok.reason);
    backdate([src, undo], '2020-01-01T00:00:00.000Z');
    expect(ledger.purgeIdleRuns(LATER())).toBe(0);
    expect([ledger.isPurged(src), ledger.isPurged(undo)]).toEqual([false, false]);
    expect(rawTargets(src).every((t) => t.target_key !== BULK_PURGED_TARGET_KEY && t['before'] !== null)).toBe(true);
  });

  it('leaves a started, unapproved judged run to its own 30-day sweep', () => {
    const rule = normalizeJudgeRule({ rule: 'Write a short title.', schema: { title: { type: 'string', maxLength: 40 } } });
    const id = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'data_store', scope: 'products', targetCollection: 'products',
      targets: [{ key: 'A', before: { absent: false, value: { sku: 'A', title: 'old' } }, after: judgeTemplate(rule) }],
      judge: rule,
    }).id;
    const started = ledger.resumePreview(id, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(id)!.hash, costCapUsd: 1 });
    expect(started.ok).toBe(true);
    expect(ledger.purgeIdleRuns(LATER())).toBe(0);
    expect(ledger.isPurged(id)).toBe(false);
    expect(rawRun(id)['judge_rule']).not.toBeNull();
  });
});

describe('an emptied run refuses', () => {
  it('an undo, a count of what an undo takes back, a target list, an approval, a deselection and a probe', () => {
    const src = writtenLocalRun();
    const previewed = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
      targets: [{ key: 'k9', before: { absent: false, value: 'v9' }, after: 'w9' }],
    }).id;
    const checksum = ledger.computeChecksum(previewed)!;
    expect(ledger.countUndoable(src)).toBe(2);
    expect(ledger.purgeIdleRuns(LATER())).toBe(2);
    expect(ledger.planUndo(src)).toEqual({ ok: false, reason: 'purged' });
    expect(ledger.countUndoable(src)).toBe(0);
    expect(ledger.countUndoableParts(src)).toEqual({ written: 0, open: 0 });
    expect(ledger.getPreview(src)).toEqual([]);
    expect(ledger.approve(previewed, { checksum })).toEqual({ ok: false, reason: 'purged' });
    expect(ledger.deselectTarget(previewed, 0, { checksum })).toEqual({ ok: false, reason: 'purged' });
    expect(ledger.confirmProbe(src)).toEqual({ ok: false, reason: 'purged' });
  });
});

describe('the deadline an undoable run shows', () => {
  it('is the family\'s last activity plus 90 days while the switch is on, and nothing once off or emptied', () => {
    const src = writtenLocalRun();
    backdate([src], '2026-03-15T10:00:00.000Z');
    expect(ledger.undoDeadline(src)).toBeNull();
    process.env['LYNOX_FEATURE_BULK_RETENTION'] = '1';
    expect(ledger.undoDeadline(src)).toBe(new Date(Date.parse('2026-03-15T10:00:00.000Z') + BULK_IDLE_RETENTION_MS).toISOString());
    // A later act in the family moves it; an undo planned is one.
    const undo = plannedUndo(src);
    backdate([undo], '2026-04-01T08:00:00.000Z');
    expect(ledger.undoDeadline(src)).toBe(new Date(Date.parse('2026-04-01T08:00:00.000Z') + BULK_IDLE_RETENTION_MS).toISOString());
    ledger.purgeIdleRuns(LATER());
    expect(ledger.undoDeadline(src)).toBeNull();
  });
});

// ── Markup marks and probes outlive the emptying ─────────────────────────────

/** A confirmed probe for the list's verb, so a run writes wide. Never replaced, so what the
 *  emptying kept on it stays for the next run of the test. */
function seedProbe(): void {
  const runId = 'fixture-probe';
  db().prepare(`INSERT OR IGNORE INTO bulk_runs (id, rule_hash, target_system, undo, phase, targets_total, targets_applied)
    VALUES (?, 'fixture', ?, 'restorable', 'done', 1, 1)`).run(runId, `http:${HOST}`);
  db().prepare(`INSERT OR IGNORE INTO bulk_targets (run_id, seq, target_key, change, applied_at, result)
    VALUES (?, 0, ?, 'update', '2026-09-30T00:00:00.000Z', ?)`).run(runId, engineDb.enc(`${LIST}/900`), engineDb.enc('written'));
  db().prepare('INSERT OR IGNORE INTO bulk_host_probes (host, method, kind, run_id, confirmed_at) VALUES (?, ?, ?, ?, ?)')
    .run(HOST, 'PUT', '/wp-json/wc/v3/products/', runId, '2026-09-30T00:00:00.000Z');
}

/** A WooCommerce list run over `befores`, each planned to `after`, read; approved for all its targets. */
function approvedRun(after: Record<string, unknown>, befores: Record<string, unknown>[]): string {
  const source = parseListSource(HOST, { path: '/wp-json/wc/v3/products', after }, 'PUT', () => null);
  const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source, readContract });
  if (!out.ok) throw new Error(out.reason);
  const id = out.status.id;
  if (!ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! }).ok) throw new Error('list not started');
  ledger.recordListPage(id, { page: 1, items: befores.map((_, i) => ({ key: `${LIST}/${String(i + 1)}`, id: String(i + 1) })), bytes: 1 });
  ledger.finishList(id, (keys) => mintBulkContract(HOST, keys, 'PUT'));
  if (!ledger.resumePreview(id).ok) throw new Error('reads not started');
  for (const [i, seq] of ledger.listUnread(id).entries()) {
    if (!ledger.recordRead(id, seq, { before: befores[i]! })) throw new Error('read not recorded');
  }
  if (!ledger.finishPreview(id)) throw new Error('preview not finished');
  seedProbe();
  const approved = ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true });
  if (!approved.ok) throw new Error(approved.reason);
  return id;
}

/** A host that keeps what is written, product 1 with a script added. */
function markingWriter(store: Map<string, Record<string, unknown>>): TargetWriter {
  return {
    readsBack: true,
    async read(key, fields) {
      const v = store.get(key);
      if (!v || fields === null) return 'foreign';
      return { absent: false, value: Object.fromEntries(fields.map((f) => [f, v[f] ?? null])) };
    },
    async write(key, after: BeforeImage) {
      const value = after.value as Record<string, unknown>;
      const kept = key === `${LIST}/1` ? { ...value, description: `${String(value['description'])}${SCRIPT}` } : value;
      store.set(key, { ...store.get(key), ...kept });
      const back = Object.fromEntries(Object.keys(value).map((f) => [f, store.get(key)![f] ?? null]));
      const marked = Object.keys(value).some((f) => typeof value[f] === 'string' && typeof back[f] === 'string'
        && !markupAddedByHost({ sent: value[f] as string, back: back[f] as string, storeHost: HOST, startDomains: [] }).ok);
      return { result: 'written', actual: { value: back, estimated: false }, ...(marked ? { hostAddedMarkup: true as const } : {}) };
    },
  };
}

/** A run that wrote product 1, its read-back marked by the store, and product 2 as sent. */
async function markedRun(): Promise<string> {
  const id = approvedRun({ description: '<p>Neu</p>' }, [{ description: '<p>Alt</p>' }, { description: '<p>Alt 2</p>' }]);
  const store = new Map<string, Record<string, unknown>>([[`${LIST}/1`, { description: '<p>Alt</p>' }], [`${LIST}/2`, { description: '<p>Alt 2</p>' }]]);
  const w = markingWriter(store);
  const go = () => runBulkEffect(id, 'bulk_apply', { ledger, trailFor: () => null, writerFor: () => w });
  await go();
  expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)! })).toMatchObject({ ok: true });
  await go();
  expect(ledger.getStatus(id)).toMatchObject({ applied: 2, shopAddedMarkup: 1 });
  return id;
}

const byKey = (id: string, key: string) => ledger.getPreview(id).find((t) => t.key === key)!;

describe('the markup mark of an emptied run', () => {
  it('keeps on each target only the digest of a marked key and the mark, no key or value in clear', async () => {
    const id = await markedRun();
    expect(ledger.purgeIdleRuns(LATER())).toBeGreaterThan(0);
    const rows = rawTargets(id);
    expect(rows).toHaveLength(2);
    for (const t of rows) {
      expect(t.target_key).toBe(BULK_PURGED_TARGET_KEY);
      for (const c of CONTENT) expect(t[c], c).toBeNull();
    }
    const marked = rows.filter((t) => t.shop_added_markup === 1);
    expect(marked).toHaveLength(1);
    expect(marked[0]!.markup_key_hmac).toMatch(/^[0-9a-f]{64}$/);
    // The unmarked product keeps no digest at all: nothing of it is needed.
    expect(rows.find((t) => t.shop_added_markup === 0)!.markup_key_hmac).toBeNull();
    const cells = everyCell();
    for (const plain of [`${LIST}/1`, `${LIST}/2`, '<p>Neu</p>', '<p>Alt</p>', SCRIPT]) expect(cells).not.toContain(plain);
  });

  it('still refuses a new run on the product the store marked, and plans the other product', async () => {
    await markedRun();
    expect(ledger.purgeIdleRuns(LATER())).toBeGreaterThan(0);
    const next = approvedRun({ description: '<p>Neuer</p>' }, [{ description: `<p>Neu</p>${SCRIPT}` }, { description: '<p>Alt 2</p>' }]);
    expect(byKey(next, `${LIST}/1`)).toMatchObject({ change: 'invalid', error: 'before_has_shop_markup' });
    expect(byKey(next, `${LIST}/2`).change).toBe('update');
  });

  it('CONTROL: plans that product again once the digest is gone — the digest is what holds it', async () => {
    const id = await markedRun();
    expect(ledger.purgeIdleRuns(LATER())).toBeGreaterThan(0);
    db().prepare('UPDATE bulk_targets SET markup_key_hmac = NULL WHERE run_id = ?').run(id);
    const next = approvedRun({ description: '<p>Neuer</p>' }, [{ description: `<p>Neu</p>${SCRIPT}` }, { description: '<p>Alt 2</p>' }]);
    expect(byKey(next, `${LIST}/1`).change).toBe('update');
  });

  it('keeps a probe an emptied run confirmed vouching for its kind of resource, from the kind kept on its row', async () => {
    await markedRun();
    expect(ledger.purgeIdleRuns(LATER())).toBeGreaterThan(0);
    expect(ledger.isPurged('fixture-probe')).toBe(true);
    expect(db().prepare('SELECT target_kind, target_measured FROM bulk_host_probes WHERE run_id = ?').get('fixture-probe'))
      .toEqual({ target_kind: '/wp-json/wc/v3/products/', target_measured: 1 });
    // A new run over two products is approved wide on that probe.
    const next = approvedRun({ description: '<p>Neuer</p>' }, [{ description: '<p>A</p>' }, { description: '<p>B</p>' }]);
    expect(ledger.getStatus(next)).toMatchObject({ phase: 'approved', probeConfirmed: true });
    // Without what the row kept, the emptied target vouches for nothing.
    db().prepare('UPDATE bulk_host_probes SET target_kind = NULL, target_measured = NULL').run();
    expect(ledger.probeHoldsFor(next)).toBe(false);
  });
});
