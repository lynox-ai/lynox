/**
 * A judged metafield run: the judge decides each product's metafields from the product's own texts
 * (its context), a value is written only where it stands there word for word, and only text
 * metafields are judged. Planned, read, judged, written and taken back against a store that answers
 * as Shopify does, under the run's stored contract and the real client.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn().mockResolvedValue([{ address: '23.227.38.65', family: 4 }]) },
}));

import dns from 'node:dns/promises';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type Anthropic from '@anthropic-ai/sdk';
import { setPinnedTransportForTests } from './network-guard.js';
import { EngineDb } from './engine-db.js';
import { BULK_HALT_REASONS, BulkLedger, type BulkRunForPreview } from './bulk-ledger.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { BulkHostBudget, externalClient, parseBulkContract, type ExternalClient } from './bulk-external.js';
import { listReadContract, parseListSource } from './bulk-list.js';
import { runBulkPreview, type BulkPreviewDeps } from './bulk-preview.js';
import { bulkWriterFor, runBulkEffect } from './bulk-apply.js';
import { bulkRunContract, externalRunWriter } from './bulk-external-writer.js';
import { SHOPIFY_CONSENT_VERSION } from './oauth-presets.js';
import { BulkSourceError } from './bulk-plan.js';
import {
  SHOPIFY_CONTEXT_FIELDS, contextFieldsOfListForm, judgeModelView, judgeTemplate, judgesMetafieldsOfListForm, normalizeJudgeRule, type JudgeRule,
} from './bulk-judge-rule.js';
import { judgeRefusalDetail, runBulkJudge, type BulkJudgeDeps } from './bulk-judge.js';
import { SchemaValueError } from './llm-helper.js';
import type { callForStructuredJson } from './llm-helper.js';
import { SHOPIFY_METAFIELD_JUDGE_TYPES, SHOPIFY_METAFIELD_READ_DOCUMENTS, SHOPIFY_METAFIELD_VALUE_READ_DOCUMENTS, type ShopifyWrite } from './shopify-graphql.js';
import { shopifyMetafieldTargetIo } from './bulk-shopify.js';
import { createToolContext } from './tool-context.js';
import { mintStorePass } from './store-pass.js';
import { withShopifyRead, type ListQueryConstraints, type ShopifyReadPhase } from '../tools/permission-guard.js';

const HOST = 'acme.myshopify.com';
const product = (n: number): string => `gid://shopify/Product/${String(n)}`;
const scan = (): null => null;
const digest = (c: string): string => c.repeat(64);
const MATERIAL = 'metafield:custom.material';
const CARE = 'metafield:custom.care';

interface Product { title: string; tags: string[]; metafields: Map<string, { value: string; digest: string }> }
interface Store {
  products: Map<number, Product>;
  definitions: Map<string, unknown[]>;
  requests: { query: string; variables: Record<string, unknown> }[];
}
let s: Store;

const digestOf = (value: string): string => createHash('sha256').update(value).digest('hex');
const definition = (key: string, type: string): unknown => ({ namespace: 'custom', key, ownerType: 'PRODUCT', type: { name: type } });

/**
 * Product 10's tags say it is wool and is washed cold, and it holds an old material; product 20's
 * say it is linen and nothing about its care, and it holds no metafield; product 30's say neither.
 * Tags, not the description: a formatted text is no source for a literal field (`bulk-literal.ts`).
 */
function fill(careType = 'multi_line_text_field'): void {
  s.products.set(10, { title: 'Blue scarf', tags: ['Wool', 'Wash cold'], metafields: new Map([['material', { value: 'Cotton', digest: digest('a') }]]) });
  s.products.set(20, { title: 'Grey scarf', tags: ['Linen'], metafields: new Map() });
  s.products.set(30, { title: 'Red scarf', tags: ['winter'], metafields: new Map() });
  s.definitions.set('material', [definition('material', 'single_line_text_field')]);
  s.definitions.set('care', [definition('care', careType)]);
}

