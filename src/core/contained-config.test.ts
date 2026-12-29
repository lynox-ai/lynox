import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { containedConfigView, type ContainedConfigEngine } from './contained-config.js';
import { setContainmentErasureForTests } from './containment-erasure.js';
import { DATAFORSEO_HOST } from './dataforseo-endpoints.js';
import type { ToolContext } from './tool-context.js';
import type { ApiProfile, LynoxUserConfig } from '../types/index.js';

const ENV = ['LYNOX_FEATURE_CONTAINED_TOOLS', 'LYNOX_SHOPIFY_EXCHANGE', 'LYNOX_BILLING_TIER', 'LYNOX_TIER'] as const;
let saved: Record<string, string | undefined>;
let restoreErasure: (() => void) | null = null;

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
});
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  restoreErasure?.(); restoreErasure = null;
});

const SPLIT = { type: 'basic', basic_format: 'user_pass_split' };
const ADMITTED = { networkPolicy: 'allow-list', allowedHosts: new Set([DATAFORSEO_HOST]), allowedWildcards: [], enforceHttps: true };
const shop: ApiProfile = {
  id: 'shop', name: 'Store', base_url: 'https://acme.myshopify.com', description: 'store',
  auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop: 'acme' }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } },
  custom_endpoint_ack: { accepted: true, hosts: ['acme.myshopify.com'], accepted_at: '2026-10-18T00:00:00.000Z' },
} as ApiProfile;
const other: ApiProfile = { id: 'other', name: 'Other', base_url: 'https://api.example.org', description: 'other', auth: { type: 'bearer' } } as ApiProfile;

interface Setup {
  sidecar?: boolean;
  cards?: boolean;
  dfsAuth?: unknown;
  policy?: Record<string, unknown>;
  profiles?: ApiProfile[];
  baseUrl?: string;
}

function engine(s: Setup = {}): ContainedConfigEngine {
  const profiles = s.profiles ?? [];
  const tc = {
    ...(s.policy ?? ADMITTED),
    shellIsolation: { kind: s.sidecar === false ? 'local' : 'sidecar' },
    keywordCards: s.cards === false ? null : ({} as object),
    apiStore: {
      getAll: () => profiles,
      getByHostname: (h: string) => (h === DATAFORSEO_HOST && s.dfsAuth !== undefined ? { id: 'dfs', auth: s.dfsAuth } : undefined),
    },
  } as unknown as ToolContext;
  const uc = { provider: 'anthropic', ...(s.baseUrl === undefined ? {} : { api_base_url: s.baseUrl }) } as LynoxUserConfig;
  return { config: {}, getUserConfig: () => uc, getToolContext: () => tc };
}

describe('what the config says about a chat that read a store', () => {
  it('keeps store data only with the switch on and the shell in the sidecar', () => {
    expect(containedConfigView(engine()).keeps).toBe(false);
    process.env['LYNOX_FEATURE_CONTAINED_TOOLS'] = '1';
    expect(containedConfigView(engine()).keeps).toBe(true);
    expect(containedConfigView(engine({ sidecar: false })).keeps).toBe(false);
  });

  it('opens the DataForSEO way only with the cards, a fitting sign-in and the host admitted', () => {
    expect(containedConfigView(engine({ dfsAuth: SPLIT })).keyword_way).toBe(true);
    expect(containedConfigView(engine({ dfsAuth: SPLIT, cards: false })).keyword_way).toBe(false);
    expect(containedConfigView(engine({})).keyword_way).toBe(false);
    expect(containedConfigView(engine({ dfsAuth: { type: 'basic' } })).keyword_way).toBe(false);
    expect(containedConfigView(engine({ dfsAuth: SPLIT, policy: { networkPolicy: 'deny-all', allowedHosts: undefined, allowedWildcards: [], enforceHttps: true } })).keyword_way).toBe(false);
  });

  it('says the deletion only while removing a store connection erases', () => {
    expect(containedConfigView(engine()).erasure).toBe(false);
    restoreErasure = setContainmentErasureForTests(true);
    expect(containedConfigView(engine()).erasure).toBe(true);
  });

  it('names Mistral only with the list applying, the pool keys and a store connection', () => {
    const mistral = { profiles: [other, shop], baseUrl: 'https://api.mistral.ai/v1' };
    process.env['LYNOX_SHOPIFY_EXCHANGE'] = '1';
    process.env['LYNOX_BILLING_TIER'] = 'managed';
    expect(containedConfigView(engine(mistral)).mistral_store).toBe(true);
    expect(containedConfigView(engine({ ...mistral, baseUrl: 'https://api.anthropic.com' })).mistral_store).toBe(false);
    expect(containedConfigView(engine({ ...mistral, baseUrl: undefined })).mistral_store).toBe(false);
    expect(containedConfigView(engine({ ...mistral, profiles: [other] })).mistral_store).toBe(false);
    process.env['LYNOX_BILLING_TIER'] = 'self_hosted';
    expect(containedConfigView(engine(mistral)).mistral_store).toBe(false);
    process.env['LYNOX_BILLING_TIER'] = 'managed';
    delete process.env['LYNOX_SHOPIFY_EXCHANGE'];
    expect(containedConfigView(engine(mistral)).mistral_store).toBe(false);
  });
});
