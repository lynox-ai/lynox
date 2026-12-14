/**
 * A translation run's preview against a store that answers in the shape documented for Shopify
 * (unmeasured until M1): the product list, the store's locales, then each product read once per
 * text the run writes, in the run's locale — under the run's stored contract, the in-memory copies
 * that grant each exact body, and the real client. Nothing here writes.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn().mockResolvedValue([{ address: '23.227.38.65', family: 4 }] ) },
}));

import dns from 'node:dns/promises';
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
}
let s: Store;

function fill(): void {
  s.products.set(10, {
    content: { title: { value: 'Huile d’olive', digest: digest('a') }, meta_title: { value: 'Olivenöl', digest: digest('b') } },
    translations: { fr: { title: { value: 'Ancien titre', outdated: true } } },
  });
  s.products.set(20, { content: { title: { value: 'Seife', digest: digest('c') } }, translations: {} });
  s.locales = [{ locale: 'de', primary: true, published: true }, { locale: 'fr', primary: false, published: true }, { locale: 'it', primary: false, published: false }];
}

function serve(): () => void {
  vi.mocked(dns.lookup).mockResolvedValue([{ address: '23.227.38.65', family: 4 }] as unknown as Awaited<ReturnType<typeof dns.lookup>>);
  return setPinnedTransportForTests(async (req) => {
    const body = JSON.parse(req.body?.toString('utf8') ?? '{}') as { query?: string; variables?: Record<string, unknown> };
    const query = body.query ?? '';
    const variables = body.variables ?? {};
    s.requests.push({ query, variables });
    const ok = (data: unknown): Response => new Response(JSON.stringify({ data }), { status: 200 });
    if (query.includes('shopLocales')) return ok({ shopLocales: s.locales });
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
      { key: `${product(10)}#fr/meta_title`, change: 'update', error: null, before: { absent: false, value: { tr_meta_title: null }, digests: { tr_meta_title: digest('b') }, outdated: { tr_meta_title: false } } },
      { key: `${product(10)}#fr/title`, change: 'update', error: null, before: { absent: false, value: { tr_title: 'Ancien titre' }, digests: { tr_title: digest('a') }, outdated: { tr_title: true } } },
      { key: `${product(20)}#fr/meta_title`, change: 'invalid', error: 'field_missing', before: null },
      { key: `${product(20)}#fr/title`, change: 'update', error: null, before: { absent: false, value: { tr_title: null }, digests: { tr_title: digest('c') }, outdated: { tr_title: false } } },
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