function serve(): () => void {
  vi.mocked(dns.lookup).mockResolvedValue([{ address: '23.227.38.65', family: 4 }] as unknown as Awaited<ReturnType<typeof dns.lookup>>);
  return setPinnedTransportForTests(async (req) => {
    const body = JSON.parse(req.body?.toString('utf8') ?? '{}') as { query?: string; variables?: Record<string, unknown> };
    const query = body.query ?? '';
    const variables = body.variables ?? {};
    s.requests.push({ query, variables });
    if (query.startsWith('mutation')) {
      return new Response(JSON.stringify({ data: query.includes('metafieldsDelete') ? remove(variables) : set(variables) }), { status: 200 });
    }
    if (query.includes('metafieldDefinitions')) {
      return new Response(JSON.stringify({ data: { metafieldDefinitions: { nodes: s.definitions.get(variables['k'] as string) ?? [] } } }), { status: 200 });
    }
    if (typeof variables['q'] === 'string') {
      const afterId = Number(/^id:>(\d+)$/.exec(variables['q'])![1]);
      const ids = [...s.products.keys()].filter((id) => id > afterId).sort((a, b) => a - b).slice(0, variables['n'] as number);
      return new Response(JSON.stringify({ data: { products: { nodes: ids.map((id) => ({ id: product(id) })) } } }), { status: 200 });
    }
    const id = variables['id'] as string;
    const p = s.products.get(Number(id.slice(id.lastIndexOf('/') + 1)));
    if (p === undefined) return new Response(JSON.stringify({ data: { product: null } }), { status: 200 });
    const answer: Record<string, unknown> = {
      id, title: p.title, descriptionHtml: `<p>${p.title}, <b>soft</b>.</p>`, productType: 'Scarf', vendor: 'Acme', tags: p.tags,
      seo: { title: null, description: null },
    };
    for (const [name, key] of Object.entries(variables)) {
      if (!/^k\d+$/.test(name)) continue;
      const m = p.metafields.get(key as string);
      answer[`m${name.slice(1)}`] = m === undefined ? null : { key, value: m.value, compareDigest: m.digest };
    }
    return new Response(JSON.stringify({ data: { product: answer } }), { status: 200 });
  });
}

const productOf = (gid: string): Product => s.products.get(Number(gid.slice(gid.lastIndexOf('/') + 1)))!;
const indices = (variables: Record<string, unknown>): string[] => Object.keys(variables).filter((n) => /^k\d+$/.test(n)).map((n) => n.slice(1));

function set(variables: Record<string, unknown>): unknown {
  const p = productOf(variables['o'] as string);
  for (const i of indices(variables)) {
    const now = p.metafields.get(variables[`k${i}`] as string);
    const d = variables[`d${i}`];
    if (now !== undefined && d !== now.digest) return { metafieldsSet: { metafields: [], userErrors: [{ field: ['metafields', '0'], message: 'stale', code: 'STALE_OBJECT' }] } };
    if (now === undefined && d !== null) return { metafieldsSet: { metafields: [], userErrors: [{ field: ['metafields', '0'], message: 'digest', code: 'INVALID_COMPARE_DIGEST' }] } };
  }
  const written = indices(variables).map((i) => {
    const key = variables[`k${i}`] as string;
    const value = variables[`v${i}`] as string;
    p.metafields.set(key, { value, digest: digestOf(value) });
    return { key, value, compareDigest: digestOf(value) };
  });
  return { metafieldsSet: { metafields: written, userErrors: [] } };
}

function remove(variables: Record<string, unknown>): unknown {
  const p = productOf(variables['o'] as string);
  const deleted = indices(variables).map((i) => {
    const key = variables[`k${i}`] as string;
    return p.metafields.delete(key) ? { ownerId: variables['o'], namespace: 'custom', key } : null;
  });
  return { metafieldsDelete: { deletedMetafields: deleted, userErrors: [] } };
}

function client(contract: NonNullable<ReturnType<typeof parseBulkContract>>): ExternalClient {
  return externalClient({
    contract,
    hostPolicy: createToolContext({}),
    ackHosts: undefined,
    attach: async (_u, headers, _m, out) => {
      headers['X-Shopify-Access-Token'] = 'fixture';
      if (out !== undefined) out.pass = mintStorePass(`https://${HOST}`, 'X-Shopify-Access-Token', 'fixture');
      return { id: 'fixture', grantId: 'grant-1' };
    },
    rateLimit: () => null,
    rateLimitFreesInMs: () => 100,
    scan,
    connectedAccount: () => true,
    recordRead: null,
  });
}

