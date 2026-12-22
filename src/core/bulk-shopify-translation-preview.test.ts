/**
 * A translation run's preview against a store that answers in the shape documented for Shopify
 * (measured against a dev store 2026-12-15): the product list, the store's locales, then each product read once per
 * text the run writes, in the run's locale — under the run's stored contract, the in-memory copies
 * that grant each exact body, and the real client. Its apply and undo then write only where a
 * confirmed customer text covers translations. The tests that write name the version in its list
 * themselves, so a run's writes do not hang on that text's wording; the real version is held in
 * shopify-translation-form.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The customer texts that cover writing translations. Here a test names its own, to drive a
// run's writes against the store as documented whatever the engine's text says.
const consent = vi.hoisted(() => ({ versions: [] as string[] }));
vi.mock('./oauth-presets.js', async (original) => ({
  ...await original<typeof import('./oauth-presets.js')>(),
  SHOPIFY_TRANSLATION_CONSENT_VERSIONS: consent.versions,
}));

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn().mockResolvedValue([{ address: '23.227.38.65', family: 4 }] ) },
}));

import dns from 'node:dns/promises';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setPinnedTransportForTests } from './network-guard.js';
import { EngineDb } from './engine-db.js';
import { BULK_HALT_REASONS, BulkLedger, type BulkRunForPreview } from './bulk-ledger.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { BulkHostBudget, externalClient, parseBulkContract, type ExternalClient } from './bulk-external.js';
import { listReadContract, SHOPIFY_TRANSLATION_LIST_FORM, type BulkListSource } from './bulk-list.js';
import { runBulkPreview, type BulkPreviewDeps } from './bulk-preview.js';
import { TRANSLATION_CONTEXT_FIELDS, contextFieldsOfListForm, judgeTemplate, normalizeJudgeRule } from './bulk-judge-rule.js';
import { runBulkJudge } from './bulk-judge.js';
import type { callForStructuredJson } from './llm-helper.js';
import type Anthropic from '@anthropic-ai/sdk';
import { bulkWriterFor, runBulkEffect } from './bulk-apply.js';
import { bulkRunContract, externalRunWriter } from './bulk-external-writer.js';
import { SHOPIFY_CONSENT_VERSION } from './oauth-presets.js';
import { createToolContext } from './tool-context.js';
import { mintStorePass } from './store-pass.js';
import { withShopifyRead, type ListQueryConstraints, type ShopifyReadPhase } from '../tools/permission-guard.js';

const HOST = 'acme.myshopify.com';
const product = (n: number): string => `gid://shopify/Product/${String(n)}`;
const scan = (): null => null;
const digest = (c: string): string => c.repeat(64);

interface Store {
  /** Product number → its texts (key → value and digest) and its translations (locale → key → value, outdated). */
  products: Map<number, { content: Record<string, { value: string; digest: string }>; translations: Record<string, Record<string, { value: string; outdated: boolean }>> }>;
  locales: { locale: string; primary: boolean; published: boolean }[];
  requests: { query: string; variables: Record<string, unknown> }[];
  /** An answer of the store's own to one request, in place of the usual one; null for the usual one. */
  answer?: (query: string) => Response | null;
  /** Someone else's change to the store, made just before it takes the next write. */
  beforeMutation?: () => void;
  /** How the store keeps a text it takes, where it does not keep it byte for byte. */
  storedAs?: (value: string) => string;
}
let s: Store;

function fill(): void {
  s.products.set(10, {
    content: { title: { value: 'Huile d’olive', digest: digest('a') }, meta_title: { value: 'Olivenöl', digest: digest('b') } },
    translations: { fr: { title: { value: 'Ancien titre', outdated: true } } },
  });
  // A German text the planned translations stand to in length (`translationRefusal` checks each against it).
  s.products.set(20, { content: { title: { value: 'Olivenseife', digest: digest('c') } }, translations: {} });
  s.locales = [{ locale: 'de', primary: true, published: true }, { locale: 'fr', primary: false, published: true }, { locale: 'it', primary: false, published: false }];
}

function serve(): () => void {
  vi.mocked(dns.lookup).mockResolvedValue([{ address: '23.227.38.65', family: 4 }] as unknown as Awaited<ReturnType<typeof dns.lookup>>);
  return setPinnedTransportForTests(async (req) => {
    const body = JSON.parse(req.body?.toString('utf8') ?? '{}') as { query?: string; variables?: Record<string, unknown> };
    const query = body.query ?? '';
    const variables = body.variables ?? {};
    s.requests.push({ query, variables });
    const own = s.answer?.(query) ?? null;
    if (own !== null) return own;
    const ok = (data: unknown): Response => new Response(JSON.stringify({ data }), { status: 200 });
    if (query.includes('shopLocales')) return ok({ shopLocales: s.locales });
    if (query.startsWith('mutation')) return ok(mutate(query, variables));
    if (typeof variables['q'] === 'string') {
      const afterId = Number(/^id:>(\d+)$/.exec(variables['q'])![1]);
      const ids = [...s.products.keys()].filter((id) => id > afterId).sort((a, b) => a - b).slice(0, variables['n'] as number);
      return ok({ products: { nodes: ids.map((id) => ({ id: product(id) })) } });
    }
    const id = variables['id'] as string;
    const locale = variables['l'] as string;
    const p = s.products.get(Number(id.slice(id.lastIndexOf('/') + 1)));
    if (p === undefined) return ok({ translatableResource: null });
    return ok({
      translatableResource: {
        resourceId: id,
        translatableContent: Object.entries(p.content).map(([key, c]) => ({ key, value: c.value, digest: c.digest, locale: 'de' })),
        translations: Object.entries(p.translations[locale] ?? {}).map(([key, t]) => ({ key, value: t.value, outdated: t.outdated, locale })),
      },
    });
  });
}

const productOf = (gid: string) => s.products.get(Number(gid.slice(gid.lastIndexOf('/') + 1)))!;

