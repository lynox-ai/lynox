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
const TEXT = { type: 'string', maxLength: 255 };
const judge = (schema: Record<string, unknown>): Record<string, unknown> => ({ rule: 'Translate faithfully.', schema, context: [...TRANSLATION_CONTEXT_FIELDS] });
const translation = (schema: Record<string, unknown>): Record<string, unknown> => ({ source_list: { form: 'shopify_translation', locale: 'fr' }, judge: judge(schema) });
// Word for word: the refusal is prompt surface (U-794).
const HELD = 'Error: The bulk run cannot write translations of the product description: this is not available right now. Translations of the title, the SEO title and the SEO description are not affected. Tell the user this in one sentence. You may offer to translate a few product descriptions in this chat so that they can enter them in Shopify themselves. Do not say when it will be available. Do not suggest changing or reconnecting the Shopify connection, because that does not change it.';

let dir: string;
let engineDb: EngineDb;
let ledger: BulkLedger;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'lynox-description-hold-')));
  engineDb = new EngineDb(join(dir, 'engine.db'), 'test-vault-key');
  ledger = new BulkLedger(engineDb, null);
  vi.stubEnv('LYNOX_FEATURE_SHOPIFY_BULK_READ', '1');
});
afterEach(() => {
  vi.unstubAllEnvs();
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
});

const plan = (input: Record<string, unknown>, store: unknown = WRITABLE): Promise<string> =>
  bulkPlanAnswer({ target_system: 'http', target_host: HOST, ...input } as Parameters<typeof bulkPlanTool.handler>[0],
    { toolContext: { bulkLedger: ledger, apiStore: store, storeBindingDigest: () => 'digest' }, currentThreadId: 'thread-1', principal: OWNER_PRINCIPAL } as unknown as IAgent);
const runs = (): unknown => engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_runs').get();

describe('a bulk translation plan that names the product description', () => {
  it.each([
    ['alone', translation({ tr_body_html: TEXT })],
    ['under the product form\'s name for it', translation({ descriptionHtml: TEXT })],
    ['under the plain word', translation({ description: TEXT })],
    ['under the store\'s name for it', translation({ body_html: TEXT })],
    ['under a name made after its neighbours', translation({ tr_description: TEXT })],
    ['longer than another text may be', translation({ tr_body_html: { type: 'string', maxLength: 20000 } })],
    ['beside another field', translation({ tr_title: TEXT, tr_body_html: TEXT })],
    ['inside a JSON schema', translation({ type: 'object', properties: { tr_body_html: TEXT }, required: ['tr_body_html'] })],
    ['with a definition the judge would refuse', translation({ tr_body_html: 'text' })],
    ['in a schema that is no plain object, which the judge would read', translation(Object.assign(Object.create({}) as Record<string, unknown>, { tr_body_html: TEXT }))],
    ['in an after-state', { source_list: { form: 'shopify_translation', locale: 'fr', after: { tr_body_html: '<p>Huile</p>' } } }],
  ])('is refused and records no run, so nothing is read and no judge is called, though the connection can write translations: %s', async (_what, input) => {
    expect(await plan(input)).toBe(HELD);
    expect(runs()).toEqual({ n: 0 });
  });

  it.each([
    ['an instance with its own key', 'hosted'],
    ['an instance with its own key under the old tier name', 'starter'],
    ['a self-hosted instance', ''],
  ])('is refused on %s', async (_what, tier) => {
    vi.stubEnv('LYNOX_BILLING_TIER', tier);
    expect(await plan(translation({ tr_body_html: TEXT }))).toBe(HELD);
    expect(runs()).toEqual({ n: 0 });
  });

  it.each([
    ['no connection', { getByHostname: () => undefined }],
    ['a connection that never asked for the translation scopes', storeWith({ asked_scope: ['read_products', 'write_products'], granted_scope: ['read_products', 'write_products'] })],
    ['a connection confirmed under the product text', storeWith({ consent_version: SHOPIFY_CONSENT_VERSION })],
    ['a connection Shopify ended', storeWith({ state: 'revoked' })],
  ])('is refused before the connection is looked at, so none is offered to be changed: %s', async (_what, store) => {
    expect(await plan(translation({ tr_body_html: TEXT }), store)).toBe(HELD);
    expect(runs()).toEqual({ n: 0 });
  });

  it('is refused as every translation plan is where the control plane pays, not for the description alone', async () => {
    // The answer for the description says the titles are not affected, which is untrue there.
    vi.stubEnv('LYNOX_BILLING_TIER', 'managed');
    const all = await plan(translation({ tr_title: TEXT }));
    expect(all).toContain('cannot write translations: this is not available on this instance yet');
    expect(await plan(translation({ tr_body_html: TEXT }))).toBe(all);
    expect(runs()).toEqual({ n: 0 });
  });

  it('is refused as any other plan of a store where reading one is switched off', async () => {
    vi.stubEnv('LYNOX_FEATURE_SHOPIFY_BULK_READ', '0');
    const switchedOff = await plan(translation({ tr_title: TEXT }));
    expect(switchedOff).toContain('switched off on this instance');
    expect(await plan(translation({ tr_body_html: TEXT }))).toBe(switchedOff);
  });

  it('is offered by none of the refusals that teach the form', async () => {
    for (const input of [translation({ tr_handle: TEXT }), translation({ tr_title: TEXT, tr_meta_title: TEXT }), { source_list: { form: 'shopify_translation', locale: 'fr' } }]) {
      const answer = await plan(input);
      expect(answer).toContain('Form shopify_translation plans translations of the products');
      expect(answer).not.toContain('tr_body_html');
    }
  });
});

describe('what the hold leaves alone', () => {
  it('answers a title plan whose schema carries a note with the form\'s rules', async () => {
    const answer = await plan(translation({ description: 'French product title', tr_title: TEXT }));
    expect(answer).toContain('Form shopify_translation plans translations of the products');
    expect(answer).not.toContain('product description');
    expect(runs()).toEqual({ n: 0 });
  });

  it.each(['tr_title', 'tr_meta_title', 'tr_meta_description'])('records a translation plan of %s', async (field) => {
    vi.stubEnv('LYNOX_BILLING_TIER', '');
    vi.stubEnv('LYNOX_MANAGED_MODE', '');
    vi.stubEnv('LYNOX_MANAGED_INSTANCE_ID', '');
    vi.stubEnv('LYNOX_MANAGED_CONTROL_PLANE_URL', '');
    vi.stubEnv('LYNOX_HTTP_SECRET', '');
    expect(await plan(translation({ [field]: TEXT }))).toMatch(/^List dry run recorded/);
    expect(runs()).toEqual({ n: 1 });
  });

  it('records a plan that rewrites the product description itself', async () => {
    expect(await plan({ source_list: { form: 'shopify' }, judge: { rule: 'Shorten it.', schema: { descriptionHtml: { type: 'string', maxLength: 2000 } } } })).toMatch(/^List dry run recorded/);
    expect(runs()).toEqual({ n: 1 });
  });
});