const workerClientFor = (run: BulkRunForPreview, _listQuery?: ListQueryConstraints, shopifyRead?: ShopifyReadPhase): ExternalClient | null => {
  const stored = parseBulkContract(run.contractJson);
  if (!stored) return null;
  return client(shopifyRead === undefined ? stored : withShopifyRead(stored, HOST, shopifyRead));
};

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;
let restore: () => void;

const deps = (): BulkPreviewDeps =>
  ({ ledger, clientFor: workerClientFor, budget: new BulkHostBudget(100_000, 0), sleep: async () => {}, shopifyEnabled: () => true });

const OPTS = { idField: 'id', contextFields: contextFieldsOfListForm('shopify_metafields'), metafields: judgesMetafieldsOfListForm('shopify_metafields') };
const RULE = {
  rule: 'Take the material and the care from the description.',
  schema: { [MATERIAL]: { type: 'string', maxLength: 50 }, [CARE]: { type: 'string', maxLength: 200 } },
  context: ['tags', 'title'],
  literal: [MATERIAL, CARE],
};
const judgeOf = (over: Record<string, unknown> = {}): JudgeRule => normalizeJudgeRule({ ...RULE, ...over }, OPTS);

/** Planned and its list read: the run waits for the owner's start of its judge. */
async function listed(judge: JudgeRule = judgeOf()): Promise<string> {
  const src = parseListSource(HOST, { form: 'shopify_metafields', after: judgeTemplate(judge) }, 'PATCH', scan, { judged: true });
  const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source: src, readContract: listReadContract(HOST, src), judge });
  if (!out.ok) throw new Error(out.reason);
  const id = out.status.id;
  if (!ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! }).ok) throw new Error('list start');
  return id;
}

/** Judge deps over a stub model call that answers `answer(material key's product title)`. */
function judgeDeps(id: string, answer: (record: Record<string, unknown>) => Record<string, unknown>): { deps: BulkJudgeDeps; calls: { schema: unknown; user: string; system: string }[] } {
  const calls: { schema: unknown; user: string; system: string }[] = [];
  const call = (async (opts: Parameters<typeof callForStructuredJson>[0]) => {
    calls.push({ schema: opts.schema, user: opts.user, system: opts.system ?? '' });
    const record = JSON.parse(opts.user.split('\n')[2]!) as Record<string, unknown>;
    return { data: { keep: false, after: answer(record) }, inputTokens: 100, outputTokens: 10, costUsd: 0.01, modelId: 'claude-haiku-4-5' };
  }) as unknown as typeof callForStructuredJson;
  return {
    calls,
    deps: {
      ledger,
      readTargets: () => runBulkPreview(id, deps()),
      resolveModel: (tier) => ({ tier, modelId: 'claude-haiku-4-5', client: {} as Anthropic }),
      gate: async () => ({ runId: 'gate', blockedReason: null }),
      report: () => {},
      bookSpend: () => undefined, settleSpend: () => {},
      budgetAllows: () => true,
      scanSecret: () => null,
      maskVault: (t) => t,
      call,
    },
  };
}

/** The model's answer: wool and cold wash for every product, whatever it says. */
const everywhere = (): Record<string, unknown> => ({ material: 'Wool', care: 'Wash cold' });