/** `translationsRegister` and `translationsRemove` as documented (their answers measured 2026-12-15). */
function mutate(query: string, variables: Record<string, unknown>): unknown {
  s.beforeMutation?.();
  s.beforeMutation = undefined;
  const p = productOf(variables['id'] as string);
  const key = variables['k'] as string;
  const locale = variables['l'] as string;
  if (query.includes('translationsRemove')) {
    const had = p.translations[locale]?.[key];
    if (had !== undefined) delete p.translations[locale]![key];
    return { translationsRemove: { translations: had === undefined ? null : [{ key, value: had.value, locale }], userErrors: [] } };
  }
  if (variables['d'] !== p.content[key]?.digest) {
    return { translationsRegister: { translations: [], userErrors: [{ field: ['translations', '0', 'translatableContentDigest'], message: 'Translatable content hash is invalid', code: 'INVALID_TRANSLATABLE_CONTENT' }] } };
  }
  (p.translations[locale] ??= {})[key] = { value: s.storedAs?.(variables['v'] as string) ?? variables['v'] as string, outdated: false };
  return { translationsRegister: { translations: [{ key, value: variables['v'], locale }], userErrors: [] } };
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

let minted: (ShopifyReadPhase | 'none')[];
const workerClientFor = (run: BulkRunForPreview, _listQuery?: ListQueryConstraints, shopifyRead?: ShopifyReadPhase): ExternalClient | null => {
  minted.push(shopifyRead ?? 'none');
  const stored = ledger.runReadContract(run.id);
  if (!stored) return null;
  return client(shopifyRead === undefined ? stored : withShopifyRead(stored, HOST, shopifyRead));
};

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;
let restore: () => void;

let deps = (): BulkPreviewDeps =>
  ({ ledger, clientFor: workerClientFor, budget: new BulkHostBudget(100_000, 0), sleep: async () => {}, shopifyEnabled: () => true });

function startedList(after: Record<string, unknown>, locale = 'fr'): string {
  const src: BulkListSource = { form: SHOPIFY_TRANSLATION_LIST_FORM, path: '', filters: {}, idField: 'id', method: null, after, locale };
  const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source: src, readContract: listReadContract(HOST, src) });
  if (!out.ok) throw new Error(out.reason);
  const started = ledger.resumePreview(out.status.id, Date.now(), { listChecksum: ledger.listStartChecksum(out.status.id)! });
  if (!started.ok) throw new Error(started.reason);
  return out.status.id;
}

/** Listed, then read: the status of the read tick. */
async function previewed(after: Record<string, unknown>, locale?: string): Promise<{ id: string; status: string }> {
  const id = startedList(after, locale);
  expect((await runBulkPreview(id, deps())).status).toBe('done');
  expect(ledger.resumePreview(id).ok).toBe(true);
  return { id, status: (await runBulkPreview(id, deps())).status };
}

const targetsOf = (id: string) => engineDb.getDb().prepare('SELECT target_key, change, error, before FROM bulk_targets WHERE run_id = ? ORDER BY seq').all(id) as
  { target_key: string; change: string; error: string | null; before: string | null }[];
const decoded = (id: string) => targetsOf(id).map((t) => ({
  key: engineDb.dec(t.target_key), change: t.change, error: t.error,
  before: t.before === null ? null : JSON.parse(engineDb.dec(t.before)) as unknown,
}));

