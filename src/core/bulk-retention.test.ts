import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import {
  BulkLedger, BULK_HALT_REASONS, BULK_IDLE_RETENTION_MS, BULK_PLANNER_CLEARED, BULK_PURGED_TARGET_KEY, type BeforeImage,
} from './bulk-ledger.js';
import { OWNER_PRINCIPAL, isMandateTag, type RequestPrincipal } from './request-principal.js';
import { AUDIT_RETENTION_MS } from './audit-retention.js';
import { mintBulkContract } from './bulk-external.js';
import { parseListSource } from './bulk-list.js';
import { markupAddedByHost } from './bulk-html.js';
import { runBulkEffect, type TargetWriter } from './bulk-apply.js';
import { judgeTemplate, normalizeJudgeRule } from './bulk-judge-rule.js';
import type { CapabilityContract } from '../types/capability-contract.js';
import { TriggerStore, bulkPreviewTriggerId } from './trigger-store.js';
import { MARKUP_MAX_DEPTH } from './html-tree.js';
import { BULK_NOTICES } from './bulk-notices.js';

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
const CONTENT = ['before', 'after_planned', 'after_actual', 'result', 'context', 'link_domain', 'target_title', 'target_handle', 'refusal_detail', 'source_numbers', 'unsourced_ack', 'unwritten_fields'] as const;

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