/** Listed, started and judged with `answer`. */
async function judged(answer: (record: Record<string, unknown>) => Record<string, unknown> = everywhere): Promise<{ id: string; calls: { schema: unknown; user: string; system: string }[] }> {
  const id = await listed();
  expect((await runBulkPreview(id, deps())).status).toBe('done');
  const started = ledger.resumePreview(id, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(id)!.hash, costCapUsd: 1 });
  if (!started.ok) throw new Error(started.reason);
  const h = judgeDeps(id, answer);
  await runBulkJudge(id, h.deps);
  return { id, calls: h.calls };
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-shopify-metafields-judge-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb);
  s = { products: new Map(), definitions: new Map(), requests: [] };
  restore = serve();
  vi.stubEnv('LYNOX_FEATURE_SHOPIFY_BULK_READ', '1');
});
afterEach(() => {
  restore();
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('planning a judge on metafields', () => {
  it('takes text metafields, each literal, with a context of the product\'s texts, and plans them as the null template', () => {
    const rule = judgeOf();
    expect(Object.keys(rule.schema.properties)).toEqual([MATERIAL, CARE]);
    expect(rule.literal).toEqual([MATERIAL, CARE]);
    expect(rule.context).toEqual(['tags', 'title']);
    const src = parseListSource(HOST, { form: 'shopify_metafields', after: judgeTemplate(rule) }, 'PATCH', scan, { judged: true });
    expect(src.after).toEqual({ [MATERIAL]: null, [CARE]: null });
  });

  it('reads the same context names as the product form', () => {
    expect(contextFieldsOfListForm('shopify_metafields')).toEqual(SHOPIFY_CONTEXT_FIELDS);
  });

  it.each([
    ['a field that is not a metafield', { schema: { material: { type: 'string', maxLength: 50 } }, literal: ['material'] }, /named metafield:custom\.<key>/],
    ['a metafield of another namespace', { schema: { 'metafield:shop.material': { type: 'string', maxLength: 50 } }, literal: ['metafield:shop.material'] }, /named metafield:custom\.<key>/],
    ['a number', { schema: { [MATERIAL]: { type: 'number' } }, literal: undefined }, /must be type "string": a judged metafield is written as text/],
    ['true/false', { schema: { [MATERIAL]: { type: 'boolean' } }, literal: undefined }, /must be type "string"/],
    ['a field left out of literal', { literal: [MATERIAL] }, /judge\.literal must name every metafield judge\.schema decides, "metafield:custom\.care"/],
    ['no literal at all', { literal: undefined }, /judge\.literal must name every metafield/],
    ['no context', { context: undefined }, /judge\.literal needs judge\.context/],
    ['a context name that is also a key', { schema: { 'metafield:custom.title': { type: 'string', maxLength: 50 } }, literal: ['metafield:custom.title'] }, /judge\.context names title, which is also the key of a metafield/],
    ['a key the answer cannot hold', { schema: { 'metafield:custom.constructor': { type: 'string', maxLength: 50 } }, literal: ['metafield:custom.constructor'] }, /key must not be __proto__, constructor or prototype/],
    ['more metafields than one write holds', {
      schema: Object.fromEntries(['a1', 'a2', 'a3', 'a4', 'a5', 'a6'].map((k) => [`metafield:custom.${k}`, { type: 'string', maxLength: 10 }])),
      literal: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'].map((k) => `metafield:custom.${k}`),
    }, /at most 5 metafields/],
  ])('refuses %s', (_what, over, message) => {
    expect(() => judgeOf(over)).toThrow(message);
  });

  it('refuses the null template without a judge, and fixed values with one (twins)', () => {
    expect(() => parseListSource(HOST, { form: 'shopify_metafields', after: { [MATERIAL]: null } }, 'PATCH', scan)).toThrow(BulkSourceError);
    expect(() => parseListSource(HOST, { form: 'shopify_metafields', after: { [MATERIAL]: 'Wool' } }, 'PATCH', scan, { judged: true })).toThrow(BulkSourceError);
    expect(parseListSource(HOST, { form: 'shopify_metafields', after: { [MATERIAL]: 'Wool' } }, 'PATCH', scan).after).toEqual({ [MATERIAL]: 'Wool' });
  });

  it('refuses the stored rule at the start once it no longer holds, as planning would', async () => {
    fill();
    // A rule stored without its literal fields: planning refuses it, so the start does too.
    const loose: JudgeRule = { ...judgeOf() };
    delete loose.literal;
    const id = await listed(loose);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    const started = ledger.resumePreview(id, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(id)!.hash, costCapUsd: 1 });
    expect(started).toMatchObject({ ok: false, reason: 'rule_refused' });
    expect((started as { message: string }).message).toMatch(/judge\.literal must name every metafield/);
  });
});

describe('reading a judged metafield run', () => {
  it('reads every product\'s texts with its metafields, and stores them as its context beside the before-image', async () => {
    fill();
    const id = await listed();
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.resumePreview(id, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(id)!.hash, costCapUsd: 1 }).ok).toBe(true);
    await runBulkPreview(id, deps());
    const reads = s.requests.filter((r) => r.query.includes('metafield(namespace'));
    expect(reads.length).toBe(3);
    for (const r of reads) expect(SHOPIFY_METAFIELD_READ_DOCUMENTS).toContain(r.query);
    const first = ledger.loadJudgeTarget(id, ledger.listUnjudged(id)[0]!)!;
    expect(first.context).toEqual({ tags: ['Wool', 'Wash cold'], title: 'Blue scarf' });
    expect(first.before).toMatchObject({ absent: false, value: { [MATERIAL]: 'Cotton', [CARE]: null } });
  });

  it('reads no product\'s texts in the fixed form, and stores no context there (twin)', async () => {
    // Only the metafields, the title and the handle are read: not the document of a judged run.
    fill();
    const src = parseListSource(HOST, { form: 'shopify_metafields', after: { [MATERIAL]: 'Wool' } }, 'PATCH', scan);
    const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source: src, readContract: listReadContract(HOST, src) });
    if (!out.ok) throw new Error(out.reason);
    const id = out.status.id;
    expect(ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! }).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.resumePreview(id).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.getStatus(id)).toMatchObject({ phase: 'previewed', haltReason: null });
    const reads = s.requests.filter((r) => r.query.includes('metafield(namespace'));
    expect(reads.length).toBe(3);
    for (const r of reads) {
      expect(SHOPIFY_METAFIELD_VALUE_READ_DOCUMENTS).toContain(r.query);
      expect(r.query).not.toContain('descriptionHtml');
    }
    const row = engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = ? AND context IS NOT NULL').get(id) as { n: number };
    expect(row.n).toBe(0);
  });

  it(`halts for good before the list is read when a judged metafield is not text (${SHOPIFY_METAFIELD_JUDGE_TYPES.join(', ')} only)`, async () => {
    fill('date');
    const id = await listed();
    const out = await runBulkPreview(id, deps());
    expect(out.status).toBe('halted');
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.metafieldJudgeType);
    expect(ledger.metafieldTypesOf(id)).toBeNull();
    expect(s.requests.every((r) => r.query.includes('metafieldDefinitions'))).toBe(true);
    // Final: going on meets the same field, even with the list's own checksum.
    expect(ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! })).toEqual({ ok: false, reason: 'wrong_phase' });
  });

  it('binds and reads on when every judged metafield is text (twin)', async () => {
    fill('multi_line_text_field');
    const id = await listed();
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(ledger.metafieldTypesOf(id)).toEqual({ care: 'multi_line_text_field', material: 'single_line_text_field' });
    expect(ledger.getStatus(id)!.haltReason).not.toBe(BULK_HALT_REASONS.metafieldJudgeType);
  });

  it('refuses to approve a judged run whose stored binding is not all text, and approves it once the binding is text again', async () => {
    fill();
    const { id } = await judged();
    const types = (): unknown => (engineDb.getDb().prepare('SELECT metafield_types FROM bulk_runs WHERE id = ?').get(id) as { metafield_types: string }).metafield_types;
    const bound = types();
    const setTypes = (v: unknown): void => { engineDb.getDb().prepare('UPDATE bulk_runs SET metafield_types = ? WHERE id = ?').run(v, id); };
    // The stored form of a binding (`canonicalMetafieldBindings`), so the run reads it as bound, to a date.
    setTypes(JSON.stringify([{ namespace: 'custom', key: 'care', type: 'date' }, { namespace: 'custom', key: 'material', type: 'single_line_text_field' }]));
    expect(ledger.metafieldTypesOf(id)).toEqual({ care: 'date', material: 'single_line_text_field' });
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toEqual({ ok: false, reason: 'wrong_phase' });
    setTypes(bound);
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
  });

  it('stores no binding of another type for a judged run, and one of text only (twin)', async () => {
    fill();
    const id = await listed();
    expect(ledger.bindMetafieldTypes(id, [{ namespace: 'custom', key: 'care', type: 'date' }, { namespace: 'custom', key: 'material', type: 'single_line_text_field' }])).toBe(false);
    expect(ledger.metafieldTypesOf(id)).toBeNull();
    expect(ledger.bindMetafieldTypes(id, [{ namespace: 'custom', key: 'care', type: 'multi_line_text_field' }, { namespace: 'custom', key: 'material', type: 'single_line_text_field' }])).toBe(true);
  });
});