beforeEach(() => {
  minted = [];
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-bulk-shopify-translation-preview-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb);
  s = { products: new Map(), locales: [], requests: [] };
  restore = serve();
  vi.stubEnv('LYNOX_FEATURE_SHOPIFY_BULK_READ', '1');
});
afterEach(() => {
  restore();
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('a translation run\'s preview', () => {
  it('lists one target per product and text, and reads each with its translation, digest and mark', async () => {
    fill();
    const { id, status } = await previewed({ tr_title: 'Huile d’olive vierge', tr_meta_title: 'Huile' });
    expect(status).toBe('done');
    // A text without a translation is a field at null: writing one changes it (`update`).
    expect(decoded(id)).toEqual([
      { key: `${product(10)}#fr/meta_title`, change: 'update', error: null, before: { absent: false, value: { tr_meta_title: null }, digests: { tr_meta_title: digest('b') }, outdated: { tr_meta_title: false }, sources: { tr_meta_title: 'Olivenöl' }, sourceLocale: 'de' } },
      { key: `${product(10)}#fr/title`, change: 'update', error: null, before: { absent: false, value: { tr_title: 'Ancien titre' }, digests: { tr_title: digest('a') }, outdated: { tr_title: true }, sources: { tr_title: 'Huile d’olive' }, sourceLocale: 'de' } },
      { key: `${product(20)}#fr/meta_title`, change: 'invalid', error: 'field_missing', before: null },
      { key: `${product(20)}#fr/title`, change: 'update', error: null, before: { absent: false, value: { tr_title: null }, digests: { tr_title: digest('c') }, outdated: { tr_title: false }, sources: { tr_title: 'Olivenseife' }, sourceLocale: 'de' } },
    ]);
  });

  it('shows each target the text it translates, whole, with the language the store names, and none on a target left out', async () => {
    fill();
    const { id } = await previewed({ tr_title: 'Huile d’olive vierge', tr_meta_title: 'Huile' });
    expect(ledger.getPreview(id).map((t) => [t.key, t.originals])).toEqual([
      [`${product(10)}#fr/meta_title`, [{ field: 'tr_meta_title', text: 'Olivenöl', locale: 'de' }]],
      [`${product(10)}#fr/title`, [{ field: 'tr_title', text: 'Huile d’olive', locale: 'de' }]],
      [`${product(20)}#fr/meta_title`, undefined],
      [`${product(20)}#fr/title`, [{ field: 'tr_title', text: 'Olivenseife', locale: 'de' }]],
    ]);
    // Beside the value, never in it: the view of the before-image holds the translation alone.
    expect(ledger.getPreview(id)[1]!.before).toEqual({ absent: false, value: { tr_title: 'Ancien titre' } });
  });

  it('says no original is kept, and names no language, on a target read before either was stored', async () => {
    fill();
    const { id } = await previewed({ tr_title: 'Huile d’olive vierge' });
    const db = engineDb.getDb();
    for (const row of db.prepare('SELECT seq, before FROM bulk_targets WHERE run_id = ?').all(id) as { seq: number; before: string }[]) {
      const { sources: _s, sourceLocale: _l, ...old } = JSON.parse(engineDb.dec(row.before)) as Record<string, unknown>;
      db.prepare('UPDATE bulk_targets SET before = ? WHERE run_id = ? AND seq = ?').run(engineDb.enc(JSON.stringify(old)), id, row.seq);
    }
    expect(ledger.getPreview(id).map((t) => t.originals)).toEqual([[{ field: 'tr_title', text: null }], [{ field: 'tr_title', text: null }]]);
  });

  it('shows no original on a target refused for what its translation states', async () => {
    fill();
    const { id } = await previewed({ tr_title: 'Savon 500 g' });
    expect(ledger.getPreview(id).map((t) => [t.change, 'originals' in t])).toEqual([['invalid', false], ['invalid', false]]);
  });

  it('names each target by its product\'s title in the store\'s own language, from the same read, never by a translation', async () => {
    fill();
    const { id } = await previewed({ tr_title: 'Huile d’olive vierge', tr_meta_title: 'Huile' });
    // Product 20 has no SEO title: that target is left out, and named all the same.
    const keys = [`${product(10)}#fr/meta_title`, `${product(10)}#fr/title`, `${product(20)}#fr/meta_title`, `${product(20)}#fr/title`];
    expect(Object.fromEntries(ledger.targetTitlesOf(id, new Set(keys)))).toEqual({
      [keys[0]!]: 'Huile d’olive', [keys[1]!]: 'Huile d’olive', [keys[2]!]: 'Olivenseife', [keys[3]!]: 'Olivenseife',
    });
    // The title costs no read of its own: every read is the translation read.
    expect(s.requests.filter((r) => 'id' in r.variables).every((r) => r.query.includes('translatableResource'))).toBe(true);
  });

  it('tells apart by its number only a title two products hold, not one a product\'s texts share', async () => {
    fill();
    const { id } = await previewed({ tr_title: 'Huile d’olive vierge', tr_meta_title: 'Huile' });
    // Product 10's title and SEO title both hold its title: one product, so nothing to tell apart.
    expect([...ledger.sharedTitlesOf(id)]).toEqual([]);
    fill();
    s.products.set(30, { content: { title: { value: 'Huile d’olive', digest: digest('d') } }, translations: {} });
    const again = await previewed({ tr_title: 'Huile d’olive vierge' });
    expect(ledger.sharedTitlesOf(again.id).size).toBe(1);
  });

  it('leaves out a translation that states what the German text it read does not, and only that one', async () => {
    fill();
    s.products.get(20)!.content['title'] = { value: 'Olivenseife 500 g', digest: digest('c') };
    const { id } = await previewed({ tr_title: 'Savon 500 g' });
    const rows = decoded(id).filter((r) => r.key.endsWith('/title'));
    expect(rows.map((r) => [r.key, r.change, r.error])).toEqual([
      [`${product(10)}#fr/title`, 'invalid', 'translation_new_number'],
      [`${product(20)}#fr/title`, 'update', null],
    ]);
  });

  it('reads the locales once, then each product in the run\'s locale only, under a grant of exactly those bodies', async () => {
    fill();
    await previewed({ tr_title: 'Titre' });
    const reads = s.requests.filter((r) => !('q' in r.variables));
    expect(reads[0]!.query).toContain('shopLocales');
    expect(reads.slice(1).map((r) => r.variables)).toEqual([{ id: product(10), l: 'fr' }, { id: product(20), l: 'fr' }]);
    expect(s.requests.every((r) => !r.query.startsWith('mutation'))).toBe(true);
    expect(minted.at(-1)).toEqual({ phase: 'translations', targets: [`${product(10)}#fr/title`, `${product(20)}#fr/title`] });
  });

  it.each([
    ['the primary locale', 'de'],
    ['a locale the store does not have', 'es'],
  ])('halts before any product is read for %s', async (_name, locale) => {
    fill();
    const { id, status } = await previewed({ tr_title: 'Titre' }, locale);
    expect(status).toBe('halted');
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.contract);
    expect(s.requests.filter((r) => 'id' in r.variables)).toEqual([]);
  });

  it('reads a locale the store has but has not published', async () => {
    fill();
    const { status } = await previewed({ tr_title: 'Titolo' }, 'it');
    expect(status).toBe('done');
  });

  it('reads the locales again after a failure on the way, and halts after three in a row', async () => {
    fill();
    let failures = 1;
    s.answer = (query) => query.includes('shopLocales') && failures-- > 0 ? new Response('', { status: 503 }) : null;
    expect((await previewed({ tr_title: 'Titre' })).status).toBe('done');
    failures = 3;
    s.requests.length = 0;
    const { id, status } = await previewed({ tr_title: 'Titre' });
    expect(status).toBe('halted');
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.consecutiveFailures);
    expect(s.requests.filter((r) => r.query.includes('shopLocales'))).toHaveLength(3);
    expect(s.requests.filter((r) => 'id' in r.variables)).toEqual([]);
  });

  it('halts after three fast failures under the host\'s real spacing between reads, not left pending', async () => {
    fill();
    let clock = Date.now();
    const plain = deps;
    deps = () => ({ ...plain(), budget: new BulkHostBudget(), now: () => clock, sleep: async (ms: number) => { clock += ms; } });
    try {
      s.answer = (query) => query.includes('shopLocales') ? new Response('', { status: 503 }) : null;
      const { id, status } = await previewed({ tr_title: 'Titre' });
      expect(status).toBe('halted');
      expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.consecutiveFailures);
      expect(s.requests.filter((r) => r.query.includes('shopLocales'))).toHaveLength(3);
    } finally {
      deps = plain;
    }
  });

  it('halts on a locales answer in another shape', async () => {
    fill();
    s.locales = [{ locale: 'fr', primary: 'no', published: true } as unknown as Store['locales'][number]];
    const { status } = await previewed({ tr_title: 'Titre' });
    expect(status).toBe('halted');
  });

  it('leaves out a product that is gone by the time it is read', async () => {
    fill();
    const id = startedList({ tr_title: 'Titre' });
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    s.products.delete(20);
    expect(ledger.resumePreview(id).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    expect(decoded(id).map((t) => [t.key, t.error])).toEqual([[`${product(10)}#fr/title`, null], [`${product(20)}#fr/title`, 'not_found']]);
  });
});

