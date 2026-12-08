import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { BulkLedger } from './bulk-ledger.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { mintBulkContract } from './bulk-external.js';
import { parseListSource } from './bulk-list.js';
import { judgeTemplate, normalizeJudgeRule } from './bulk-judge-rule.js';
import { foreignFieldRefusal, runBulkJudge, type BulkJudgeDeps } from './bulk-judge.js';
import type { CapabilityContract } from '../types/capability-contract.js';

// A verdict in the second envelope reads only the schema's fields (`foundOverBefore`); a field
// outside it refuses the target, as the call's own schema check does, never is dropped unseen.
const HOST = 'shop.example.com';
const rule = normalizeJudgeRule({ rule: 'Rewrite the note.', schema: { customer_note: { type: 'string', maxLength: 200 } } }, { idField: 'id' });

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-bulk-foreign-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
});
afterEach(() => {
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Judge the one target of a WooCommerce list run on `resource` with a model that answers `after`. */
async function judge(resource: string, after: Record<string, unknown>): Promise<{ change: string; error: string | undefined; after: unknown }> {
  const path = `/wp-json/wc/v3/${resource}`;
  const readContract: CapabilityContract = {
    version: 1, origin: 'reviewed', grantedTools: ['http_request'], httpMethods: ['GET'],
    hostPatterns: [HOST], pathPatterns: [path], paramConstraints: {},
  };
  const source = parseListSource(HOST, { path, after: judgeTemplate(rule) }, 'PUT', () => null);
  const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source, readContract, judge: rule });
  if (!out.ok) throw new Error(out.reason);
  const id = out.status.id;
  if (!ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! }).ok) throw new Error('list start');
  ledger.recordListPage(id, { page: 1, items: [{ key: `https://${HOST}${path}/1`, id: '1' }], bytes: 1 });
  ledger.finishList(id, (keys) => mintBulkContract(HOST, keys, 'PUT'));
  if (!ledger.resumePreview(id, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(id)!.hash, costCapUsd: 2 }).ok) throw new Error('reads');
  const [seq] = ledger.listUnread(id);
  if (seq === undefined) throw new Error('no target');
  expect(ledger.recordRead(id, seq, { before: { customer_note: 'alt', status: 'processing' } })).toBe(true);
  const call = (async () => ({ data: { keep: false, after }, inputTokens: 1, outputTokens: 1, costUsd: 0.001, modelId: 'claude-haiku-4-5' })) as unknown as BulkJudgeDeps['call'];
  await runBulkJudge(id, {
    ledger, call,
    resolveModel: (tier) => ({ tier, modelId: 'claude-haiku-4-5', client: {} as never }),
    gate: async () => ({ runId: 'g', blockedReason: null }),
    report: () => {}, bookSpend: () => undefined, settleSpend: () => {}, budgetAllows: () => true,
    scanSecret: () => null, maskVault: (t) => t,
  });
  const shown = ledger.getPreview(id).find((p) => p.seq === seq)!;
  return { change: shown.change, error: shown.error, after: shown.after };
}

describe('a second-envelope verdict with a field outside the schema refuses the target', () => {
  it('is planned in the second envelope', () => {
    expect(rule.verdict).toBe('envelope2');
  });

  it('refuses a field outside the schema holding a record as not a scalar', async () => {
    expect(await judge('products', { customer_note: 'neu', extra: { nested: true } })).toMatchObject({ change: 'invalid', error: 'field_not_scalar' });
  });

  it('refuses a field outside the schema that sets off an effect as that, before calling it invalid', () => {
    // A judged run lists only forms without such fields, so this reads the check itself.
    const order = `https://${HOST}/wp-json/wc/v3/orders/5`;
    expect(foreignFieldRefusal(order, { customer_note: 'neu', status: 'completed' }, rule)).toBe('effect_field');
    expect(foreignFieldRefusal(order, { customer_note: 'neu', status: { a: 1 } }, rule)).toBe('field_not_scalar');
    expect(foreignFieldRefusal(order, { customer_note: 'neu', note: 'x' }, rule)).toBe('verdict_invalid');
    expect(foreignFieldRefusal(order, { customer_note: 'neu', constructor: 'x' }, rule), 'a prototype name is no field of the schema').toBe('verdict_invalid');
    expect(foreignFieldRefusal(order, { customer_note: 'neu', Customer_Note: 'x' }, rule), 'a field name in other casing is another field').toBe('verdict_invalid');
    expect(foreignFieldRefusal(order, { customer_note: 'neu' }, rule)).toBeNull();
    expect(foreignFieldRefusal(order, {}, rule)).toBeNull();
  });

  it('refuses a plain scalar field outside the schema and writes nothing', async () => {
    const shown = await judge('products', { customer_note: 'neu', status: 'draft' });
    expect(shown).toMatchObject({ change: 'invalid', error: 'verdict_invalid' });
    expect(JSON.stringify(shown.after ?? null)).not.toContain('draft');
  });

  it('takes the same verdict without the foreign field (control)', async () => {
    expect(await judge('products', { customer_note: 'neu' })).toMatchObject({ change: 'update', error: null });
  });
});