describe('judging metafields', () => {
  it('shows the model each metafield by its key, in the schema, the record and the literal sentence, and reads its verdict back under the field', async () => {
    fill();
    const { id, calls } = await judged();
    expect(calls).toHaveLength(3);
    const after = (calls[0]!.schema as { properties: { after: { properties: Record<string, unknown> } } }).properties.after.properties;
    expect(Object.keys(after).sort()).toEqual(['care', 'material']);
    expect(JSON.parse(calls[0]!.user.split('\n')[2]!)).toEqual({ care: null, material: 'Cotton' });
    expect(calls[0]!.user).not.toContain('metafield:custom');
    expect(calls[0]!.system).not.toContain('metafield:custom');
    expect(calls[0]!.system).toContain('"material"');
    const rows = engineDb.getDb().prepare('SELECT seq, change FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id) as { seq: number; change: string }[];
    // 10: both found. 20: neither stands in its tags (linen, no care). 30: nothing found.
    expect(rows.map((r) => r.change)).toEqual(['update', 'unchanged', 'unchanged']);
  });

  it('writes a value only where the product\'s own texts hold it word for word', async () => {
    fill();
    const { id } = await judged();
    const planned = engineDb.getDb().prepare('SELECT after_planned FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id) as { after_planned: string }[];
    const afters = planned.map((r) => JSON.parse(engineDb.dec(r.after_planned)) as Record<string, unknown>);
    // 10: both found. 20: the material is not wool there, and nothing says its care: neither written,
    // the care stays empty. 30: nothing found, so nothing changes.
    expect(afters[0]).toEqual({ [MATERIAL]: 'Wool', [CARE]: 'Wash cold' });
    expect(afters[1]).toEqual({ [MATERIAL]: null, [CARE]: null });
    expect(afters[2]).toEqual({ [MATERIAL]: null, [CARE]: null });
  });

  it('counts a product the judge found nothing for as unchanged, not as a change', async () => {
    fill();
    const { id } = await judged((record) => (record['material'] === null ? {} : { material: 'Wool' }));
    expect(ledger.getStatus(id)!.changes).toMatchObject({ update: 1, unchanged: 2 });
  });

  it('keeps the numbers of the product\'s texts it read as context as read, and never a digest\'s digits', async () => {
    fill();
    // 30 stands in the tags only: neither the title nor a metafield holds it. The digest is all
    // sevens, a number the product states nowhere.
    s.products.set(10, { title: 'Blue scarf', tags: ['Wool', 'Wash at 30 °C'], metafields: new Map([['material', { value: 'Cotton', digest: digest('7') }]]) });
    const { id } = await judged();
    const [first] = engineDb.getDb().prepare('SELECT source_numbers FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id) as { source_numbers: string | null }[];
    const kept = JSON.parse(engineDb.dec(first!.source_numbers!)) as string[];
    expect(kept.filter((k) => k.startsWith('30|'))).not.toEqual([]);
    expect(kept.filter((k) => k.startsWith('7'))).toEqual([]);
  });
});

describe('writing a judged metafield run, and taking it back', () => {
  const apply = (id: string, effect: 'bulk_apply' | 'bulk_undo' = 'bulk_apply'): Promise<{ status: string }> => runBulkEffect(id, effect, {
    ledger, trailFor: () => null, shopifyGrantOf: () => ({ consent_version: SHOPIFY_CONSENT_VERSION, asked_scope: ['read_products', 'write_products'], granted_scope: ['read_products', 'write_products'] }),
    writerFor: (run) => bulkWriterFor(run, null, (r) => externalRunWriter(r, ledger, (rr, _q, _r, shopifyApply) => {
      const stored = rr.contractJson === null ? null : parseBulkContract(rr.contractJson);
      const granted = stored === null ? null : bulkRunContract(stored, rr.targetSystem, { shopifyApply });
      return granted === null ? null : client(granted);
    })),
  });
  const sets = (): Record<string, unknown>[] => s.requests.filter((r) => r.query.includes('metafieldsSet')).map((r) => r.variables);
  const stored = (n: number): Record<string, string> => Object.fromEntries([...s.products.get(n)!.metafields].map(([k, m]) => [k, m.value]));

  /** Judged so that product 10 gets its material and its care, and product 20 its material only. */
  async function written(): Promise<string> {
    fill();
    const { id } = await judged((record) => (record['material'] === 'Cotton' ? { material: 'Wool', care: 'Wash cold' } : { material: 'Linen' }));
    s.requests.length = 0;
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    expect((await apply(id)).status).not.toBe('refused');
    expect(ledger.confirmProbe(id)).toEqual({ ok: true });
    expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 2 })).toMatchObject({ ok: true });
    await apply(id);
    return id;
  }

  it('sets only the fields it found, and sends no field the judge left empty', async () => {
    const id = await written();
    expect(ledger.getStatus(id)).toMatchObject({ applied: 2, failed: 0, haltReason: null });
    expect(stored(10)).toEqual({ material: 'Wool', care: 'Wash cold' });
    expect(stored(20)).toEqual({ material: 'Linen' });
    expect(stored(30)).toEqual({});
    const toTwenty = sets().filter((v) => v['o'] === product(20));
    expect(toTwenty).toEqual([{ o: product(20), k0: 'material', t0: 'single_line_text_field', v0: 'Linen', d0: null }]);
    expect(sets().every((v) => v['o'] !== product(30))).toBe(true);
  });

  it('takes back what it wrote, and leaves the field it never sent alone', async () => {
    const id = await written();
    const undo = ledger.planUndo(id);
    if (!undo.ok) throw new Error(undo.reason);
    expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! })).toMatchObject({ ok: true });
    await apply(undo.status.id, 'bulk_undo');
    expect(stored(10)).toEqual({ material: 'Cotton' });
    expect(stored(20)).toEqual({});
  });

  it('reads no product texts in its apply or its undo: only the metafields, the title and the handle', async () => {
    const id = await written();
    const undo = ledger.planUndo(id);
    if (!undo.ok) throw new Error(undo.reason);
    expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! })).toMatchObject({ ok: true });
    await apply(undo.status.id, 'bulk_undo');
    const reads = s.requests.filter((r) => r.query.includes('metafield(namespace'));
    expect(reads.length).toBeGreaterThan(0);
    for (const r of reads) expect(SHOPIFY_METAFIELD_VALUE_READ_DOCUMENTS).toContain(r.query);
  });
});