describe('applying a translation run, and taking it back', () => {
  const ALL = ['read_products', 'write_products', 'write_translations', 'read_translations', 'read_locales'];
  const apply = (id: string, effect: 'bulk_apply' | 'bulk_undo' = 'bulk_apply'): Promise<{ status: string }> => runBulkEffect(id, effect, {
    ledger, trailFor: () => null, shopifyGrantOf: () => ({ consent_version: SHOPIFY_CONSENT_VERSION, asked_scope: ALL, granted_scope: ALL }),
    writerFor: (run) => bulkWriterFor(run, null, (r) => externalRunWriter(r, ledger, (rr, _q, _r, shopifyApply) => {
      const stored = ledger.approvedRunContract(rr.id);
      const granted = stored === null ? null : bulkRunContract(stored, rr.targetSystem, { shopifyApply }, rr.id);
      return granted === null ? null : client(granted);
    })),
  });
  const mutations = (): { query: string; variables: Record<string, unknown> }[] => s.requests.filter((r) => r.query.startsWith('mutation'));
  const french = (n: number): Record<string, string> => Object.fromEntries(Object.entries(s.products.get(n)!.translations['fr'] ?? {}).map(([k, t]) => [k, t.value]));

  // The current customer text named as one that covers translations, as P4 will name its own.
  beforeEach(() => { consent.versions.splice(0, consent.versions.length, SHOPIFY_CONSENT_VERSION); });
  afterEach(() => { consent.versions.splice(0, consent.versions.length); });

  /** Both products' titles written in French: the probe on the first, then the rest. */
  async function written(store: () => void = () => {}): Promise<string> {
    fill();
    store();
    const { id } = await previewed({ tr_title: 'Titre' });
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    expect((await apply(id)).status).not.toBe('refused');
    expect(ledger.confirmProbe(id)).toEqual({ ok: true });
    expect(ledger.resume(id, { checksum: ledger.computeChecksum(id)!, maxTargets: 2 })).toMatchObject({ ok: true });
    await apply(id);
    return id;
  }

  function plannedUndo(id: string): string {
    const undo = ledger.planUndo(id);
    if (!undo.ok) throw new Error(undo.reason);
    expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! })).toMatchObject({ ok: true });
    s.requests.length = 0;
    return undo.status.id;
  }

  it('registers each text against the digest of the text it translates, and nothing else', async () => {
    const id = await written();
    expect(ledger.getStatus(id)).toMatchObject({ applied: 2, failed: 0 });
    expect(french(10)).toEqual({ title: 'Titre' });
    expect(french(20)).toEqual({ title: 'Titre' });
    expect(mutations().map((m) => m.variables)).toEqual([
      { id: product(10), k: 'title', v: 'Titre', l: 'fr', d: digest('a') },
      { id: product(20), k: 'title', v: 'Titre', l: 'fr', d: digest('c') },
    ]);
  });

  it('takes it back: the translation it replaced registered again, the one it added removed', async () => {
    const undo = plannedUndo(await written());
    await apply(undo, 'bulk_undo');
    expect(ledger.getStatus(undo)).toMatchObject({ applied: 2, failed: 0 });
    expect(french(10)).toEqual({ title: 'Ancien titre' });
    expect(french(20)).toEqual({});
    expect(mutations().map((m) => [m.query.includes('translationsRemove') ? 'remove' : 'register', m.variables])).toEqual([
      ['remove', { id: product(20), k: 'title', l: 'fr' }],
      ['register', { id: product(10), k: 'title', v: 'Ancien titre', l: 'fr', d: digest('a') }],
    ]);
  });

  it('on a judged run shows the original once the verdict is there, and none on a refused target', async () => {
    fill();
    const { id } = await previewed({ tr_title: 'Titre' });
    const db = engineDb.getDb();
    db.prepare('UPDATE bulk_runs SET judge_rule = ? WHERE id = ?').run(engineDb.enc('{}'), id);
    const shown = (): boolean[] => ledger.getPreview(id).map((t) => 'originals' in t);
    expect(shown()).toEqual([false, false]);
    db.prepare("UPDATE bulk_targets SET judged_at = '2026-01-01' WHERE run_id = ?").run(id);
    expect(shown()).toEqual([true, true]);
    db.prepare("UPDATE bulk_targets SET change = 'invalid', error = 'translation_new_number' WHERE run_id = ? AND seq = 0").run(id);
    expect(shown()).toEqual([false, true]);
  });

  it('keeps the original beside a written translation, and shows none on its undo, which compares two translations', async () => {
    const id = await written();
    expect(ledger.getPreview(id).map((t) => t.originals?.[0]?.text)).toEqual(['Huile d’olive', 'Olivenseife']);
    expect(ledger.getPreview(plannedUndo(id)).map((t) => 'originals' in t)).toEqual([false, false]);
  });

  it('puts back a translation the text it translates does not vouch for: an undo restores what the store held, unchecked', async () => {
    // The French title before the run states a year the German text does not: a run would never write it.
    const undo = plannedUndo(await written(() => { s.products.get(10)!.translations['fr']!['title'] = { value: 'Ancien titre 2019', outdated: true }; }));
    await apply(undo, 'bulk_undo');
    expect(ledger.getStatus(undo)).toMatchObject({ applied: 2, failed: 0 });
    expect(french(10)).toEqual({ title: 'Ancien titre 2019' });
  });

  it('removes no translation that someone changed since the run wrote it: a conflict, the change kept', async () => {
    const undo = plannedUndo(await written());
    s.products.get(20)!.translations['fr']!['title'] = { value: 'Titre corrigé', outdated: false };
    await apply(undo, 'bulk_undo');
    expect(french(20)).toEqual({ title: 'Titre corrigé' });
    expect(mutations().filter((m) => m.query.includes('translationsRemove'))).toEqual([]);
    expect(ledger.getStatus(undo)).toMatchObject({ haltReason: null, conflicts: 1, applied: 1 });
  });

  it('takes a translation someone removed just before its removal as already gone, not as a write without an answer', async () => {
    const undo = plannedUndo(await written());
    s.beforeMutation = () => { delete s.products.get(20)!.translations['fr']!['title']; };
    await apply(undo, 'bulk_undo');
    expect(french(20)).toEqual({});
    expect(mutations().filter((m) => m.query.includes('translationsRemove'))).toHaveLength(1);
    expect(ledger.getStatus(undo)).toMatchObject({ haltReason: null, applied: 2, failed: 0, conflicts: 0 });
    // Booked as found gone; its send may have landed, so it does not count as found as planned.
    const rows = engineDb.getDb().prepare('SELECT target_key, result FROM bulk_targets WHERE run_id = ?').all(undo) as { target_key: string; result: string }[];
    expect(Object.fromEntries(rows.map((r) => [engineDb.dec(r.target_key), engineDb.dec(r.result)]))).toEqual({ [`${product(10)}#fr/title`]: 'written', [`${product(20)}#fr/title`]: 'already' });
  });

  it('takes a text someone changed just before its register as a conflict, not a failure', async () => {
    fill();
    const { id } = await previewed({ tr_title: 'Titre' });
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    s.beforeMutation = () => { s.products.get(10)!.content['title'] = { value: 'Neues Olivenöl', digest: digest('d') }; };
    await apply(id);
    expect(french(10)).toEqual({ title: 'Ancien titre' });
    expect(ledger.getStatus(id)).toMatchObject({ applied: 0, failed: 0, conflicts: 1 });
  });

  it('halts before its first write once the run\'s locale has become the store\'s primary one', async () => {
    fill();
    const { id } = await previewed({ tr_title: 'Titre' });
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    s.locales = [{ locale: 'fr', primary: true, published: true }];
    s.requests.length = 0;
    await apply(id);
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.contract);
    expect(mutations()).toEqual([]);
  });

  it('removes a translation it added even after the text translated changed: a removal names no digest', async () => {
    const undo = plannedUndo(await written());
    s.products.get(20)!.content['title'] = { value: 'Neue Seife', digest: digest('e') };
    await apply(undo, 'bulk_undo');
    expect(french(20)).toEqual({});
  });

  it('writes no undo once no confirmed customer text covers translations, not even one that only restores', async () => {
    const id = await written();
    const undo = plannedUndo(id);
    consent.versions.splice(0, consent.versions.length);
    expect((await apply(undo, 'bulk_undo')).status).toBe('refused');
    expect(ledger.getStatus(undo)!.haltReason).toBe(BULK_HALT_REASONS.contract);
    expect(s.requests).toEqual([]);
    expect(french(10)).toEqual({ title: 'Titre' });
  });

  it('writes one text first in each run, whatever another run into another locale wrote', async () => {
    await written();
    const { id } = await previewed({ tr_title: 'Titolo' }, 'it');
    const wide = ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 2 });
    expect(wide).toMatchObject({ ok: false });
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    s.requests.length = 0;
    await apply(id);
    expect(mutations()).toHaveLength(1);
  });

  it('writes nothing without one from the start', async () => {
    consent.versions.splice(0, consent.versions.length);
    fill();
    const { id } = await previewed({ tr_title: 'Titre' });
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    s.requests.length = 0;
    expect((await apply(id)).status).toBe('refused');
    expect(ledger.getStatus(id)!.haltReason).toBe(BULK_HALT_REASONS.contract);
    expect(s.requests).toEqual([]);
  });

  it('is refused by the store, not written, when the text translated changed since the preview', async () => {
    fill();
    const { id } = await previewed({ tr_title: 'Titre' });
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    s.products.get(10)!.content['title'] = { value: 'Neues Olivenöl', digest: digest('d') };
    await apply(id);
    expect(french(10)).toEqual({ title: 'Ancien titre' });
    expect(ledger.getStatus(id)).toMatchObject({ applied: 0 });
  });
});

