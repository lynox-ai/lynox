import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Draws of six bytes (the store connection id) come from this queue while it holds any; every
// other draw, and every draw once it is empty, is the real one.
const draws = vi.hoisted(() => [] as Buffer[]);
vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>();
  const randomBytes = ((n: number) => (n === 6 && draws.length > 0 ? draws.shift()! : real.randomBytes(n))) as typeof real.randomBytes;
  return { ...real, default: { ...real, randomBytes }, randomBytes };
});

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn().mockResolvedValue([{ address: '1.2.3.4', family: 4 }]) },
}));

let lynoxDir: string;
vi.mock('../../core/config.js', () => ({ getLynoxDir: () => lynoxDir }));

import { apiSetupTool, storeConnectionId } from './api-setup.js';
import { ApiStore, accessTokenKey, type ApiProfile } from '../../core/api-store.js';
import { OAUTH_PRESETS } from '../../core/oauth-presets.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from '../../core/request-principal.js';
import { bindingsAsMigrated } from '../../../tests/helpers/vault-bindings.js';
import { testAuditLog } from '../../../tests/helpers/audit-log.js';

function agentFor(store: ApiStore, principal: RequestPrincipal = OWNER_PRINCIPAL, asked: string[] = []) {
  return {
    principal,
    sessionCounters: { httpRequests: 0 },
    promptUser: async (q: unknown): Promise<string> => { asked.push(String(q)); return 'allow'; },
    secretStore: { resolve: (): string | null => null, listNames: (): string[] => [] },
    toolContext: {
      auditLog: testAuditLog().log,
      apiStore: store,
      vaultNameBindings: bindingsAsMigrated(store),
      dataStore: null,
      taskManager: null,
      knowledgeLayer: null,
      runHistory: null,
      userConfig: {},
      tools: [],
      streamHandler: null,
      networkPolicy: undefined,
      allowedHosts: undefined,
      allowedWildcards: [],
      rateLimitProvider: null,
      hourlyRateLimit: Infinity,
      dailyRateLimit: Infinity,
      isolationEnvOverride: undefined,
      isolationMinimalEnv: false,
    },
  } as never;
}

const PINNED = OAUTH_PRESETS.get('shopify')?.adminApiVersion ?? '';
const NEUTRAL = /^store-[0-9a-f]{12}$/;

/** A store profile whose id the model took from the store's name, as it tends to. */
function storeProfile(id: string, shop = 'acme-goods', extra: Partial<ApiProfile> = {}): ApiProfile {
  return {
    id,
    name: 'Acme Goods',
    base_url: `https://${shop}.myshopify.com/admin/api/${PINNED}`,
    description: 'The admin API of one store',
    auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop }, scope: 'read_products' } },
    ...extra,
  };
}

const onHost = (store: ApiStore, host: string): ApiProfile[] => store.knownProfiles().filter((p) => new URL(p.base_url).hostname === host);