/** A local run over two targets, approved and fully written; planned by `principal`. */
function writtenLocalRun(principal: RequestPrincipal = OWNER_PRINCIPAL): string {
  const id = ledger.recordDryRun({
    createdBy: 't', principal, targetSystem: 'workspace', scope: 'mem',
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
        judge_started_at = CASE WHEN judge_started_at IS NULL THEN NULL ELSE @at END,
        started_at = CASE WHEN started_at IS NULL THEN NULL ELSE @at END WHERE id = @id`).run({ at, id });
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
    // The numbers a read held and an acknowledged list of claims without a source go too.
    db().prepare('UPDATE bulk_targets SET source_numbers = ?, unsourced_ack = ? WHERE run_id = ?').run(engineDb.enc(JSON.stringify(['1.5|l'])), engineDb.enc('a'.repeat(32)), src);
    expect(rawTargets(src).every((t) => t['source_numbers'] !== null && t['unsourced_ack'] !== null)).toBe(true);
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

  it('keeps of an emptied run\'s contract only its version, origin, tools, methods and hosts, so named files and calendars go', () => {
    const source = parseListSource(HOST, { path: '/wp-json/wc/v3/products', after: { description: '<p>x</p>' } }, 'PUT', () => null);
    const list = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source, readContract });
    if (!list.ok) throw new Error(list.reason);
    // A parameter constraint, targets (no bulk contract carries them today) and a field the contract does not know yet.
    const carried = {
      ...readContract,
      paramConstraints: { sku: { enum: ['sku-anna'] } },
      targets: { documents: ['doc-id-anna'], calendars: ['anna@calendar.example'], sheets: { 'doc-id-anna': 7 } },
      laterField: 'later-value-anna',
    };
    db().prepare('UPDATE bulk_runs SET contract_json = ? WHERE id = ?').run(JSON.stringify(carried), list.status.id);
    expect(ledger.purgeIdleRuns(LATER())).toBe(1);
    const contract = JSON.parse(rawRun(list.status.id)['contract_json'] as string) as Record<string, unknown>;
    expect(contract).toEqual({
      version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['GET'],
      hostPatterns: [HOST], pathPatterns: [], paramConstraints: {},
    });
    for (const named of ['sku-anna', 'doc-id-anna', 'anna@calendar.example', 'later-value-anna']) expect(everyCell()).not.toContain(named);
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

  it('halts a run that may write and names no end to its approval as expired too, as the apply loop counts it', () => {
    const src = writtenLocalRun();
    const undo = plannedUndo(src);
    const ok = ledger.approve(undo, { checksum: ledger.computeChecksum(undo)! });
    if (!ok.ok) throw new Error(ok.reason);
    backdate([src, undo], '2020-01-01T00:00:00.000Z');
    db().prepare('UPDATE bulk_runs SET expires_at = NULL WHERE id = ?').run(undo);
    expect(ledger.purgeIdleRuns(LATER())).toBe(2);
    expect(rawRun(undo)).toMatchObject({ phase: 'approved', halt_reason: BULK_HALT_REASONS.expired });
    expect([ledger.isPurged(src), ledger.isPurged(undo)]).toEqual([true, true]);
  });

  it('halts a run that may write whose approval expired more than 90 days ago, with nothing since, and empties its family', () => {
    const src = writtenLocalRun();
    const undo = plannedUndo(src);
    const ok = ledger.approve(undo, { checksum: ledger.computeChecksum(undo)! });
    if (!ok.ok) throw new Error(ok.reason);
    db().prepare(`UPDATE bulk_runs SET phase = 'writing' WHERE id = ?`).run(undo);
    backdate([src, undo], '2020-01-01T00:00:00.000Z');
    expect(ledger.purgeIdleRuns(LATER())).toBe(2);
    expect(rawRun(undo)).toMatchObject({ phase: 'writing', halt_reason: BULK_HALT_REASONS.expired });
    expect([ledger.isPurged(src), ledger.isPurged(undo)]).toEqual([true, true]);
  });

  it('leaves a run that may write alone while its approval runs, however old the rest of its family', () => {
    const src = writtenLocalRun();
    const undo = plannedUndo(src);
    const ok = ledger.approve(undo, { checksum: ledger.computeChecksum(undo)! });
    if (!ok.ok) throw new Error(ok.reason);
    backdate([src, undo], '2020-01-01T00:00:00.000Z');
    const now = LATER();
    // Its approval ends a day inside the 90 days before `now`.
    db().prepare('UPDATE bulk_runs SET expires_at = ? WHERE id = ?').run(new Date(now - BULK_IDLE_RETENTION_MS + DAY).toISOString(), undo);
    expect(ledger.purgeIdleRuns(now)).toBe(0);
    expect(rawRun(undo)).toMatchObject({ phase: 'approved', halt_reason: null });
    expect([ledger.isPurged(src), ledger.isPurged(undo)]).toEqual([false, false]);
  });

  it('does not halt an expired run that may write while its family had activity since', () => {
    const src = writtenLocalRun();
    const undo = plannedUndo(src);
    const ok = ledger.approve(undo, { checksum: ledger.computeChecksum(undo)! });
    if (!ok.ok) throw new Error(ok.reason);
    backdate([src, undo], '2020-01-01T00:00:00.000Z');
    const now = LATER();
    // A target of the source was taken back a day inside the 90 days: the family is not idle.
    db().prepare('UPDATE bulk_targets SET undone_at = ? WHERE run_id = ?').run(new Date(now - BULK_IDLE_RETENTION_MS + DAY).toISOString(), src);
    expect(ledger.purgeIdleRuns(now)).toBe(0);
    expect(rawRun(undo)).toMatchObject({ phase: 'approved', halt_reason: null });
  });

  it('drops the outliers held for a judged run when it empties it', async () => {
    const rule = normalizeJudgeRule({ rule: 'Write a better title for Anna.', schema: { title: { type: 'string', maxLength: 40 } } });
    const id = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'data_store', scope: 'products', targetCollection: 'products',
      targets: [{ key: 'A', before: { absent: false, value: { sku: 'A', title: 'old' } }, after: judgeTemplate(rule) }],
      judge: rule,
    }).id;
    const held = (ledger as unknown as { outlierCache: Map<string, unknown> }).outlierCache;
    await ledger.judgeOutliersOf(id);
    expect(held.has(id)).toBe(true);
    expect(ledger.purgeIdleRuns(LATER())).toBe(1);
    expect(held.has(id)).toBe(false);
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
    // Nor halted by the pass: a halt names contents cleared that the run still holds.
    expect(rawRun(id)).toMatchObject({ phase: 'planned', halt_reason: null });
  });

  it('records no verdict in flight into a judged run that was emptied', () => {
    const rule = normalizeJudgeRule({ rule: 'Write a short title.', schema: { title: { type: 'string', maxLength: 40 } } });
    const id = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'data_store', scope: 'products', targetCollection: 'products',
      targets: [{ key: 'A', before: { absent: false, value: { sku: 'A', title: 'old' } }, after: judgeTemplate(rule) }],
      judge: rule,
    }).id;
    expect(ledger.resumePreview(id, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(id)!.hash, costCapUsd: 1 }).ok).toBe(true);
    const seq = ledger.listUnjudged(id)[0]!;
    expect(ledger.claimJudge(id, seq, 'in-flight', Date.now(), 60 * 60_000)).toBe(true);
    // The sweep leaves such a run to its own sweep; emptied here directly, as any later hold change could.
    (ledger as unknown as { purgeFamily: (family: readonly string[], now: number) => number }).purgeFamily([id], Date.now());
    expect(ledger.isPurged(id)).toBe(true);
    expect(ledger.recordJudgement(id, seq, 'in-flight', { after: { sku: 'A', title: 'new' } })).toBe(false);
    expect(ledger.recordJudgement(id, seq, 'in-flight', { invalid: 'html_too_long' })).toBe(false);
    for (const t of db().prepare('SELECT * FROM bulk_targets WHERE run_id = ?').all(id) as Record<string, unknown>[]) {
      for (const col of CONTENT) expect(t[col], col).toBeNull();
    }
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
    expect(ledger.deselectUnsourced(previewed, { checksum })).toEqual({ ok: false, reason: 'purged' });
    expect(ledger.confirmProbe(src)).toEqual({ ok: false, reason: 'purged' });
  });
});

// Another process on the same database empties the family after the act's first check and before
// its write. Placed there by the call the act makes in between; the write lock then sees it.
describe('an act on a run emptied between its check and its write', () => {
  /** Run `act` with the family emptied the first time `method` is called, after its real answer. */
  function emptiedDuring<T>(method: 'computeChecksum' | 'htmlFieldsOf' | 'listStartChecksum' | 'probeCandidate', act: () => T): T {
    const target = ledger as unknown as Record<typeof method, (...a: unknown[]) => unknown>;
    const real = target[method].bind(ledger);
    let emptied = 0;
    const spy = vi.spyOn(target, method).mockImplementation((...a: unknown[]) => {
      const out = real(...a);
      if (emptied === 0) emptied = ledger.purgeIdleRuns(LATER());
      return out;
    });
    try {
      return act();
    } finally {
      spy.mockRestore();
      expect(emptied).toBeGreaterThan(0);
    }
  }

  it('refuses the approval as emptied and leaves the run unarmed', () => {
    const id = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
      targets: [{ key: 'k0', before: { absent: false, value: 'v0' }, after: 'w0' }],
    }).id;
    const checksum = ledger.computeChecksum(id)!;
    expect(emptiedDuring('computeChecksum', () => ledger.approve(id, { checksum }))).toEqual({ ok: false, reason: 'purged' });
    expect(rawRun(id)).toMatchObject({ phase: 'previewed', approved_at: null, approval_checksum: null });
    expect(new TriggerStore(engineDb).list().filter((t) => JSON.stringify(t).includes(id))).toEqual([]);
  });

  it('refuses the resume as emptied and leaves the halt standing', () => {
    const id = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
      targets: [{ key: 'k0', before: { absent: false, value: 'v0' }, after: 'w0' }],
    }).id;
    const ok = ledger.approve(id, { checksum: ledger.computeChecksum(id)! });
    if (!ok.ok) throw new Error(ok.reason);
    const checksum = ledger.computeChecksum(id)!;
    ledger.halt(id, BULK_HALT_REASONS.expired);
    expect(emptiedDuring('computeChecksum', () => ledger.resume(id, { checksum }))).toEqual({ ok: false, reason: 'purged' });
    expect(rawRun(id)).toMatchObject({ halt_reason: BULK_HALT_REASONS.expired });
  });

  it('refuses the undo as emptied, after its source was read, and leaves no undo run behind', () => {
    const src = writtenLocalRun();
    expect(emptiedDuring('htmlFieldsOf', () => ledger.planUndo(src))).toEqual({ ok: false, reason: 'purged' });
    expect(db().prepare('SELECT COUNT(*) AS n FROM bulk_runs WHERE source_run_id = ?').get(src)).toEqual({ n: 0 });
    expect(everyCell()).not.toContain('before-value-secret');
    expect(everyCell()).not.toContain('anna@example.com');
  });

  it('refuses the start of a read as emptied, and leaves the run halted with no trigger', () => {
    const source = parseListSource(HOST, { path: '/wp-json/wc/v3/products', after: { name: 'X' } }, 'PUT', () => null);
    const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source, readContract });
    if (!out.ok) throw new Error(out.reason);
    const id = out.status.id;
    const listChecksum = ledger.listStartChecksum(id)!;
    const halted = rawRun(id)['halt_reason'];
    expect(halted).not.toBeNull();
    expect(emptiedDuring('listStartChecksum', () => ledger.resumePreview(id, Date.now(), { listChecksum }))).toEqual({ ok: false, reason: 'purged' });
    expect(rawRun(id)).toMatchObject({ halt_reason: halted, started_at: null });
    expect(new TriggerStore(engineDb).get(bulkPreviewTriggerId(id))).toBeUndefined();
  });

  it('refuses a probe confirmation as emptied, after the probe\'s target was read, and files no probe for it', async () => {
    const probe = approvedRun({ description: '<p>P</p>' }, [{ description: '<p>A</p>' }]);
    await effect(probe, markingWriter(new Map([[`${LIST}/1`, { description: '<p>A</p>' }]]), null));
    expect(emptiedDuring('probeCandidate', () => ledger.confirmProbe(probe))).toEqual({ ok: false, reason: 'purged' });
    expect(db().prepare('SELECT COUNT(*) AS n FROM bulk_host_probes WHERE run_id = ?').get(probe)).toEqual({ n: 0 });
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

/** A host that keeps what is written; the product `marks` (product 1 by default) with a script added. */
function markingWriter(store: Map<string, Record<string, unknown>>, marks: string | null = `${LIST}/1`): TargetWriter {
  return {
    readsBack: true,
    async read(key, fields) {
      const v = store.get(key);
      if (!v || fields === null) return 'foreign';
      return { absent: false, value: Object.fromEntries(fields.map((f) => [f, v[f] ?? null])) };
    },
    async write(key, after: BeforeImage) {
      const value = after.value as Record<string, unknown>;
      const kept = key === marks ? { ...value, description: `${String(value['description'])}${SCRIPT}` } : value;
      store.set(key, { ...store.get(key), ...kept });
      const back = Object.fromEntries(Object.keys(value).map((f) => [f, store.get(key)![f] ?? null]));
      const marked = Object.keys(value).some((f) => typeof value[f] === 'string' && typeof back[f] === 'string'
        && !markupAddedByHost({ sent: value[f] as string, back: back[f] as string, storeHost: HOST, startDomains: [] }).ok);
      return { result: 'written', actual: { value: back, estimated: false }, ...(marked ? { hostAddedMarkup: true as const } : {}) };
    },
  };
}

const effect = (id: string, w: TargetWriter, kind: 'bulk_apply' | 'bulk_undo' = 'bulk_apply') =>
  runBulkEffect(id, kind, { ledger, trailFor: () => null, writerFor: () => w });

/** A run that wrote product 1, its read-back marked by the store, and product 2 as sent. */
async function markedRun(): Promise<string> {
  const id = approvedRun({ description: '<p>Neu</p>' }, [{ description: '<p>Alt</p>' }, { description: '<p>Alt 2</p>' }]);
  const store = new Map<string, Record<string, unknown>>([[`${LIST}/1`, { description: '<p>Alt</p>' }], [`${LIST}/2`, { description: '<p>Alt 2</p>' }]]);
  const w = markingWriter(store);
  await effect(id, w);
  expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)! })).toMatchObject({ ok: true });
  await effect(id, w);
  expect(ledger.getStatus(id)).toMatchObject({ applied: 2, shopAddedMarkup: 1 });
  return id;
}

const byKey = (id: string, key: string) => ledger.getPreview(id).find((t) => t.key === key)!;
const MARKED = `<p>Neu</p>${SCRIPT}`;
/** A stored value that does not decrypt under this instance's key: encrypted under another one. */
function foreignCiphertext(text: string): string {
  const other = new EngineDb(join(dir, 'other.db'), 'another-vault-key');
  try { return other.enc(text); } finally { other.close(); }
}

describe('the markup mark of an emptied run', () => {
  it('keeps on each target only the digests of a marked key and value and the mark, no key or value in clear', async () => {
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
    const values = JSON.parse(marked[0]!['markup_values'] as string) as { fp: string; fields: Record<string, string> };
    expect(values.fp).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(values.fields)).toEqual(['description']);
    expect(values.fields['description']).toMatch(/^[0-9a-f]{64}$/);
    // The unmarked product keeps no digest at all: nothing of it is needed.
    const plain = rows.find((t) => t.shop_added_markup === 0)!;
    expect([plain.markup_key_hmac, plain['markup_values']]).toEqual([null, null]);
    const cells = everyCell();
    for (const text of [`${LIST}/1`, `${LIST}/2`, '<p>Neu</p>', '<p>Alt</p>', SCRIPT]) expect(cells).not.toContain(text);
  });

  it('still refuses a new run on the product while it holds the marked value, and plans the other product', async () => {
    await markedRun();
    expect(ledger.purgeIdleRuns(LATER())).toBeGreaterThan(0);
    const next = approvedRun({ description: '<p>Neuer</p>' }, [{ description: MARKED }, { description: '<p>Alt 2</p>' }]);
    expect(byKey(next, `${LIST}/1`)).toMatchObject({ change: 'invalid', error: 'before_has_shop_markup' });
    expect(byKey(next, `${LIST}/2`).change).toBe('update');
  });

  it('plans another product of the store that holds the marked value: the key digest decides which product', async () => {
    await markedRun();
    expect(ledger.purgeIdleRuns(LATER())).toBeGreaterThan(0);
    const next = approvedRun({ description: '<p>Neuer</p>' }, [{ description: '<p>Anders</p>' }, { description: MARKED }]);
    expect(byKey(next, `${LIST}/2`).change).toBe('update');
    expect(byKey(next, `${LIST}/1`).change).toBe('update');
    // The mark is still kept: the product that held the marked value is refused with it.
    const again = approvedRun({ description: '<p>Neuer</p>' }, [{ description: MARKED }, { description: '<p>Alt 2</p>' }]);
    expect(byKey(again, `${LIST}/1`)).toMatchObject({ change: 'invalid', error: 'before_has_shop_markup' });
  });

  it('refuses the marked value laid out otherwise too, as before the emptying', async () => {
    await markedRun();
    expect(ledger.purgeIdleRuns(LATER())).toBeGreaterThan(0);
    const next = approvedRun({ description: '<p>Neuer</p>' }, [{ description: `<p>Neu</p>\n${SCRIPT}` }, { description: '<p>Alt 2</p>' }]);
    expect(byKey(next, `${LIST}/1`)).toMatchObject({ change: 'invalid', error: 'before_has_shop_markup' });
  });

  it('plans the product once the owner changed its value since, as before the emptying', async () => {
    await markedRun();
    expect(ledger.purgeIdleRuns(LATER())).toBeGreaterThan(0);
    const next = approvedRun({ description: '<p>Neuer</p>' }, [{ description: `<p>Neu!</p>${SCRIPT}` }]);
    expect(byKey(next, `${LIST}/1`).change).toBe('update');
  });

  it('CONTROL: plans the product holding the marked value once the digests are gone — they are what holds it', async () => {
    const id = await markedRun();
    expect(ledger.purgeIdleRuns(LATER())).toBeGreaterThan(0);
    db().prepare('UPDATE bulk_targets SET markup_key_hmac = NULL WHERE run_id = ?').run(id);
    const next = approvedRun({ description: '<p>Neuer</p>' }, [{ description: MARKED }, { description: '<p>Alt 2</p>' }]);
    expect(byKey(next, `${LIST}/1`).change).toBe('update');
  });

  it('lets the undo of a later run of another family restore the product: its value is not the marked one', async () => {
    const id = await markedRun();
    // The owner rewrote product 1 since; a later run writes it, its store keeping it as sent.
    const later = approvedRun({ description: '<p>Q</p>' }, [{ description: '<p>Owner</p>' }]);
    const store = new Map<string, Record<string, unknown>>([[`${LIST}/1`, { description: '<p>Owner</p>' }]]);
    await effect(later, markingWriter(store, null));
    expect(ledger.getStatus(later)).toMatchObject({ phase: 'done', applied: 1 });
    backdate([id, 'fixture-probe'], '2020-01-01T00:00:00.000Z');
    expect(ledger.purgeIdleRuns(Date.now())).toBe(2);
    expect([ledger.isPurged(id), ledger.isPurged(later)]).toEqual([true, false]);
    const undo = plannedUndo(later);
    expect(byKey(undo, `${LIST}/1`).change).toBe('update');
  });

  it('counts an emptied mark whose key did not decrypt for every product of its store, and of no other store', async () => {
    const id = await markedRun();
    db().prepare('UPDATE bulk_targets SET target_key = ? WHERE run_id = ? AND shop_added_markup = 1').run(foreignCiphertext(`${LIST}/1`), id);
    expect(ledger.purgeIdleRuns(LATER())).toBeGreaterThan(0);
    expect(rawTargets(id).find((t) => t.shop_added_markup === 1)!.markup_key_hmac).toBe('unknown');
    // Product 2 holding the marked value is refused: the mark may be its own…
    const next = approvedRun({ description: '<p>Neuer</p>' }, [{ description: '<p>Alt</p>' }, { description: MARKED }]);
    expect(byKey(next, `${LIST}/2`)).toMatchObject({ change: 'invalid', error: 'before_has_shop_markup' });
    // …a value other than the marked one is not…
    expect(byKey(next, `${LIST}/1`).change).toBe('update');
    // …and a mark of another store holds nothing here.
    db().prepare(`UPDATE bulk_runs SET target_system = 'http:other.example.com' WHERE id = ?`).run(id);
    const again = approvedRun({ description: '<p>Neuer</p>' }, [{ description: MARKED }]);
    expect(byKey(again, `${LIST}/1`).change).toBe('update');
  });

  it('reads digests taken under another hash key as unknown: every product of the store holding an HTML field is refused', async () => {
    const id = await markedRun();
    expect(ledger.purgeIdleRuns(LATER())).toBeGreaterThan(0);
    const row = rawTargets(id).find((t) => t.shop_added_markup === 1)!;
    const values = JSON.parse(row['markup_values'] as string) as Record<string, unknown>;
    db().prepare('UPDATE bulk_targets SET markup_values = ? WHERE run_id = ? AND seq = ?')
      .run(JSON.stringify({ ...values, fp: 'f'.repeat(64) }), id, row['seq']);
    // Every product of the store holding the field is left out, so the run has nothing to write.
    expect(() => approvedRun({ description: '<p>Neuer</p>' }, [{ description: '<p>anything</p>' }, { description: '<p>other</p>' }])).toThrow('nothing_to_apply');
    const next = (db().prepare('SELECT id FROM bulk_runs ORDER BY rowid DESC LIMIT 1').get() as { id: string }).id;
    for (const key of [`${LIST}/1`, `${LIST}/2`]) expect(byKey(next, key)).toMatchObject({ change: 'invalid', error: 'before_has_shop_markup' });
  });

  it('keeps with the digests the parser it took them with, and counts every value of the product as marked where they name none or another', async () => {
    const id = await markedRun();
    expect(ledger.purgeIdleRuns(LATER())).toBeGreaterThan(0);
    const row = rawTargets(id).find((t) => t.shop_added_markup === 1)!;
    const values = JSON.parse(row['markup_values'] as string) as Record<string, unknown>;
    expect(typeof values['pv']).toBe('number');
    // Digests an engine with the parser before left: the product is held whatever it holds now,
    // and the other product of the store is planned (the key digest still tells them apart).
    for (const pv of [undefined, (values['pv'] as number) - 1]) {
      db().prepare('UPDATE bulk_targets SET markup_values = ? WHERE run_id = ? AND seq = ?')
        .run(JSON.stringify({ ...values, pv }), id, row['seq']);
      const next = approvedRun({ description: '<p>Neuer</p>' }, [{ description: '<p>anything</p>' }, { description: '<p>Alt 2</p>' }]);
      expect(byKey(next, `${LIST}/1`)).toMatchObject({ change: 'invalid', error: 'before_has_shop_markup' });
      expect(byKey(next, `${LIST}/2`).change).toBe('update');
    }
  });

  /** `text` nested past the reading bounds. */
  const deep = (text: string): string => '<span>'.repeat(MARKUP_MAX_DEPTH + 10) + text + '</span>'.repeat(MARKUP_MAX_DEPTH + 10);
  /** The newest run, also when approving it was refused for want of a target to write. */
  const newest = (): string => (db().prepare('SELECT id FROM bulk_runs ORDER BY rowid DESC LIMIT 1').get() as { id: string }).id;
  const setKept = (id: string, cell: string): void => {
    db().prepare('UPDATE bulk_targets SET after_actual = ? WHERE run_id = ? AND shop_added_markup = 1').run(cell, id);
  };

  it('counts every value of a field whose kept value lay past the reading bounds as marked', async () => {
    const id = await markedRun();
    setKept(id, engineDb.enc(JSON.stringify({ value: { description: deep('kept') }, estimated: false })));
    expect(ledger.purgeIdleRuns(LATER())).toBeGreaterThan(0);
    const row = rawTargets(id).find((t) => t.shop_added_markup === 1)!;
    expect(JSON.parse(row['markup_values'] as string)).toMatchObject({ fields: { description: '*' } });
    expect(() => approvedRun({ description: '<p>Neuer</p>' }, [{ description: '<p>anything</p>' }])).toThrow('nothing_to_apply');
    expect(byKey(newest(), `${LIST}/1`)).toMatchObject({ change: 'invalid', error: 'before_has_shop_markup' });
  });

  it('counts a value of the product past the reading bounds as marked, and plans one within them that differs', async () => {
    await markedRun();
    expect(ledger.purgeIdleRuns(LATER())).toBeGreaterThan(0);
    const next = approvedRun({ description: '<p>Neuer</p>' }, [{ description: deep('now') }, { description: '<p>Alt 2</p>' }]);
    expect(byKey(next, `${LIST}/1`)).toMatchObject({ change: 'invalid', error: 'before_has_shop_markup' });
    const within = approvedRun({ description: '<p>Neuer</p>' }, [{ description: '<p>within</p>' }]);
    expect(byKey(within, `${LIST}/1`).change).toBe('update');
  });

  it('counts any value of the product as marked where what the store kept did not parse, and plans the other product', async () => {
    const id = await markedRun();
    setKept(id, engineDb.enc('{broken'));
    expect(ledger.purgeIdleRuns(LATER())).toBeGreaterThan(0);
    const row = rawTargets(id).find((t) => t.shop_added_markup === 1)!;
    expect(JSON.parse(row['markup_values'] as string)).toMatchObject({ all: true });
    const next = approvedRun({ description: '<p>Neuer</p>' }, [{ description: '<p>anything</p>' }, { description: '<p>Alt 2</p>' }]);
    expect(byKey(next, `${LIST}/1`)).toMatchObject({ change: 'invalid', error: 'before_has_shop_markup' });
    expect(byKey(next, `${LIST}/2`).change).toBe('update');
  });

  it('is emptied once: a second pass changes nothing', async () => {
    await markedRun();
    expect(ledger.purgeIdleRuns(LATER())).toBeGreaterThan(0);
    const snapshot = JSON.stringify([db().prepare('SELECT * FROM bulk_runs ORDER BY id').all(), db().prepare('SELECT * FROM bulk_targets ORDER BY run_id, seq').all(), db().prepare('SELECT * FROM bulk_host_probes').all()]);
    expect(ledger.purgeIdleRuns(LATER())).toBe(0);
    expect(JSON.stringify([db().prepare('SELECT * FROM bulk_runs ORDER BY id').all(), db().prepare('SELECT * FROM bulk_targets ORDER BY run_id, seq').all(), db().prepare('SELECT * FROM bulk_host_probes').all()])).toBe(snapshot);
  });
});

describe('a probe of an emptied run', () => {
  it('keeps vouching for its kind of resource from what its row kept, without the target\'s path', async () => {
    await markedRun();
    expect(ledger.purgeIdleRuns(LATER())).toBeGreaterThan(0);
    expect(ledger.isPurged('fixture-probe')).toBe(true);
    expect(db().prepare('SELECT kind, target_measured FROM bulk_host_probes WHERE run_id = ?').get('fixture-probe'))
      .toEqual({ kind: '/wp-json/wc/v3/products/', target_measured: 1 });
    const next = approvedRun({ description: '<p>Neuer</p>' }, [{ description: '<p>A</p>' }, { description: '<p>B</p>' }]);
    expect(ledger.getStatus(next)).toMatchObject({ phase: 'approved', probeConfirmed: true });
    // Without what the row kept, the emptied target vouches for nothing.
    db().prepare('UPDATE bulk_host_probes SET target_measured = NULL').run();
    expect(ledger.probeHoldsFor(next)).toBe(false);
  });

  it('reads a new confirmation of the same kind from its own target again, not from what the emptied run left', async () => {
    await markedRun();
    expect(ledger.purgeIdleRuns(LATER())).toBeGreaterThan(0);
    const probe = approvedRun({ description: '<p>P</p>' }, [{ description: '<p>A</p>' }]);
    await effect(probe, markingWriter(new Map([[`${LIST}/1`, { description: '<p>A</p>' }]]), null));
    expect(ledger.confirmProbe(probe)).toEqual({ ok: true });
    expect(db().prepare('SELECT run_id, target_measured FROM bulk_host_probes WHERE kind = ?').get('/wp-json/wc/v3/products/'))
      .toEqual({ run_id: probe, target_measured: null });
    // Read from the new run's own target, the probe holds: a run over two products is approved wide.
    expect(ledger.probeHoldsFor(probe)).toBe(true);
    const wide = approvedRun({ description: '<p>W</p>' }, [{ description: '<p>A</p>' }, { description: '<p>B</p>' }]);
    expect(ledger.getStatus(wide)).toMatchObject({ phase: 'approved', probeConfirmed: true });
  });

  /** The kinds of the probe rows `src` confirmed that an emptying leaves, of `kinds` filed for it. */
  function keptKinds(kinds: readonly string[]): string[] {
    const src = writtenLocalRun();
    for (const kind of kinds) {
      db().prepare('INSERT INTO bulk_host_probes (host, method, kind, run_id, confirmed_at) VALUES (?, ?, ?, ?, ?)')
        .run(HOST, 'PUT', kind, src, '2026-09-30T00:00:00.000Z');
    }
    expect(ledger.purgeIdleRuns(LATER())).toBe(1);
    return (db().prepare('SELECT kind FROM bulk_host_probes WHERE run_id = ? ORDER BY kind').all(src) as { kind: string }[]).map((r) => r.kind);
  }

  it('keeps a probe row whose kind names kinds of resource only, versions and lynox\'s own marker included', () => {
    const src = 'f81d4fae-7dec-11d0-a765-00a0c91e6bf6';
    expect(keptKinds(['/wp-json/wc/v3/products/', '/2.0/article/', '/admin/api/2026-10/line_items/', `unmeasured:${src}:/customers/`, 'shopify_media_alt']))
      .toEqual(['/2.0/article/', '/admin/api/2026-10/line_items/', '/wp-json/wc/v3/products/', 'shopify_media_alt', `unmeasured:${src}:/customers/`]);
  });

  it('drops a probe row whose kind holds a number', () => {
    expect(keptKinds(['/customers/4711/addresses/'])).toEqual([]);
  });

  it('drops a probe row whose kind holds a Stripe-like id', () => {
    expect(keptKinds(['/v1/customers/cus_NffrFeUfNV2Hib/sources/'])).toEqual([]);
  });

  it('drops a probe row whose kind holds a ULID', () => {
    expect(keptKinds(['/orders/01ARZ3NDEKTSV4RRFFQ69G5FAV/items/'])).toEqual([]);
  });

  it('drops a probe row whose kind holds a short hex id', () => {
    expect(keptKinds(['/records/3fa9c1/fields/'])).toEqual([]);
  });

  it('drops a probe row whose kind holds a slug with a number', () => {
    expect(keptKinds(['/collections/summer-sale-2024/products/'])).toEqual([]);
  });

  it('drops a probe row whose kind holds a percent-encoded address', () => {
    expect(keptKinds(['/users/anna%40example.com/settings/'])).toEqual([]);
  });

  it('drops a probe row whose kind does not percent-decode', () => {
    expect(keptKinds(['/users/%E0%A4%A/settings/'])).toEqual([]);
  });
});

describe('purgeIdleRuns: holds, failures and the vault key', () => {
  it('empties a judged run whose judge was never started: no other sweep ever deletes it', () => {
    const rule = normalizeJudgeRule({ rule: 'Write a short title.', schema: { title: { type: 'string', maxLength: 40 } } });
    const id = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'data_store', scope: 'products', targetCollection: 'products',
      targets: [{ key: 'A', before: { absent: false, value: { sku: 'A', title: 'old' } }, after: judgeTemplate(rule) }],
      judge: rule,
    }).id;
    expect(ledger.purgeIdleRuns(LATER())).toBe(1);
    expect(ledger.isPurged(id)).toBe(true);
  });

  it('keeps a planned run whose started read goes on for 90 days after its start, and halts and empties it after', () => {
    const source = parseListSource(HOST, { path: '/wp-json/wc/v3/products', after: { description: '<p>x</p>' } }, 'PUT', () => null);
    const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source, readContract });
    if (!out.ok) throw new Error(out.reason);
    const id = out.status.id;
    // Its read trigger is armed for later, so the run is live and not a dead read.
    const startedAt = Date.now() + 30 * DAY;
    expect(ledger.resumePreview(id, startedAt, { listChecksum: ledger.listStartChecksum(id)! }).ok).toBe(true);
    expect(rawRun(id)['started_at']).toBe(new Date(startedAt).toISOString());
    // The start is its last activity: a day inside the bound it stays as it is.
    expect(ledger.purgeIdleRuns(startedAt + BULK_IDLE_RETENTION_MS - DAY)).toBe(0);
    expect(rawRun(id)).toMatchObject({ phase: 'planned', halt_reason: null, purged_at: null });
    // A day past it the sweep halts the read and empties the family in the same pass.
    expect(ledger.purgeIdleRuns(startedAt + BULK_IDLE_RETENTION_MS + DAY)).toBe(1);
    expect(ledger.isPurged(id)).toBe(true);
    expect(rawRun(id)).toMatchObject({ phase: 'planned', halt_reason: BULK_HALT_REASONS.idle });
    expect(new TriggerStore(engineDb).get(bulkPreviewTriggerId(id))).toBeUndefined();
    // The reason and its notices name the sweep's own bound, in every language: the notice tables
    // are built while the ledger is still loading.
    const days = `${String(BULK_IDLE_RETENTION_MS / DAY)} `;
    expect(BULK_HALT_REASONS.idle).toContain(`${days}days`);
    expect(BULK_NOTICES.en.halted('preview', BULK_HALT_REASONS.idle)).toContain(`${days}days`);
    expect(BULK_NOTICES.de.halted('preview', BULK_HALT_REASONS.idle)).toContain(`${days}Tage`);
  });

  it('lets a read tick still running record nothing into a run the sweep halted and emptied', () => {
    const source = parseListSource(HOST, { path: '/wp-json/wc/v3/products', after: { description: '<p>x</p>' } }, 'PUT', () => null);
    const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source, readContract });
    if (!out.ok) throw new Error(out.reason);
    const id = out.status.id;
    expect(ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! }).ok).toBe(true);
    ledger.recordListPage(id, { page: 1, items: [1, 2].map((i) => ({ key: `${LIST}/${String(i)}`, id: String(i) })), bytes: 1 });
    ledger.finishList(id, (keys) => mintBulkContract(HOST, keys, 'PUT'));
    const startedAt = Date.now() + 10 * DAY;
    expect(ledger.resumePreview(id, startedAt).ok).toBe(true);
    const [first, second] = ledger.listUnread(id);
    expect(ledger.recordRead(id, first!, { before: { description: '<p>one</p>' } })).toBe(true);
    // A tick that took the second target before the pass and comes back after it.
    expect(ledger.purgeIdleRuns(startedAt + BULK_IDLE_RETENTION_MS + DAY)).toBe(1);
    expect(rawRun(id)['halt_reason']).toBe(BULK_HALT_REASONS.idle);
    expect(ledger.recordRead(id, second!, { before: { description: '<p>two</p>' } })).toBe(false);
    for (const t of db().prepare('SELECT * FROM bulk_targets WHERE run_id = ?').all(id) as Record<string, unknown>[]) {
      for (const col of CONTENT) expect(t[col], col).toBeNull();
    }
  });

  it('empties a run whose list source does not decrypt, without its form, and the family after it too', () => {
    const source = parseListSource(HOST, { path: '/wp-json/wc/v3/products', after: { description: '<p>x</p>' } }, 'PUT', () => null);
    const list = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source, readContract });
    if (!list.ok) throw new Error(list.reason);
    db().prepare('UPDATE bulk_runs SET list_source = ?, created_at = ? WHERE id = ?').run(foreignCiphertext('{"form":"x"}'), '2020-01-01 00:00:00', list.status.id);
    const after = writtenLocalRun();
    expect(ledger.purgeIdleRuns(LATER())).toBe(2);
    expect(rawRun(list.status.id)).toMatchObject({ list_source: null, list_form: null });
    expect(ledger.isPurged(after)).toBe(true);
  });

  it('logs a family that fails by its root, goes on with the next, and tries it again on the next pass', () => {
    const first = writtenLocalRun();
    const second = writtenLocalRun();
    db().prepare('UPDATE bulk_runs SET created_at = ? WHERE id = ?').run('2020-01-01 00:00:00', first);
    const inner = ledger as unknown as { purgeFamily: (family: readonly string[], now: number) => number };
    const original = inner.purgeFamily.bind(ledger);
    let fail = true;
    const spy = vi.spyOn(inner, 'purgeFamily').mockImplementation((family, now) => {
      if (fail && family.includes(first)) throw new TypeError('broken');
      return original(family, now);
    });
    const said = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(ledger.purgeIdleRuns(LATER())).toBe(1);
      expect([ledger.isPurged(first), ledger.isPurged(second)]).toEqual([false, true]);
      expect(said.mock.calls.map((c) => String(c[0])).join('')).toContain(`family ${first} failed`);
      fail = false;
      expect(ledger.purgeIdleRuns(LATER())).toBe(1);
      expect(ledger.isPurged(first)).toBe(true);
    } finally {
      spy.mockRestore();
      said.mockRestore();
    }
  });

  it('overwrites freed pages while it empties, and leaves the connection\'s setting as it found it', () => {
    writtenLocalRun();
    db().pragma('secure_delete = OFF');
    const inner = ledger as unknown as { purgeFamily: (family: readonly string[], now: number) => number };
    const original = inner.purgeFamily.bind(ledger);
    const during: number[] = [];
    const spy = vi.spyOn(inner, 'purgeFamily').mockImplementation((family, now) => {
      during.push(db().pragma('secure_delete', { simple: true }) as number);
      return original(family, now);
    });
    try {
      expect(ledger.purgeIdleRuns(LATER())).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(during).toEqual([1]);
    expect(db().pragma('secure_delete', { simple: true })).toBe(0);
  });

  it('puts FAST back as FAST, and the setting back when a family fails', () => {
    const id = writtenLocalRun();
    db().pragma('secure_delete = FAST');
    expect(db().pragma('secure_delete', { simple: true })).toBe(2);
    expect(ledger.purgeIdleRuns(LATER())).toBe(1);
    expect(db().pragma('secure_delete', { simple: true })).toBe(2);
    writtenLocalRun();
    const inner = ledger as unknown as { purgeFamily: (family: readonly string[], now: number) => number };
    const spy = vi.spyOn(inner, 'purgeFamily').mockImplementation(() => { throw new TypeError('broken'); });
    const said = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    // OFF, not the ON the pass sets itself, so only a restore brings it back.
    db().pragma('secure_delete = OFF');
    try {
      expect(ledger.purgeIdleRuns(LATER())).toBe(0);
    } finally {
      spy.mockRestore();
      said.mockRestore();
    }
    expect(db().pragma('secure_delete', { simple: true })).toBe(0);
    expect(ledger.isPurged(id)).toBe(true);
  });

  it('empties a family whose started read died with its trigger', () => {
    const source = parseListSource(HOST, { path: '/wp-json/wc/v3/products', after: { description: '<p>x</p>' } }, 'PUT', () => null);
    const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source, readContract });
    if (!out.ok) throw new Error(out.reason);
    const id = out.status.id;
    expect(ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! }).ok).toBe(true);
    expect(rawRun(id)['halt_reason']).toBeNull();
    new TriggerStore(engineDb).remove(bulkPreviewTriggerId(id));
    expect(ledger.purgeIdleRuns(LATER())).toBe(1);
    expect(ledger.isPurged(id)).toBe(true);
  });

  it('empties nothing without a vault key and says why while the switch is on', () => {
    const keyless = new EngineDb(join(dir, 'keyless.db'), '');
    const bare = new BulkLedger(keyless, null);
    try {
      const id = bare.recordDryRun({
        createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
        targets: [{ key: 'k0', before: { absent: false, value: 'v0' }, after: 'w0' }],
      }).id;
      expect(bare.retentionBlocked()).toBeNull();
      process.env['LYNOX_FEATURE_BULK_RETENTION'] = '1';
      expect(bare.retentionBlocked()).toBe('no_vault_key');
      expect(bare.purgeIdleRuns(LATER())).toBe(0);
      expect(bare.isPurged(id)).toBe(false);
      expect((keyless.getDb().prepare('SELECT target_key FROM bulk_targets WHERE run_id = ?').get(id) as { target_key: string }).target_key).toBe('k0');
    } finally {
      keyless.close();
    }
  });

  it('catches up on the first pass once a vault key is set', () => {
    const path = join(dir, 'keyless.db');
    const keyless = new EngineDb(path, '');
    const id = new BulkLedger(keyless, null).recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
      targets: [{ key: 'k0', before: { absent: false, value: 'v0' }, after: 'w0' }],
    }).id;
    process.env['LYNOX_FEATURE_BULK_RETENTION'] = '1';
    expect(new BulkLedger(keyless, null).purgeIdleRuns(LATER())).toBe(0);
    keyless.close();
    const keyed = new EngineDb(path, 'a-vault-key-set-later');
    try {
      const later = new BulkLedger(keyed, null);
      expect(later.retentionBlocked()).toBeNull();
      expect(later.purgeIdleRuns(LATER())).toBe(1);
      expect(later.isPurged(id)).toBe(true);
    } finally {
      keyed.close();
    }
  });
});

describe('what an emptied run keeps of its digests and collection', () => {
  function emptiedDataStoreRun(): { id: string; checksum: string } {
    const id = ledger.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'data_store', scope: 'products', targetCollection: 'customers_anna',
      targets: [{ key: 'A', before: { absent: false, value: { sku: 'A' } }, after: { sku: 'B' } }],
    }).id;
    const checksum = ledger.computeChecksum(id)!;
    const ok = ledger.approve(id, { checksum });
    if (!ok.ok) throw new Error(ok.reason);
    ledger.halt(id, BULK_HALT_REASONS.expired);
    expect(rawRun(id)).toMatchObject({ approval_checksum: checksum, target_collection: 'customers_anna' });
    expect(ledger.purgeIdleRuns(LATER())).toBe(1);
    return { id, checksum };
  }

  it('empties the rule hash', () => {
    const { id } = emptiedDataStoreRun();
    expect(rawRun(id)['rule_hash']).toBe('');
  });

  it('empties the approval checksum', () => {
    const { id } = emptiedDataStoreRun();
    expect(rawRun(id)['approval_checksum']).toBeNull();
  });

  it('empties the collection name, and keeps the host and the planner', () => {
    const { id } = emptiedDataStoreRun();
    expect(rawRun(id)).toMatchObject({ target_collection: null, target_system: 'data_store', created_by: 't' });
    expect(everyCell()).not.toContain('customers_anna');
  });

  it('still refuses approve and resume without the digests', () => {
    const { id, checksum } = emptiedDataStoreRun();
    expect(ledger.resume(id, { checksum })).toEqual({ ok: false, reason: 'purged' });
    expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)! })).toEqual({ ok: false, reason: 'purged' });
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)! })).toEqual({ ok: false, reason: 'purged' });
  });

  it('reads as a status and in the run list without a crash', () => {
    const { id } = emptiedDataStoreRun();
    expect(ledger.getStatus(id)).toMatchObject({ purged: true, phase: 'approved' });
    expect(ledger.listRuns().find((r) => r.id === id)).toMatchObject({ purged: true });
  });
});

describe('the status of an emptied run', () => {
  it('shows no write form for an emptied external run and nothing unread on an emptied planned one', () => {
    const source = parseListSource(HOST, { path: '/wp-json/wc/v3/products', after: { description: '<p>x</p>' } }, 'PUT', () => null);
    const list = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source, readContract });
    if (!list.ok) throw new Error(list.reason);
    const id = list.status.id;
    expect(ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! }).ok).toBe(true);
    ledger.recordListPage(id, { page: 1, items: [{ key: `${LIST}/1`, id: '1' }], bytes: 1 });
    ledger.finishList(id, (keys) => mintBulkContract(HOST, keys, 'PUT'));
    ledger.haltPreview(id, BULK_HALT_REASONS.expired);
    expect(ledger.getStatus(id)!.unread).toBeGreaterThan(0);
    expect(ledger.purgeIdleRuns(LATER())).toBe(1);
    expect(ledger.getStatus(id)).toMatchObject({ purged: true, phase: 'planned', unread: 0, writeForm: null });
  });

  it('names the deadline while a run of the family may write', () => {
    process.env['LYNOX_FEATURE_BULK_RETENTION'] = '1';
    const src = writtenLocalRun();
    const undo = plannedUndo(src);
    const ok = ledger.approve(undo, { checksum: ledger.computeChecksum(undo)! });
    if (!ok.ok) throw new Error(ok.reason);
    const expires = Date.parse(rawRun(undo)['expires_at'] as string);
    expect(ledger.undoDeadline(src)).toBe(new Date(expires + BULK_IDLE_RETENTION_MS).toISOString());
  });
});

describe('the planner of an emptied run, once the trail no longer names them', () => {
  const HELPER: RequestPrincipal = { kind: 'mandate', email: 'helper@example.invalid', mandateId: 'grant-1' };
  const OLD = '2020-01-01T00:00:00.000Z';
  /** A day past the time the trail keeps a row, counted from {@link OLD}. */
  const TRAIL_PAST = (): number => Date.parse(OLD) + AUDIT_RETENTION_MS + DAY;

  it('clears a delegated planner\'s address, grant and chat from every run of a family idle longer than the trail keeps a row', () => {
    const src = writtenLocalRun(HELPER);
    const undo = plannedUndo(src);
    db().prepare('UPDATE bulk_runs SET principal = ?, mandate_id = ? WHERE id = ?').run('mandate:helper@example.invalid', 'grant-1', undo);
    // The chat a run was planned in, as a run a sub-agent planned names it.
    db().prepare('UPDATE bulk_runs SET planning_thread_id = ? WHERE id IN (?, ?)').run('helper-chat', src, undo);
    backdate([src, undo], OLD);
    expect(ledger.purgeIdleRuns(Date.parse(OLD) + BULK_IDLE_RETENTION_MS + DAY)).toBe(2);
    expect(everyCell()).toContain('helper@example.invalid');
    ledger.purgeIdleRuns(TRAIL_PAST());
    for (const id of [src, undo]) expect(rawRun(id)).toMatchObject({ principal: BULK_PLANNER_CLEARED, mandate_id: null, created_by: null, planning_thread_id: null });
    for (const id of [src, undo]) expect(ledger.plannedIn(id)).toBeNull();
    expect(everyCell()).not.toContain('helper-chat');
    expect(everyCell()).not.toContain('helper@example.invalid');
    expect(everyCell()).not.toContain('grant-1');
    // Still a mandate's run, never the owner's: who planned it is gone, not turned into the owner.
    expect(isMandateTag(rawRun(src)['principal'] as string)).toBe(true);
  });

  it('keeps the address while the family\'s last activity is within the time the trail keeps a row', () => {
    const src = writtenLocalRun(HELPER);
    db().prepare('UPDATE bulk_runs SET planning_thread_id = ? WHERE id = ?').run('helper-chat', src);
    backdate([src], OLD);
    const now = TRAIL_PAST();
    expect(ledger.purgeIdleRuns(Date.parse(OLD) + BULK_IDLE_RETENTION_MS + DAY)).toBe(1);
    // A target of the run was taken back a day inside the trail's time before `now`.
    db().prepare('UPDATE bulk_targets SET undone_at = ? WHERE run_id = ?').run(new Date(now - AUDIT_RETENTION_MS + DAY).toISOString(), src);
    ledger.purgeIdleRuns(now);
    expect(rawRun(src)).toMatchObject({ principal: 'mandate:helper@example.invalid', mandate_id: 'grant-1', created_by: 't', planning_thread_id: 'helper-chat' });
  });

  it('leaves an owner\'s run of the same family as it is', () => {
    const src = writtenLocalRun(HELPER);
    const undo = plannedUndo(src);
    db().prepare('UPDATE bulk_runs SET principal = ?, mandate_id = NULL, created_by = ? WHERE id = ?').run('owner', 'owner-thread', undo);
    backdate([src, undo], OLD);
    ledger.purgeIdleRuns(TRAIL_PAST());
    expect(rawRun(src)).toMatchObject({ principal: BULK_PLANNER_CLEARED, mandate_id: null });
    expect(rawRun(undo)).toMatchObject({ principal: 'owner', mandate_id: null, created_by: 'owner-thread' });
  });

  it('leaves the owner\'s own run as it is', () => {
    const src = writtenLocalRun();
    backdate([src], OLD);
    ledger.purgeIdleRuns(TRAIL_PAST());
    expect(rawRun(src)).toMatchObject({ principal: 'owner', mandate_id: null, created_by: 't' });
  });

  it('leaves a family that was not emptied as it is, however old', () => {
    // Without a vault key nothing is emptied, so nothing of it is cleared either.
    const unkeyed = new EngineDb(join(dir, 'unkeyed.db'));
    try {
      const other = new BulkLedger(unkeyed, null);
      const id = other.recordDryRun({
        createdBy: 't', principal: HELPER, targetSystem: 'workspace', scope: 'mem',
        targets: [{ key: 'k0', before: { absent: false, value: 'v0' }, after: 'w0' }],
      }).id;
      unkeyed.getDb().prepare(`UPDATE bulk_runs SET phase = 'done', created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?`).run(id);
      expect(other.purgeIdleRuns(TRAIL_PAST())).toBe(0);
      expect(unkeyed.getDb().prepare('SELECT principal, mandate_id FROM bulk_runs WHERE id = ?').get(id)).toEqual({ principal: 'mandate:helper@example.invalid', mandate_id: 'grant-1' });
    } finally {
      unkeyed.close();
    }
  });

  it('clears under secure_delete, and leaves the connection\'s setting as it found it', () => {
    const src = writtenLocalRun(HELPER);
    backdate([src], OLD);
    expect(ledger.purgeIdleRuns(Date.parse(OLD) + BULK_IDLE_RETENTION_MS + DAY)).toBe(1);
    db().pragma('secure_delete = OFF');
    const inner = ledger as unknown as { clearPlanners: (now: number) => void };
    const original = inner.clearPlanners.bind(ledger);
    const during: number[] = [];
    const spy = vi.spyOn(inner, 'clearPlanners').mockImplementation((now) => {
      during.push(db().pragma('secure_delete', { simple: true }) as number);
      original(now);
    });
    try {
      ledger.purgeIdleRuns(TRAIL_PAST());
    } finally {
      spy.mockRestore();
    }
    expect(during).toEqual([1]);
    expect(rawRun(src)['principal']).toBe(BULK_PLANNER_CLEARED);
    expect(db().pragma('secure_delete', { simple: true })).toBe(0);
  });

  it('logs a family whose read fails by its root, clears the next, and tries it again on the next pass', () => {
    const first = writtenLocalRun(HELPER);
    const second = writtenLocalRun(HELPER);
    backdate([first, second], OLD);
    expect(ledger.purgeIdleRuns(Date.parse(OLD) + BULK_IDLE_RETENTION_MS + DAY)).toBe(2);
    const inner = ledger as unknown as { familyLastActivity: (root: string) => number | null };
    const original = inner.familyLastActivity.bind(ledger);
    let fail = true;
    const spy = vi.spyOn(inner, 'familyLastActivity').mockImplementation((root) => {
      if (fail && root === first) throw new TypeError('broken');
      return original(root);
    });
    const said = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      ledger.purgeIdleRuns(TRAIL_PAST());
      expect([rawRun(first)['principal'], rawRun(second)['principal']]).toEqual(['mandate:helper@example.invalid', BULK_PLANNER_CLEARED]);
      expect(said.mock.calls.map((c) => String(c[0])).join('')).toContain(`planner of the bulk run family ${first} failed`);
      fail = false;
      ledger.purgeIdleRuns(TRAIL_PAST());
      expect(rawRun(first)['principal']).toBe(BULK_PLANNER_CLEARED);
    } finally {
      spy.mockRestore();
      said.mockRestore();
    }
  });

  it('logs a run whose family root cannot be read, and clears the other families', () => {
    const first = writtenLocalRun(HELPER);
    const second = writtenLocalRun(HELPER);
    backdate([first, second], OLD);
    expect(ledger.purgeIdleRuns(Date.parse(OLD) + BULK_IDLE_RETENTION_MS + DAY)).toBe(2);
    const inner = ledger as unknown as { familyRoot: (runId: string) => string };
    const original = inner.familyRoot.bind(ledger);
    const spy = vi.spyOn(inner, 'familyRoot').mockImplementation((runId) => {
      if (runId === first) throw new TypeError('broken');
      return original(runId);
    });
    const said = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let log = '';
    try {
      ledger.purgeIdleRuns(TRAIL_PAST());
      log = said.mock.calls.map((c) => String(c[0])).join('');
    } finally {
      spy.mockRestore();
      said.mockRestore();
    }
    expect([rawRun(first)['principal'], rawRun(second)['principal']]).toEqual(['mandate:helper@example.invalid', BULK_PLANNER_CLEARED]);
    expect(log).toContain(`planner of the bulk run family ${first} failed`);
  });

  it('clears once: a second pass changes nothing', () => {
    const src = writtenLocalRun(HELPER);
    backdate([src], OLD);
    ledger.purgeIdleRuns(TRAIL_PAST());
    expect(rawRun(src)['principal']).toBe(BULK_PLANNER_CLEARED);
    const once = rawRun(src);
    ledger.purgeIdleRuns(TRAIL_PAST() + DAY);
    expect(rawRun(src)).toEqual(once);
  });
});