describe('a judged translation run', () => {
  const ruleFor = (field: 'tr_title' | 'tr_body_html') => normalizeJudgeRule(
    { rule: 'Translate the text into French.', schema: { [field]: { type: 'string', maxLength: 255 } }, context: TRANSLATION_CONTEXT_FIELDS },
    { idField: 'id', contextFields: contextFieldsOfListForm(SHOPIFY_TRANSLATION_LIST_FORM), translation: true },
  );

  const rule = ruleFor('tr_title');

  /** What each model call was sent, as its arguments' JSON. */
  let sent: string[];
  /** Listed, read, and judged with a model that answers `text` for every target. */
  async function judgedWith(text: string, opts: { before?: () => void; field?: 'tr_title' | 'tr_body_html' } = {}): Promise<string> {
    const field = opts.field ?? 'tr_title';
    const judgeRule = ruleFor(field);
    fill();
    opts.before?.();
    sent = [];
    const src: BulkListSource = { form: SHOPIFY_TRANSLATION_LIST_FORM, path: '', filters: {}, idField: 'id', method: null, after: judgeTemplate(judgeRule), locale: 'fr' };
    const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source: src, readContract: listReadContract(HOST, src), judge: judgeRule });
    if (!out.ok) throw new Error(out.reason);
    const id = out.status.id;
    expect(ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! }).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    const started = ledger.resumePreview(id, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(id)!.hash, costCapUsd: 1 });
    if (!started.ok) throw new Error(started.reason);
    const call = (async (...args: unknown[]) => {
      sent.push(JSON.stringify(args));
      return { data: { keep: false, after: { [field]: text } }, inputTokens: 100, outputTokens: 10, costUsd: 0.01, modelId: 'claude-haiku-4-5' };
    }) as unknown as typeof callForStructuredJson;
    await runBulkJudge(id, {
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
    });
    return id;
  }
  const denied = (): Response => new Response(JSON.stringify({ errors: [{ message: 'denied', extensions: { code: 'ACCESS_DENIED' } }] }), { status: 200 });

  it.each([
    ['the languages', 'shopLocales'],
    ['the translations', 'translatableResource'],
  ])('asks the judge nothing and halts where the store denies reading %s', async (_what, asked) => {
    const id = await judgedWith('Huile', { before: () => { s.answer = (q: string) => (q.includes(asked) ? denied() : null); } });
    expect(sent).toHaveLength(0);
    expect(ledger.getStatus(id)?.haltReason).toBeTruthy();
  });

  it('asks the judge and does not halt in the preview where the store denies writing only', async () => {
    const id = await judgedWith('Huile', { before: () => { s.answer = (q: string) => (q.startsWith('mutation') ? denied() : null); } });
    expect(sent.length).toBeGreaterThan(0);
    expect(ledger.getStatus(id)?.haltReason ?? null).toBeNull();
  });

  const titles = (id: string) => decoded(id).filter((r) => r.key.endsWith('/title')).map((r) => [r.key, r.change, r.error]);

  it('takes a verdict that states nothing the text it translates does not', async () => {
    const id = await judgedWith('Huile');
    expect(titles(id)).toEqual([[`${product(10)}#fr/title`, 'update', null], [`${product(20)}#fr/title`, 'update', null]]);
  });

  it('leaves out a verdict that states a number the text it translates does not', async () => {
    const id = await judgedWith('Huile 750 ml');
    expect(titles(id)).toEqual([[`${product(10)}#fr/title`, 'invalid', 'translation_new_number'], [`${product(20)}#fr/title`, 'invalid', 'translation_new_number']]);
  });

  it('sends the judge the German text each target translates and the language from the code, in the context frame and never in the system text', async () => {
    await judgedWith('Huile');
    const titleCalls = sent.filter((c) => c.includes('tr_title'));
    expect(titleCalls).toHaveLength(2);
    for (const [call, german] of [[titleCalls[0]!, 'Huile d’olive'], [titleCalls[1]!, 'Olivenseife']] as const) {
      const [{ system, user }] = JSON.parse(call) as [{ system: string; user: string }];
      const contextFrame = user.slice(user.indexOf('<context-'));
      expect(contextFrame).toContain(JSON.stringify(german).slice(1, -1));
      expect(contextFrame).toContain('"language":"French"');
      expect(system).not.toContain(german);
    }
  });

  it('sends nothing for a target whose German text is longer than a judge is sent one text, and says why', async () => {
    const id = await judgedWith('Huile', { before: () => { productOf(product(20)).content['title']!.value = 'a'.repeat(4001); } });
    expect(titles(id)).toEqual([[`${product(10)}#fr/title`, 'update', null], [`${product(20)}#fr/title`, 'invalid', 'translation_source_too_long']]);
    expect(sent.filter((c) => c.includes('tr_title'))).toHaveLength(1);
  });

  it('sends nothing for a target whose German text names a price, and says why', async () => {
    const id = await judgedWith('Huile', { before: () => { productOf(product(20)).content['title']!.value = 'Olivenseife CHF 9'; } });
    expect(titles(id)).toEqual([[`${product(10)}#fr/title`, 'update', null], [`${product(20)}#fr/title`, 'invalid', 'translation_price']]);
    expect(sent.filter((c) => c.includes('tr_title'))).toHaveLength(1);
  });

  it('reads the German description as a page shows it: a price split by its markup is left out before a model is asked', async () => {
    const id = await judgedWith('<p>Huile</p>', {
      field: 'tr_body_html',
      before: () => {
        // The store's digest of a description is its text's SHA-256, which the read checks.
        const held = (value: string) => ({ value, digest: createHash('sha256').update(value).digest('hex') });
        productOf(product(10)).content['body_html'] = held('<p>Öl</p>');
        productOf(product(20)).content['body_html'] = held('<p>Nur 49.<b>–</b></p>');
      },
    });
    const bodies = decoded(id).filter((r) => r.key.endsWith('/body_html')).map((r) => [r.key, r.change, r.error]);
    expect(bodies).toEqual([[`${product(10)}#fr/body_html`, 'update', null], [`${product(20)}#fr/body_html`, 'invalid', 'translation_price']]);
    expect(sent).toHaveLength(1);
  });

  it('leaves out a verdict that names a price the text it translates does not, for the same reason', async () => {
    const id = await judgedWith('Huile, prix en CHF');
    expect(titles(id).map((r) => r.slice(1))).toEqual([['invalid', 'translation_price'], ['invalid', 'translation_price']]);
  });

  it('names a German text within the characters whose context is too long by its context, not by the number', async () => {
    const id = await judgedWith('Huile', { before: () => { productOf(product(20)).content['title']!.value = '"'.repeat(3990); } });
    expect(titles(id)).toEqual([[`${product(10)}#fr/title`, 'update', null], [`${product(20)}#fr/title`, 'invalid', 'translation_context_too_long']]);
    expect(sent.filter((c) => c.includes('tr_title'))).toHaveLength(1);
  });

  it('sends nothing for a target the store answers no German text for', async () => {
    const id = await judgedWith('Huile', { before: () => { productOf(product(20)).content['title']!.value = ''; } });
    expect(titles(id)).toEqual([[`${product(10)}#fr/title`, 'update', null], [`${product(20)}#fr/title`, 'invalid', 'translation_no_source']]);
    expect(sent.filter((c) => c.includes('tr_title'))).toHaveLength(1);
  });

  it('halts as a plan outside its contract, before any product is read, for a locale the code has no language for', async () => {
    fill();
    s.locales.push({ locale: 'es', primary: false, published: true });
    const src: BulkListSource = { form: SHOPIFY_TRANSLATION_LIST_FORM, path: '', filters: {}, idField: 'id', method: null, after: judgeTemplate(rule), locale: 'es' };
    const out = ledger.recordExternalListPlan({ createdBy: 't', principal: OWNER_PRINCIPAL, host: HOST, source: src, readContract: listReadContract(HOST, src), judge: rule });
    if (!out.ok) throw new Error(out.reason);
    const id = out.status.id;
    expect(ledger.resumePreview(id, Date.now(), { listChecksum: ledger.listStartChecksum(id)! }).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('done');
    // A judged run reads its targets once the owner started its judge, as `runBulkJudge` asks for them.
    expect(ledger.resumePreview(id, Date.now(), { judgeRuleHash: ledger.getJudgeRuleForOwner(id)!.hash, costCapUsd: 1 }).ok).toBe(true);
    expect((await runBulkPreview(id, deps())).status).toBe('halted');
    expect(ledger.getStatus(id)).toMatchObject({ haltReason: BULK_HALT_REASONS.contract });
    expect(s.requests.filter((r) => r.variables['l'] !== undefined)).toEqual([]);
  });
});

