import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bulkPlanTool, bulkPlanAnswer } from './bulk.js';
import { EngineDb } from '../../core/engine-db.js';
import { BulkLedger } from '../../core/bulk-ledger.js';
import { OWNER_PRINCIPAL } from '../../core/request-principal.js';
import { TRANSLATION_CONTEXT_FIELDS } from '../../core/bulk-judge-rule.js';
import { SHOPIFY_CONSENT_VERSION, SHOPIFY_TRANSLATION_CONSENT_VERSIONS } from '../../core/oauth-presets.js';
import type { IAgent } from '../../types/index.js';

const HOST = 'acme.myshopify.com';
const SCOPES = ['read_products', 'write_products', 'write_files', 'write_translations', 'read_translations', 'read_locales'];

/** The store connection of HOST; as given it may write products, images and translations. */
const storeWith = (grant: Record<string, unknown> = {}) => ({
  getByHostname: (h: string) => h === HOST ? {
    base_url: `https://${HOST}`,
    auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: 'acme' }, scope: SCOPES.join(' ') } },
    oauth_grant: { store_binding: 'bound', asked_scope: SCOPES, granted_scope: SCOPES, consent_version: SHOPIFY_TRANSLATION_CONSENT_VERSIONS[0], ...grant },
  } : undefined,
});
const WRITABLE = storeWith();
const TRANSLATION = { source_list: { form: 'shopify_translation', locale: 'fr' }, judge: { rule: 'Translate faithfully.', schema: { tr_title: { type: 'string', maxLength: 255 } }, context: [...TRANSLATION_CONTEXT_FIELDS] } };
// Word for word: the refusal is prompt surface (U-788).
const HELD = 'Error: The bulk run cannot write translations: this is not available on this instance yet. Tell the user this in one sentence. You may offer to translate a few product texts in this chat so that they can enter them in Shopify themselves. Do not say when it will be available. Do not offer a Shopify link, and do not suggest changing or reconnecting the Shopify connection, because that does not change it.';
const CP = 'https://control.example.com';

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-translation-hold-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
  vi.stubEnv('LYNOX_FEATURE_SHOPIFY_BULK_READ', '1');
});
afterEach(() => {
  vi.unstubAllEnvs();
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
});

const plan = (store: unknown, input: Record<string, unknown> = TRANSLATION): Promise<string> =>
  bulkPlanAnswer({ target_system: 'http', target_host: HOST, ...input } as Parameters<typeof bulkPlanTool.handler>[0],
    { toolContext: { bulkLedger: ledger, apiStore: store, storeBindingDigest: () => 'digest' }, currentThreadId: 'thread-1', principal: OWNER_PRINCIPAL } as unknown as IAgent);
const runs = (): unknown => engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_runs').get();
/** Every managed marker is set or cleared, so no case reads one of the machine it runs on. */
const instance = (env: { tier?: string; oldTier?: string; id?: string; controlPlane?: string; secret?: string }): void => {
  vi.stubEnv('LYNOX_BILLING_TIER', env.tier ?? '');
  vi.stubEnv('LYNOX_MANAGED_MODE', env.oldTier ?? '');
  vi.stubEnv('LYNOX_MANAGED_INSTANCE_ID', env.id ?? '');
  vi.stubEnv('LYNOX_MANAGED_CONTROL_PLANE_URL', env.controlPlane ?? '');
  vi.stubEnv('LYNOX_HTTP_SECRET', env.secret ?? '');
};

describe('a bulk translation plan where the control plane pays the model calls', () => {
  it.each([
    ['tier managed', { tier: 'managed' }],
    ['tier managed_pro', { tier: 'managed_pro' }],
    ['tier managed_max', { tier: 'managed_max' }],
    ['a tier under its old name and variable', { oldTier: 'eu' }],
    ['a tier the engine does not know', { tier: 'managed_ultra' }],
    ['no tier, but an instance id', { id: 'inst-1' }],
    ['no tier, but a control plane', { controlPlane: CP }],
  ])('is refused and records no run, so no judge is called, though the connection can write translations: %s', async (_what, env) => {
    instance(env);
    expect(await plan(WRITABLE)).toBe(HELD);
    expect(runs()).toEqual({ n: 0 });
  });

  it.each([
    ['no connection', { getByHostname: () => undefined }],
    ['a connection that never asked for the translation scopes', storeWith({ asked_scope: ['read_products', 'write_products'], granted_scope: ['read_products', 'write_products'] })],
    ['a connection confirmed under the product text', storeWith({ consent_version: SHOPIFY_CONSENT_VERSION })],
    ['a connection Shopify ended', storeWith({ state: 'revoked' })],
  ])('is refused before the connection is looked at, so none is offered to be changed: %s', async (_what, store) => {
    instance({ tier: 'managed', id: 'inst-1', controlPlane: CP, secret: 'fixture' });
    expect(await plan(store)).toBe(HELD);
    expect(runs()).toEqual({ n: 0 });
  });

  it.each([
    ['a plan that asks to be atomic', { atomic: true }],
    ['a plan without a host', { target_host: undefined }],
    ['a plan with a source filter', { source_filter: { a: 1 } }],
  ])('is refused before the form\'s rules are taught: %s', async (_what, over) => {
    instance({ tier: 'managed' });
    expect(await plan(WRITABLE, { ...TRANSLATION, ...over })).toBe(HELD);
    expect(runs()).toEqual({ n: 0 });
  });

  it('is refused with the same words where reading a store is switched off', async () => {
    instance({ tier: 'managed' });
    vi.stubEnv('LYNOX_FEATURE_SHOPIFY_BULK_READ', '0');
    expect(await plan(WRITABLE)).toBe(HELD);
  });

  it('is refused for a source list that is no plain object, which the plan would copy into one', async () => {
    instance({ tier: 'managed' });
    const list = Object.assign(Object.create({}) as Record<string, unknown>, TRANSLATION.source_list);
    expect(await plan(WRITABLE, { ...TRANSLATION, source_list: list })).toBe(HELD);
    expect(runs()).toEqual({ n: 0 });
  });
});

describe('what the hold leaves alone', () => {
  it.each([
    ['an instance with its own key', { tier: 'hosted', id: 'inst-1', controlPlane: CP }],
    ['an instance with its own key under the old tier name', { oldTier: 'starter', id: 'inst-1' }],
    ['a self-hosted instance', {}],
  ])('records the translation plan on %s', async (_what, env) => {
    instance(env);
    expect(await plan(WRITABLE)).toMatch(/^List dry run recorded/);
    expect(runs()).toEqual({ n: 1 });
  });

  it.each([
    ['product fields', { source_list: { form: 'shopify', after: { title: 'x' } } }],
    ['image alt texts', { source_list: { form: 'shopify_media', after: { alt: 'x' } } }],
    ['metafields', { source_list: { form: 'shopify_metafields', after: { 'metafield:custom.material': 'x' } } }],
  ])('answers a plan of %s on a managed instance as on a self-hosted one', async (_what, input) => {
    const answerOn = async (env: Parameters<typeof instance>[0]): Promise<string> => {
      instance(env);
      // The run id and the second the run was created differ between the two calls by nature.
      return (await plan(WRITABLE, input))
        .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, 'RUN')
        .replace(/created \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/gu, 'created TIME');
    };
    const selfHosted = await answerOn({});
    expect(selfHosted).toMatch(/^List dry run recorded/);
    expect(selfHosted).toContain('created TIME');
    expect(await answerOn({ tier: 'managed' })).toBe(selfHosted);
    expect(runs()).toEqual({ n: 2 });
  });
});