describe('the model\'s view of a rule', () => {
  it('names a refused answer\'s field by its metafield, and none for a key the rule does not decide', () => {
    const view = judgeModelView(judgeOf());
    const refused = new SchemaValueError('long', 'after.material', 'longer than 50 characters', { kind: 'maxLength', limit: 50 });
    expect(judgeRefusalDetail(refused, view.rule, view.fieldOf)).toEqual({ field: MATERIAL, kind: 'maxLength', limit: 50 });
    expect(judgeRefusalDetail(new SchemaValueError('x', 'after.colour', 'x', { kind: 'maxLength', limit: 1 }), view.rule, view.fieldOf)).toBeUndefined();
  });

  it('is the rule itself for a rule that decides no metafield', () => {
    const rule = normalizeJudgeRule({ rule: 'r', schema: { title: { type: 'string', maxLength: 20 } } });
    const view = judgeModelView(rule);
    expect(view.rule).toBe(rule);
    expect(view.fromModel({ title: 'x' })).toEqual({ title: 'x' });
  });

  it('renames F and its literal fields to their keys, and back; a name it does not know stays as it came', () => {
    const view = judgeModelView(judgeOf());
    expect(Object.keys(view.rule.schema.properties)).toEqual(['material', 'care']);
    expect(view.rule.literal).toEqual(['material', 'care']);
    expect(view.toModel({ [MATERIAL]: 'a', [CARE]: null })).toEqual({ material: 'a', care: null });
    expect(view.fromModel({ material: 'b', colour: 'c' })).toEqual({ [MATERIAL]: 'b', colour: 'c' });
    expect(view.fieldOf('care')).toBe(CARE);
    expect(view.fieldOf(CARE)).toBeNull();
  });
});