describe('a translated description, from its preview to its undo', () => {
  const ALL = ['read_products', 'write_products', 'write_translations', 'read_translations', 'read_locales'];
  const sha = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex');
  const GERMAN = '<p>Feines <strong>Olivenöl</strong> aus <a href="https://acme.myshopify.com/pages/ligurien">Ligurien</a>, kalt gepresst.</p><p>Für Salate und zum Kochen.</p>';
  const FRENCH = '<p>Une fine <strong>huile d’olive</strong> de <a href="https://acme.myshopify.com/pages/ligurien">Ligurie</a>, pressée à froid.</p><p>Pour les salades et la cuisine.</p>';
  const OLD = '<p>Ancienne description de l’huile.</p><p>Pour la cuisine.</p>';
  const apply = (id: string, effect: 'bulk_apply' | 'bulk_undo' = 'bulk_apply'): Promise<{ status: string }> => runBulkEffect(id, effect, {
    ledger, trailFor: () => null, shopifyGrantOf: () => ({ consent_version: SHOPIFY_CONSENT_VERSION, asked_scope: ALL, granted_scope: ALL }),
    writerFor: (run) => bulkWriterFor(run, null, (r) => externalRunWriter(r, ledger, (rr, _q, _r, shopifyApply) => {
      const stored = ledger.approvedRunContract(rr.id);
      const granted = stored === null ? null : bulkRunContract(stored, rr.targetSystem, { shopifyApply }, rr.id);
      return granted === null ? null : client(granted);
    })),
  });
  const registers = (): Record<string, unknown>[] => s.requests.filter((r) => r.query.includes('translationsRegister')).map((r) => r.variables);
  const frenchBody = (): string | undefined => s.products.get(10)!.translations['fr']?.['body_html']?.value;

  beforeEach(() => { consent.versions.splice(0, consent.versions.length, SHOPIFY_CONSENT_VERSION); });
  afterEach(() => { consent.versions.splice(0, consent.versions.length); });

  /** One product whose German description is `german` (its digest the store's own unless named), its French one `old`. */
  function store(german = GERMAN, old: string | null = OLD, storeDigest = sha(german)): void {
    s.products.set(10, {
      content: { title: { value: 'Olivenöl', digest: digest('a') }, body_html: { value: german, digest: storeDigest } },
      translations: { fr: old === null ? {} : { body_html: { value: old, outdated: true } } },
    });
    s.locales = [{ locale: 'de', primary: true, published: true }, { locale: 'fr', primary: false, published: true }];
  }

  /** The run previewed, approved for its one target and applied. */
  async function written(planned = FRENCH): Promise<string> {
    const { id, status } = await previewed({ tr_body_html: planned });
    expect(status).toBe('done');
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    await apply(id);
    return id;
  }

  function plannedUndo(id: string): string {
    const undo = ledger.planUndo(id);
    if (!undo.ok) throw new Error(undo.reason);
    expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! })).toMatchObject({ ok: true });
    s.requests.length = 0;
    return undo.status.id;
  }

  it('reads the German description with its digest as its source, and the French one it replaces as its before-image', async () => {
    store();
    const { id } = await previewed({ tr_body_html: FRENCH });
    expect(decoded(id)).toEqual([{
      key: `${product(10)}#fr/body_html`, change: 'update', error: null,
      before: { absent: false, value: { tr_body_html: OLD }, digests: { tr_body_html: sha(GERMAN) }, outdated: { tr_body_html: true }, sources: { tr_body_html: GERMAN }, sourceLocale: 'de' },
    }]);
  });

  it('shows the markup a description adds and drops against the translation the store holds, as a description\'s preview does', async () => {
    store();
    const { id } = await previewed({ tr_body_html: FRENCH });
    const [target] = ledger.getPreview(id);
    expect(target!.markupChanges?.map((c) => [c.field, c.added.map((i) => i.element), c.removed.map((i) => i.element)])).toEqual([['tr_body_html', ['a'], []]]);
  });

  it('reads no description whose digest is not the SHA-256 of its text, and writes nothing for it', async () => {
    store(GERMAN, OLD, digest('f'));
    const { id } = await previewed({ tr_body_html: FRENCH });
    expect(decoded(id).map((t) => [t.change, t.before])).toEqual([['invalid', null]]);
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: false });
    expect(registers()).toEqual([]);
  });

  it.each([
    ['a link of its own added', FRENCH.replace('pressée à froid', '<a href="https://acme.myshopify.com/pages/x">pressée à froid</a>')],
    ['a paragraph dropped', FRENCH.replace('<p>Pour les salades et la cuisine.</p>', '')],
    ['a paragraph split in two', FRENCH.replace('</strong> de', '</strong></p><p>de')],
  ])('leaves out a description with %s, as formatted differently from its source, and names its product', async (_what, planned) => {
    store();
    const { id } = await previewed({ tr_body_html: planned });
    expect(decoded(id).map((t) => [t.change, t.error])).toEqual([['invalid', 'translation_body_markup']]);
    const key = `${product(10)}#fr/body_html`;
    expect(ledger.targetTitlesOf(id, new Set([key])).get(key)).toBe('Olivenöl');
  });

  it('writes a description that leaves out a link of its source: the check holds what a translation adds, not what it drops', async () => {
    store();
    const { id } = await previewed({ tr_body_html: FRENCH.replace('<a href="https://acme.myshopify.com/pages/ligurien">Ligurie</a>', 'Ligurie') });
    expect(decoded(id).map((t) => [t.change, t.error])).toEqual([['update', null]]);
  });

  it('leaves out a description whose text states a number its source does not, on the description\'s own check', async () => {
    store();
    const { id } = await previewed({ tr_body_html: FRENCH.replace('pressée à froid', 'pressée à froid en 2019') });
    expect(decoded(id).map((t) => [t.change, t.error])).toEqual([['invalid', 'translation_new_number']]);
  });

  it('leaves out a description whose German text or whose translation names a price', async () => {
    store(GERMAN.replace('</p>', ' Nur 9.–</p>'));
    const inBoth = await previewed({ tr_body_html: FRENCH.replace('</p>', ' Seulement 9.–</p>') });
    expect(decoded(inBoth.id).map((t) => [t.change, t.error])).toEqual([['invalid', 'translation_price']]);
    store();
    const inOne = await previewed({ tr_body_html: FRENCH.replace('</p>', ' Prix en francs.</p>') });
    expect(decoded(inOne.id).map((t) => [t.change, t.error])).toEqual([['invalid', 'translation_price']]);
  });

  it('takes a run back to a description that names a price: an undo states what the store held', async () => {
    const priced = '<p>Ancienne huile, CHF 9.</p>';
    store(GERMAN, priced);
    const undo = plannedUndo(await written());
    await apply(undo, 'bulk_undo');
    expect(ledger.getStatus(undo)).toMatchObject({ applied: 1, failed: 0, conflicts: 0 });
    expect(frenchBody()).toBe(priced);
  });

  it('writes the checked description against the digest of the German text, and reads it back as kept', async () => {
    store();
    const id = await written();
    expect(registers()).toEqual([{ id: product(10), k: 'body_html', v: FRENCH, l: 'fr', d: sha(GERMAN) }]);
    expect(frenchBody()).toBe(FRENCH);
    expect(ledger.getStatus(id)).toMatchObject({ applied: 1, failed: 0, conflicts: 0 });
    const row = engineDb.getDb().prepare('SELECT shop_added_markup, host_rewrote FROM bulk_targets WHERE run_id = ?').get(id);
    expect(row).toEqual({ shop_added_markup: 0, host_rewrote: 0 });
  });

  it('counts a description the store keeps with markup of its own as added, one it only reformats as rewritten', async () => {
    store();
    s.storedAs = (v) => v.replace('<a href=', '<a onclick="x()" href=');
    const added = await written();
    expect(engineDb.getDb().prepare('SELECT shop_added_markup, host_rewrote FROM bulk_targets WHERE run_id = ?').get(added)).toEqual({ shop_added_markup: 1, host_rewrote: 0 });
    store();
    s.storedAs = (v) => v.replace('<p>Pour', '<p>\nPour');
    const rewritten = await written();
    expect(engineDb.getDb().prepare('SELECT shop_added_markup, host_rewrote FROM bulk_targets WHERE run_id = ?').get(rewritten)).toEqual({ shop_added_markup: 0, host_rewrote: 1 });
  });

  it('takes it back to the description the store held before the run, byte for byte, as its preview read it', async () => {
    store();
    const undo = plannedUndo(await written());
    await apply(undo, 'bulk_undo');
    expect(ledger.getStatus(undo)).toMatchObject({ applied: 1, failed: 0, conflicts: 0 });
    expect(registers()).toEqual([{ id: product(10), k: 'body_html', v: OLD, l: 'fr', d: sha(GERMAN) }]);
    expect(frenchBody()).toBe(OLD);
  });

  it('writes no undo whose description is not its run\'s before-image: never a text from the plan or anywhere else', async () => {
    store();
    const undo = ledger.planUndo(await written());
    if (!undo.ok) throw new Error(undo.reason);
    const row = engineDb.getDb().prepare('SELECT seq, after_planned FROM bulk_targets WHERE run_id = ?').get(undo.status.id) as { seq: number; after_planned: string };
    expect(JSON.parse(engineDb.dec(row.after_planned))).toEqual({ tr_body_html: OLD });
    // The undo's planned text no longer its run's before-image, and approved as it stands: the
    // approval does not vouch for it, the before-image does.
    const other = '<p>Ancienne description de l’huile.</p><p>Pour la cuisine et les salades.</p>';
    engineDb.getDb().prepare('UPDATE bulk_targets SET after_planned = ? WHERE run_id = ? AND seq = ?').run(engineDb.enc(JSON.stringify({ tr_body_html: other })), undo.status.id, row.seq);
    expect(ledger.approve(undo.status.id, { checksum: ledger.computeChecksum(undo.status.id)! })).toMatchObject({ ok: true });
    s.requests.length = 0;
    await apply(undo.status.id, 'bulk_undo');
    expect(registers()).toEqual([]);
    expect(frenchBody()).toBe(FRENCH);
    expect(ledger.getStatus(undo.status.id)).toMatchObject({ applied: 0, failed: 1 });
  });

  it('writes no undo whose description the store kept for another run\'s write with markup of its own, marked after the undo was planned', async () => {
    store();
    const other = await written();
    store();
    const undo = plannedUndo(await written());
    // Since the undo was planned: the other run's write read back as the store keeping its own
    // text, the description this undo would put back, where that run sent another.
    const row = engineDb.getDb().prepare('SELECT seq, after_actual FROM bulk_targets WHERE run_id = ?').get(other) as { seq: number; after_actual: string };
    const actual = JSON.parse(engineDb.dec(row.after_actual)) as { value: unknown };
    actual.value = { tr_body_html: OLD };
    engineDb.getDb().prepare('UPDATE bulk_targets SET after_actual = ?, shop_added_markup = 1 WHERE run_id = ? AND seq = ?').run(engineDb.enc(JSON.stringify(actual)), other, row.seq);
    await apply(undo, 'bulk_undo');
    expect(registers()).toEqual([]);
    expect(frenchBody()).toBe(FRENCH);
    expect(ledger.getStatus(undo)).toMatchObject({ applied: 0, failed: 1 });
  });

  it('writes no undo over a description someone changed since the run wrote it: a conflict, the change kept', async () => {
    store();
    const undo = plannedUndo(await written());
    const edited = FRENCH.replace('Pour les salades', 'Idéale pour les salades');
    s.products.get(10)!.translations['fr']!['body_html'] = { value: edited, outdated: false };
    await apply(undo, 'bulk_undo');
    expect(registers()).toEqual([]);
    expect(frenchBody()).toBe(edited);
    expect(ledger.getStatus(undo)).toMatchObject({ applied: 0, conflicts: 1 });
  });

  /** The run previewed and approved for its one target, not yet applied. */
  async function approvedRun(planned = FRENCH): Promise<string> {
    const { id, status } = await previewed({ tr_body_html: planned });
    expect(status).toBe('done');
    expect(ledger.approve(id, { checksum: ledger.computeChecksum(id)!, unmeasuredConfirmed: true, maxTargets: 1 })).toMatchObject({ ok: true });
    return id;
  }
  /** The run's planned description replaced in the ledger since its approval. */
  function replan(id: string, value: string): void {
    engineDb.getDb().prepare('UPDATE bulk_targets SET after_planned = ? WHERE run_id = ?').run(engineDb.enc(JSON.stringify({ tr_body_html: value })), id);
  }

  it('grants the write of a description as its preview checked it', async () => {
    store();
    const id = await approvedRun();
    expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [{ op: 'register', after: { tr_body_html: FRENCH } }], markupRuleChanged: false });
  });

  it('grants no write for a description that states a number its source does not, changed since its preview', async () => {
    store();
    const id = await approvedRun();
    replan(id, FRENCH.replace('pressée à froid', 'pressée à froid en 2019'));
    expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [], markupRuleChanged: false });
  });

  it('grants no write for a description whose markup its source does not have, changed since its preview', async () => {
    store();
    const id = await approvedRun();
    replan(id, FRENCH.replace('pressée à froid', '<em>pressée</em> à froid'));
    expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [], markupRuleChanged: false });
  });

  it('grants no write for a description whose bytes are not the ones its check serialised, changed since its preview', async () => {
    store();
    const id = await approvedRun();
    replan(id, FRENCH.replace('<p>Pour', '<!-- note --><p>Pour'));
    expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [], markupRuleChanged: false });
  });

  it('halts a run previewed under an older markup rule at a description the current rule refuses', async () => {
    store();
    const id = await approvedRun();
    replan(id, FRENCH.replace('pressée à froid', '<em>pressée</em> à froid'));
    engineDb.getDb().prepare('UPDATE bulk_runs SET markup_rule_version = ? WHERE id = ?').run(1, id);
    expect(ledger.shopifyApplyOf(id)).toMatchObject({ writes: [], markupRuleChanged: true });
  });

  it('stores and writes a description as its check serialised it against its source: a comment dropped', async () => {
    store();
    const id = await written(FRENCH.replace('<p>Pour', '<!-- note --><p>Pour'));
    const row = engineDb.getDb().prepare('SELECT after_planned FROM bulk_targets WHERE run_id = ?').get(id) as { after_planned: string };
    expect(JSON.parse(engineDb.dec(row.after_planned))).toEqual({ tr_body_html: FRENCH });
    expect(registers()).toEqual([{ id: product(10), k: 'body_html', v: FRENCH, l: 'fr', d: sha(GERMAN) }]);
  });

  it('takes a description with a link of its source the translation it replaces does not have: its source vouches for the markup, not its before-image', async () => {
    const away = (t: string): string => t.replace('https://acme.myshopify.com/pages/ligurien', 'https://www.olivenhain-ligurien.it/');
    store(away(GERMAN));
    const { id } = await previewed({ tr_body_html: away(FRENCH) });
    expect(decoded(id).map((t) => [t.change, t.error])).toEqual([['update', null]]);
  });

  it('counts a description the store keeps with a stretch the parser drops as added', async () => {
    store();
    s.storedAs = (v) => `${v}<body onload="x()">`;
    const id = await written();
    expect(engineDb.getDb().prepare('SELECT shop_added_markup, host_rewrote FROM bulk_targets WHERE run_id = ?').get(id)).toEqual({ shop_added_markup: 1, host_rewrote: 0 });
  });
});