describe('api_setup: a new store connection is saved under an id the store does not name', () => {
  beforeEach(() => { lynoxDir = mkdtempSync(join(tmpdir(), 'lynox-store-id-')); });
  afterEach(() => { rmSync(lynoxDir, { recursive: true, force: true }); });

  it('a create saves the store under a neutral id, keeps its name, and names the id in the answer', async () => {
    const store = new ApiStore();
    const result = await apiSetupTool.handler({ action: 'create', profile: storeProfile('acme-goods') }, agentFor(store)) as string;
    const saved = onHost(store, 'acme-goods.myshopify.com');
    expect(saved).toHaveLength(1);
    const id = saved[0]!.id;
    expect(id).toMatch(NEUTRAL);
    expect(saved[0]!.name).toBe('Acme Goods');
    expect(store.storedProfile('acme-goods')).toBeUndefined();
    expect(existsSync(join(lynoxDir, 'apis', 'acme-goods.json'))).toBe(false);
    expect(result).toContain(`saved as "${id}", not "acme-goods"`);
    // The owner hears the name, not the id: the answer tells the model so.
    expect(result).toContain(`Use "${id}" from now on (connect, view, delete). When you tell the user about it, call it "Acme Goods". The id is only for tool calls.`);
    expect(result).toContain(`Created API profile "Acme Goods" (${id}).`);
  });

  it('an update under the id the model wrote, with no profile stored under it, is a new store too', async () => {
    const store = new ApiStore();
    await apiSetupTool.handler({ action: 'update', profile: storeProfile('acme-goods') }, agentFor(store));
    expect(onHost(store, 'acme-goods.myshopify.com').map((p) => p.id)).toEqual([expect.stringMatching(NEUTRAL)]);
  });

  it('a second create of the same store is refused, names the stored id and the way out, and leaves no second profile', async () => {
    const store = new ApiStore();
    const firstAsked: string[] = [];
    await apiSetupTool.handler({ action: 'create', profile: storeProfile('acme-goods') }, agentFor(store, OWNER_PRINCIPAL, firstAsked));
    const first = onHost(store, 'acme-goods.myshopify.com')[0]!.id;
    // Control: the first create of the store is asked about, so an empty list below means something.
    expect(firstAsked.length).toBeGreaterThan(0);
    for (const written of ['acme-goods', 'acme-goods-shop']) {
      const asked: string[] = [];
      const again = await apiSetupTool.handler({ action: 'create', profile: storeProfile(written, 'acme-goods', { description: 'edited' }) }, agentFor(store, OWNER_PRINCIPAL, asked)) as string;
      // Refused before any question: the user is not asked to accept a connection that is not saved.
      expect(asked, written).toEqual([]);
      expect(again, written).toContain(`api_profile "${first}" already maps to acme-goods.myshopify.com.`);
      expect(again, written).toContain(`Nothing was saved. Ask the user whether the existing connection with id "${first}" should be updated instead. To tell the user which connection that is, look it up with action view and call it by its name.`);
      expect(again, written).not.toContain('Acme Goods');
    }
    expect(store.knownProfiles().map((p) => [p.id, p.description])).toEqual([[first, 'The admin API of one store']]);
    expect(readdirSync(join(lynoxDir, 'apis')).filter((f) => f.endsWith('.json'))).toEqual([`${first}.json`]);
    // The way out the refusal names: an update of the stored id.
    await apiSetupTool.handler({ action: 'update', profile: storeProfile(first, 'acme-goods', { description: 'edited' }) }, agentFor(store));
    expect(store.knownProfiles().map((p) => [p.id, p.description])).toEqual([[first, 'edited']]);
  });

  it('a create whose sign-in record names another profile\'s vault name is checked as it is saved: without that record', async () => {
    const store = new ApiStore();
    await apiSetupTool.handler({ action: 'create', profile: storeProfile('beta-goods', 'beta-goods') }, agentFor(store));
    const other = onHost(store, 'beta-goods.myshopify.com')[0]!.id;
    const otherName = accessTokenKey(other);
    // Control: the name the record copies is one the other profile holds.
    expect(store.storedProfile(other)?.auth?.type).toBe('oauth2');
    const copied = { written: [{ name: otherName, fp: 'x' }] } as unknown as ApiProfile['oauth_grant'];
    const asked: string[] = [];
    const result = await apiSetupTool.handler({ action: 'create', profile: storeProfile('acme-goods', 'acme-goods', { oauth_grant: copied }) }, agentFor(store, OWNER_PRINCIPAL, asked)) as string;
    const saved = onHost(store, 'acme-goods.myshopify.com');
    expect(saved, result).toHaveLength(1);
    expect(saved[0]!.id).toMatch(NEUTRAL);
    expect(saved[0]!.oauth_grant?.written ?? []).toEqual([]);
    expect(result).not.toContain(other);
    expect(result).not.toContain(otherName);
    expect(asked.length).toBeGreaterThan(0);
    // A second store on the same host is still refused before any question, record or not.
    const againAsked: string[] = [];
    const again = await apiSetupTool.handler({ action: 'create', profile: storeProfile('acme-goods', 'acme-goods', { oauth_grant: copied }) }, agentFor(store, OWNER_PRINCIPAL, againAsked)) as string;
    expect(againAsked).toEqual([]);
    expect(again).toContain(`api_profile "${saved[0]!.id}" already maps to acme-goods.myshopify.com.`);
    expect(onHost(store, 'acme-goods.myshopify.com')).toHaveLength(1);
  });

  it('draws again when the drawn id is a profile the import waits to write', async () => {
    const store = new ApiStore();
    const waiting = storeProfile('store-aaaaaaaaaaaa', 'other-goods');
    vi.spyOn(store, 'waitingProfiles').mockReturnValue([waiting]);
    draws.push(Buffer.from('aaaaaaaaaaaa', 'hex'), Buffer.from('bbbbbbbbbbbb', 'hex'));
    try {
      await apiSetupTool.handler({ action: 'create', profile: storeProfile('acme-goods') }, agentFor(store));
    } finally { draws.length = 0; }
    expect(onHost(store, 'acme-goods.myshopify.com').map((p) => p.id)).toEqual(['store-bbbbbbbbbbbb']);
  });

  it('a store already stored under the written id keeps it', async () => {
    const store = new ApiStore();
    expect(store.save(storeProfile('acme-goods'), join(lynoxDir, 'apis')).ok).toBe(true);
    const result = await apiSetupTool.handler({ action: 'update', profile: storeProfile('acme-goods', 'acme-goods', { description: 'edited' }) }, agentFor(store)) as string;
    expect(onHost(store, 'acme-goods.myshopify.com').map((p) => [p.id, p.description])).toEqual([['acme-goods', 'edited']]);
    expect(result).not.toContain('gets its own id');
  });

  it('control: a profile that is not a store connection keeps the id the model wrote', async () => {
    const store = new ApiStore();
    const result = await apiSetupTool.handler({ action: 'create', profile: {
      id: 'acme-crm', name: 'Acme CRM', base_url: 'https://api.acme-crm.example.com/v1', description: 'd', auth: { type: 'bearer' },
      rate_limit: { requests_per_minute: 60 }, endpoints: [{ method: 'GET', path: '/items', description: 'List items' }], guidelines: ['Read only'], avoid: ['No writes'],
    } }, agentFor(store)) as string;
    expect(store.storedProfile('acme-crm')?.id).toBe('acme-crm');
    expect(result).not.toContain('gets its own id');
  });

  it('a mandate\'s create on the owner\'s store does not become an update of the owner\'s connection', async () => {
    const store = new ApiStore();
    await apiSetupTool.handler({ action: 'create', profile: storeProfile('acme-goods') }, agentFor(store));
    const owners = onHost(store, 'acme-goods.myshopify.com')[0]!;
    await apiSetupTool.handler({ action: 'create', profile: storeProfile('acme-goods', 'acme-goods', { description: 'the mandate\'s' }) }, agentFor(store, { kind: 'mandate', email: 'helper@example.org', mandateId: 'M-1' }));
    const saved = onHost(store, 'acme-goods.myshopify.com');
    expect(saved.map((p) => [p.id, p.description, p.created_by])).toEqual([[owners.id, owners.description, undefined]]);
  });

  it('the owner\'s create on a store only a mandate connected does not take the mandate\'s connection over', async () => {
    const store = new ApiStore();
    expect(store.save(storeProfile('store-0123456789ab', 'acme-goods', { created_by: 'mandate:helper@example.org' }), join(lynoxDir, 'apis')).ok).toBe(true);
    await apiSetupTool.handler({ action: 'create', profile: storeProfile('acme-goods', 'acme-goods', { description: 'the owner\'s' }) }, agentFor(store));
    const saved = onHost(store, 'acme-goods.myshopify.com');
    expect(saved.map((p) => [p.id, p.description, p.created_by])).toEqual([['store-0123456789ab', 'The admin API of one store', 'mandate:helper@example.org']]);
  });
});