describe('the metafield writer\'s grant, with a field the judge left empty', () => {
  const GID = product(10);
  const TYPES = { material: 'single_line_text_field', care: 'multi_line_text_field' };
  /** A client over one product holding `held`; it records every write the writer sends. */
  function io(held: Record<string, string>, writes: readonly ShopifyWrite[]): { io: ReturnType<typeof shopifyMetafieldTargetIo>; sent: ShopifyWrite[] } {
    const sent: ShopifyWrite[] = [];
    const fake = {
      graphqlRead: async (_url: string, read: { form: string; key?: string }) => {
        if (read.form === 'shopify_metafield_definition') return { kind: 'ok', value: { metafieldDefinitions: { nodes: [definition(read.key!, TYPES[read.key as keyof typeof TYPES])] } } };
        const answer: Record<string, unknown> = { id: GID, title: 'Blue scarf' };
        ['care', 'material'].forEach((key, i) => {
          answer[`m${String(i)}`] = held[key] === undefined ? null : { key, value: held[key], compareDigest: digestOf(held[key]!) };
        });
        return { kind: 'ok', value: { product: answer } };
      },
      graphqlWrite: async (_url: string, write: ShopifyWrite) => {
        sent.push(write);
        if (write.form === 'shopify_product_metafields' && write.op === 'delete') {
          return { kind: 'ok', value: { metafieldsDelete: { deletedMetafields: Object.keys(write.after).map((f) => ({ ownerId: GID, namespace: 'custom', key: f.slice('metafield:custom.'.length) })), userErrors: [] } } };
        }
        return { kind: 'ok', value: { metafieldsSet: { metafields: [], userErrors: [] } } };
      },
    } as unknown as ExternalClient;
    return { io: shopifyMetafieldTargetIo(fake, `https://${HOST}/admin/api/graphql.json`, { writes, fields: [CARE, MATERIAL], types: TYPES }), sent };
  }
  const setMaterial: ShopifyWrite = { form: 'shopify_product_metafields', op: 'set', gid: GID, after: { [MATERIAL]: 'Wool' }, types: { [MATERIAL]: TYPES.material }, digests: { [MATERIAL]: null } };

  it('sends the set alone when the empty field is in no write of the grant', async () => {
    const h = io({}, [setMaterial]);
    expect((await h.io.write(GID, { [MATERIAL]: 'Wool', [CARE]: null }, undefined, undefined)).kind).toBe('ok');
    expect(h.sent).toEqual([setMaterial]);
  });

  it('refuses a field outside the grant that holds a value, and sends nothing', async () => {
    const h = io({}, [setMaterial]);
    expect((await h.io.write(GID, { [MATERIAL]: 'Wool', [CARE]: 'Wash cold' }, undefined, undefined)).kind).toBe('not_granted');
    expect(h.sent).toEqual([]);
  });

  it('refuses an empty field the grant sets to a value, and sends nothing', async () => {
    const setBoth: ShopifyWrite = { ...setMaterial, after: { [MATERIAL]: 'Wool', [CARE]: 'Wash cold' }, types: TYPES, digests: { [MATERIAL]: null, [CARE]: null } } as ShopifyWrite;
    const h = io({}, [setBoth]);
    expect((await h.io.write(GID, { [MATERIAL]: 'Wool', [CARE]: null }, undefined, undefined)).kind).toBe('not_granted');
    expect(h.sent).toEqual([]);
  });

  it('still removes a field the grant removes: a fixed undo\'s null is a removal, never left out', async () => {
    const removal: ShopifyWrite = { form: 'shopify_product_metafields', op: 'delete', gid: GID, after: { [CARE]: null }, digests: { [CARE]: digestOf('Wash cold') } };
    const h = io({ care: 'Wash cold' }, [removal]);
    expect((await h.io.read(GID)).kind).toBe('ok');
    expect((await h.io.write(GID, { [CARE]: null }, undefined, undefined)).kind).toBe('ok');
    expect(h.sent).toEqual([removal]);
  });
});