describe('storeConnectionId', () => {
  const known = [storeProfile('store-aaaaaaaaaaaa', 'other-shop')];

  it('draws again when the id is taken, and refuses after eight draws', () => {
    const draws = ['aaaaaaaaaaaa', 'bbbbbbbbbbbb'];
    expect(storeConnectionId(storeProfile('acme-goods'), known, () => draws.shift()!)).toBe('store-bbbbbbbbbbbb');
    expect(() => storeConnectionId(storeProfile('acme-goods'), known, () => 'aaaaaaaaaaaa')).toThrow('no free id');
  });

  it('gives a store on a host another store already holds a new id of its own, never the stored one', () => {
    const stored = storeProfile('store-cccccccccccc');
    expect(storeConnectionId(storeProfile('acme-goods'), [stored], () => 'dddddddddddd')).toBe('store-dddddddddddd');
  });

  it('keeps an id already stored, also when the stored profile is no store connection yet', () => {
    const stored: ApiProfile = { id: 'acme-goods', name: 'n', base_url: 'https://acme-goods.myshopify.com/admin', description: 'd', auth: { type: 'bearer' } };
    expect(storeConnectionId(storeProfile('acme-goods'), [stored], () => 'eeeeeeeeeeee')).toBeUndefined();
  });

  it('leaves a profile that is no store connection alone', () => {
    expect(storeConnectionId({ id: 'acme-crm', name: 'n', base_url: 'https://api.acme-crm.example.com', description: 'd' }, known)).toBeUndefined();
  });
});
