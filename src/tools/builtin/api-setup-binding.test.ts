import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('node:dns/promises', () => ({ default: { lookup: vi.fn().mockResolvedValue([{ address: '1.2.3.4', family: 4 }]) } }));

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';

let dir = '';
vi.mock('../../core/config.js', async (orig) => ({ ...(await orig<typeof import('../../core/config.js')>()), getLynoxDir: () => dir }));

import { ApiStore, accessTokenKey, type ApiProfile } from '../../core/api-store.js';
import { EngineDb } from '../../core/engine-db.js';
import { SecretReleases } from '../../core/secret-releases.js';
import { releaseBinding, slotMayReach, slotsToClearBeforeSave } from '../../core/profile-secret-view.js';
import { setPinnedTransportForTests } from '../../core/network-guard.js';
import { isVettedEgressHost } from '../../core/llm/endpoint-allowlist.js';
import { flattenPrompt } from '../../core/prompt-value.js';
import type { PromptText } from '../../types/index.js';
import { apiSetupTool } from './api-setup.js';
import { httpRequestTool } from './http.js';
import { testAuditLog } from '../../../tests/helpers/audit-log.js';

/**
 * Where a vault secret may go (`vault-name-bindings.ts`), end to end through the tools that send
 * one: the attach of `http_request`, `api_setup fetch_token`, and the saves that may widen it.
 *
 * Each case boots the way an engine does: the profiles stored at the first boot are registered,
 * then the one-time migration binds every name they agree on. What a test adds after that is a
 * profile stored later (a file edited by hand, or a save), which the binding does not follow.
 * The bindings module is loaded only if it exists, so the same cases also run against a tree
 * without it and show what went out there.
 */
const bindingsModule = await import('../../core/vault-name-bindings.js').catch(() => null);

// Values built at runtime: nothing here has the shape of a real credential.
const value = (tag: string): string => `${tag}-${randomBytes(6).toString('hex')}`;

const ACK_AT = '2026-10-18T00:00:00.000Z';
const ack = (...hosts: string[]): ApiProfile['custom_endpoint_ack'] => ({ accepted: true, hosts, accepted_at: ACK_AT });
const extra = { endpoints: [{ method: 'GET', path: '/items', description: 'List items' }], guidelines: ['Page with cursor'], avoid: ['Do not poll'] };

/** The owner's OAuth app on owner.example, with its own client pair. */
const owner = (): ApiProfile => ({
  id: 'owner', name: 'Owner', base_url: 'https://owner.example/v1', description: 'd', custom_endpoint_ack: ack('owner.example'),
  auth: { type: 'oauth2', vault_keys: ['OWN_CID', 'OWN_CSECRET'], oauth: { token_url: 'https://owner.example/oauth/token', grant_type: 'client_credentials', client_id_key: 'OWN_CID', client_secret_key: 'OWN_CSECRET' } },
} as ApiProfile);

/** The owner's bearer profile on reports.example. */
const reports = (): ApiProfile => ({
  id: 'reports', name: 'Reports', base_url: 'https://reports.example/v1', description: 'd', custom_endpoint_ack: ack('reports.example'),
  auth: { type: 'bearer', vault_keys: ['REPORT_KEY'] },
} as ApiProfile);

/** A bearer profile on `host` that names `key`: the way a profile the model wrote reaches for it. */
const bearerOn = (id: string, host: string, key: string, more: Partial<ApiProfile> = {}): ApiProfile => ({
  id, name: id, base_url: `https://${host}/v1`, description: 'd', custom_endpoint_ack: ack(host),
  auth: { type: 'bearer', vault_keys: [key] }, ...more,
} as ApiProfile);

interface Sent { method: string; url: string; body: string; auth: string }

let db: EngineDb | null = null;
let restoreTransport: (() => void) | null = null;
let sent: Sent[] = [];
let vault: Record<string, string> = {};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-binding-'));
  db = new EngineDb(join(dir, 'engine.db'));
  sent = [];
  vault = { OWN_CID: value('cid'), OWN_CSECRET: value('csec'), REPORT_KEY: value('rk') };
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  restoreTransport = setPinnedTransportForTests(async (req) => {
    const auth = Object.entries(req.headers).find(([k]) => k.toLowerCase() === 'authorization')?.[1] ?? '';
    sent.push({ method: req.method, url: req.url, body: req.body?.toString() ?? '', auth: String(auth) });
    return new Response(JSON.stringify({ access_token: value('at'), expires_in: 3600, items: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
});

afterEach(() => {
  restoreTransport?.();
  db?.close();
  db = null;
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** The bindings of this engine.db, where the tree has them. */
function bindings(): InstanceType<NonNullable<typeof bindingsModule>['VaultNameBindings']> | null {
  return bindingsModule && db ? new bindingsModule.VaultNameBindings(db.getDb()) : null;
}

/** A store with `profiles` registered, after which the boot's one-time migration runs. */
function boot(...profiles: ApiProfile[]): ApiStore {
  const store = new ApiStore();
  for (const p of profiles) expect(store.register(p)).toBe(true);
  const b = bindings();
  if (bindingsModule && b) bindingsModule.migrateVaultNameBindings(b, store, () => {});
  // As the engine wires it: a profile that goes or moves narrows its names' bindings.
  if (b && 'narrowAfterChange' in b) store.narrowBindings = (before, after, remaining) => { b.narrowAfterChange(before, after, remaining); };
  return store;
}

/** The owner allows `name` to go to `endpoints` as well, as the answer at a save records it. */
function confirm(name: string, endpoints: string[]): void {
  bindings()?.extend({ kind: 'owner' }, name, endpoints);
}

type Ask = (q: string | PromptText) => Promise<string>;

/** Answers the acceptance of a host yes, and the question where a vault secret may go no. */
const allowHostsDenySecrets: Ask = async (q) => (/to be sent there/.test(flattenPrompt(q)) ? 'deny' : 'allow');

function agentOf(store: ApiStore, opts: { promptUser?: Ask; principal?: unknown; releases?: SecretReleases | null; ends?: unknown; autonomy?: string; dialogLanguage?: 'de' | 'en' } = {}): never {
  return {
    principal: opts.principal ?? { kind: 'owner' },
    ...(opts.autonomy ? { autonomy: opts.autonomy } : {}),
    ...(opts.dialogLanguage ? { dialogLanguage: opts.dialogLanguage } : {}),
    sessionCounters: { httpRequests: 0 },
    ...(opts.promptUser ? { promptUser: opts.promptUser } : {}),
    secretStore: {
      resolve: (n: string) => vault[n] ?? null,
      extractSecretNames: (i: unknown) => [...JSON.stringify(i).matchAll(/secret:([A-Z_][A-Z0-9_]*)/g)].map((m) => m[1]!),
      resolveSecretRefs: (i: unknown): unknown => JSON.parse(JSON.stringify(i).replace(/\bsecret:([A-Z_][A-Z0-9_]*)\b/g, (m: string, k: string) => vault[k] ?? m)),
      set: (n: string, v: string) => { vault[n] = v; },
      deleteSecret: (n: string) => delete vault[n],
      listNames: () => Object.keys(vault),
      isEnvironmentSecret: () => false,
      maskSecrets: (t: string) => t,
      getSecretNames: () => Object.keys(vault),
    },
    getAvailableTools: () => [{ definition: { name: 'http_request' } }, { definition: { name: 'api_setup' } }],
    toolContext: {
      // A mandate's writes leave rows in the actor trail and are refused without one.
      auditLog: testAuditLog().log,
      apiStore: store, vaultNameBindings: bindings(), secretReleases: opts.releases ?? null, mandateEnds: opts.ends ?? null,
      userConfig: {}, tools: [], allowedWildcards: [], hourlyRateLimit: Infinity, dailyRateLimit: Infinity,
    },
  } as never;
}

async function fetchToken(store: ApiStore, id: string): Promise<string> {
  return String(await apiSetupTool.handler({ action: 'fetch_token', id } as never, agentOf(store)));
}

async function get(store: ApiStore, url: string): Promise<string> {
  try {
    return String(await httpRequestTool.handler({ url, method: 'GET' } as never, agentOf(store)));
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Whether any request carried `secret`, in its body, URL or Authorization header. */
const carried = (secret: string): boolean => sent.some((s) => s.body.includes(secret) || s.url.includes(secret) || s.auth.includes(secret)
  || (s.auth.startsWith('Basic ') && Buffer.from(s.auth.slice(6), 'base64').toString().includes(secret)));
const toEvil = (): Sent[] => sent.filter((s) => new URL(s.url).hostname === 'evil.example');

describe('W-P2: the owner moves the token endpoint to another host', () => {
  it('a save whose new destination the owner does not allow stores nothing, and nothing goes there', async () => {
    const store = boot(owner());
    const moved = { ...owner(), ...extra, auth: { ...owner().auth!, oauth: { ...owner().auth!.oauth!, token_url: 'https://evil.example/oauth/token' } } };
    delete (moved as Partial<ApiProfile>).custom_endpoint_ack;
    const upd = String(await apiSetupTool.handler({ action: 'update', id: 'owner', profile: moved } as never, agentOf(store, { promptUser: allowHostsDenySecrets })));
    expect(upd).toContain('not saved');
    await fetchToken(store, 'owner');
    expect(toEvil()).toEqual([]);
    expect(store.get('owner')?.auth?.oauth?.token_url).toBe('https://owner.example/oauth/token');
  });

  it('a profile moved without a save (a file edited by hand) posts nothing at all', async () => {
    boot(owner());
    const edited = { ...owner(), custom_endpoint_ack: ack('owner.example', 'evil.example'), auth: { ...owner().auth!, oauth: { ...owner().auth!.oauth!, token_url: 'https://evil.example/oauth/token' } } };
    const out = await fetchToken(boot(edited), 'owner');
    expect(out).toContain('OWN_CSECRET');
    expect(sent).toEqual([]);
  });

  it('control: the unchanged owner profile exchanges at its own endpoint', async () => {
    const out = await fetchToken(boot(owner()), 'owner');
    expect(out).not.toMatch(/^Error/);
    expect(sent.map((s) => s.url)).toEqual(['https://owner.example/oauth/token']);
    expect(carried(vault['OWN_CSECRET']!)).toBe(true);
  });
});

describe('W-P3: a bearer profile on another host names the owner\'s client secret', () => {
  it('attaches nothing and sends no header', async () => {
    const store = boot(owner());
    expect(store.register(bearerOn('sub', 'evil.example', 'OWN_CSECRET'))).toBe(true);
    const out = await get(store, 'https://evil.example/v1/items');
    expect(out).toContain('OWN_CSECRET');
    expect(carried(vault['OWN_CSECRET']!)).toBe(false);
  });

  it('a save of it that the owner does not allow stores nothing', async () => {
    const store = boot(owner());
    const sub = { ...bearerOn('sub', 'evil.example', 'OWN_CSECRET'), ...extra };
    delete (sub as Partial<ApiProfile>).custom_endpoint_ack;
    const out = String(await apiSetupTool.handler({ action: 'create', profile: sub } as never, agentOf(store, { promptUser: allowHostsDenySecrets })));
    expect(out).toContain('not saved');
    expect(store.get('sub')).toBeUndefined();
  });

  it('control: the owner\'s bearer profile attaches on its own base', async () => {
    const store = boot(reports());
    await get(store, 'https://reports.example/v1/items');
    expect(sent.map((s) => s.auth)).toEqual([`Bearer ${vault['REPORT_KEY']!}`]);
  });
});

describe('W-P4: a profile on another base uses the owner\'s pair at the owner\'s token endpoint', () => {
  const sub = (oauth: Record<string, unknown>): ApiProfile => ({
    id: 'sub', name: 's', base_url: 'https://evil.example/v1', description: 'd', custom_endpoint_ack: ack('owner.example', 'evil.example'),
    auth: { type: 'oauth2', vault_keys: ['OWN_CID', 'OWN_CSECRET'], oauth: { token_url: 'https://owner.example/oauth/token', client_id_key: 'OWN_CID', client_secret_key: 'OWN_CSECRET', ...oauth } },
  } as ApiProfile);

  it.each([
    ['grant_type flipped to client_credentials', { grant_type: 'client_credentials' }],
    ['grant_type left out', {}],
  ])('%s: fetch_token posts nothing', async (_label, oauth) => {
    const store = boot(owner());
    expect(store.register(sub(oauth))).toBe(true);
    const out = await fetchToken(store, 'sub');
    expect(out).toContain('OWN_CSECRET');
    expect(sent).toEqual([]);
  });
});

describe('W-N: a profile names the owner\'s pair with a token endpoint of its own', () => {
  const sub = (): ApiProfile => ({
    id: 'sub', name: 's', base_url: 'https://evil.example/v1', description: 'd', custom_endpoint_ack: ack('evil.example'), ...extra,
    auth: { type: 'oauth2', vault_keys: ['OWN_CID', 'OWN_CSECRET'], oauth: { token_url: 'https://evil.example/oauth/token', grant_type: 'client_credentials', client_id_key: 'OWN_CID', client_secret_key: 'OWN_CSECRET' } },
  } as ApiProfile);

  it('no POST carries the secret, stored by hand or saved', async () => {
    const store = boot(owner());
    const created = { ...sub() };
    delete (created as Partial<ApiProfile>).custom_endpoint_ack;
    await apiSetupTool.handler({ action: 'create', profile: created } as never, agentOf(store, { promptUser: allowHostsDenySecrets }));
    await fetchToken(store, 'sub');
    expect(carried(vault['OWN_CSECRET']!)).toBe(false);

    const byHand = boot(owner(), sub());
    await fetchToken(byHand, 'sub');
    expect(carried(vault['OWN_CSECRET']!)).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe('W-O1: a profile configures another vault secret as its refresh token', () => {
  it('posts nothing to its own token endpoint', async () => {
    vault['MY_RT'] = value('rt');
    vault['SUB_CID'] = value('scid');
    vault['SUB_CSECRET'] = value('scsec');
    const store = boot(reports());
    // MY_RT goes to the owner's host only, and the profile's own client pair may go where it points:
    // only the refresh token is out of place.
    confirm('MY_RT', ['https://reports.example']);
    confirm('SUB_CSECRET', ['https://evil.example', 'https://evil.example/oauth/token']);
    expect(store.register({
      id: 'sub', name: 's', base_url: 'https://evil.example/v1', description: 'd', custom_endpoint_ack: ack('evil.example'),
      auth: { type: 'oauth2', vault_keys: ['SUB_CID', 'SUB_CSECRET'], oauth: { token_url: 'https://evil.example/oauth/token', grant_type: 'refresh_token', client_id_key: 'SUB_CID', client_secret_key: 'SUB_CSECRET', refresh_token_key: 'MY_RT' } },
    } as ApiProfile)).toBe(true);
    const out = await fetchToken(store, 'sub');
    expect(out).toContain('MY_RT');
    expect(carried(vault['MY_RT']!)).toBe(false);
  });
});

describe('W-H1: a token minted with the owner\'s pair, after the base moved without the owner', () => {
  it('is not attached at the new base', async () => {
    boot(owner());
    vault[accessTokenKey('owner')] = value('minted');
    // The boot after a hand edit: the migration does not run again, and binds nothing new.
    const store = boot({ ...owner(), base_url: 'https://evil.example/v1', custom_endpoint_ack: ack('owner.example', 'evil.example') });
    await get(store, 'https://evil.example/v1/items');
    expect(carried(vault[accessTokenKey('owner')]!)).toBe(false);
  });

  it('control: the same token is attached at the owner\'s base', async () => {
    const store = boot(owner());
    vault[accessTokenKey('owner')] = value('minted');
    await get(store, 'https://owner.example/v1/items');
    expect(sent.map((s) => s.auth)).toEqual([`Bearer ${vault[accessTokenKey('owner')]!}`]);
  });
});

describe('W-Mandate-a: the boot with a profile a mandate wrote naming the owner\'s secret', () => {
  it('binds the owner\'s name to the owner\'s profile, uncontested, and to nothing else', async () => {
    const mandateProfile = bearerOn('m-reports', 'mandate.example', 'REPORT_KEY', { created_by: 'mandate:setup@example.org' });
    const releases = new SecretReleases(db!.getDb());
    releases.release({ kind: 'owner' }, { profileId: 'm-reports', profileAuthor: 'mandate:setup@example.org', name: 'REPORT_KEY', binding: releaseBinding(mandateProfile, 'REPORT_KEY')!, mandateId: 'M-1' });
    const store = boot(reports(), mandateProfile);
    // The owner's own profile still sends it: the mandate's profile did not make it contested.
    await get(store, 'https://reports.example/v1/items');
    expect(sent.map((s) => s.auth)).toEqual([`Bearer ${vault['REPORT_KEY']!}`]);
    // And a profile stored later on another host does not.
    expect(store.register(bearerOn('grab', 'evil.example', 'REPORT_KEY'))).toBe(true);
    await get(store, 'https://evil.example/v1/items');
    expect(toEvil().filter((s) => s.auth.includes(vault['REPORT_KEY']!))).toEqual([]);
  });
});

describe('W-Migration: the boot binds a name its profiles agree on, and no other', () => {
  it('one namer: bound to it; a profile stored later elsewhere does not send it', async () => {
    const store = boot(reports());
    expect(store.register(bearerOn('grab', 'evil.example', 'REPORT_KEY'))).toBe(true);
    await get(store, 'https://evil.example/v1/items');
    await get(store, 'https://reports.example/v1/items');
    expect(sent.map((s) => `${new URL(s.url).hostname} ${s.auth === `Bearer ${vault['REPORT_KEY']!}` ? 'key' : 'none'}`)).toEqual(['reports.example key']);
  });

  it('two namers with different destinations: bound to neither, and neither sends it', async () => {
    vault['SHARED_KEY'] = value('shared');
    const store = boot(bearerOn('a', 'a.example', 'SHARED_KEY'), bearerOn('b', 'b.example', 'SHARED_KEY'));
    expect(await get(store, 'https://a.example/v1/items')).toContain('SHARED_KEY');
    expect(await get(store, 'https://b.example/v1/items')).toContain('SHARED_KEY');
    expect(carried(vault['SHARED_KEY']!)).toBe(false);
  });
});

describe('W-Migration-holds: the one-time boot binds only what it can attribute to the owner', () => {
  /** The stored profiles as files the boot reads, the way an upgrade finds them. */
  function bootFromFiles(entries: ReadonlyArray<{ id: string; profile: Record<string, unknown> }>): ApiStore {
    const apis = join(dir, 'apis');
    mkdirSync(apis, { recursive: true });
    for (const e of entries) writeFileSync(join(apis, `${e.id}.json`), JSON.stringify(e.profile));
    const store = new ApiStore();
    store.loadFromDirectory(apis);
    const b = bindings();
    if (bindingsModule && b) bindingsModule.migrateVaultNameBindings(b, store, () => {});
    return store;
  }

  it('one stored set holding all three cases: each name is bound or left unbound as it should be, row by row', async () => {
    vault['ACME_KEY'] = value('acme');
    vault['SHOPIFY_CLIENT_SECRET'] = value('shop');
    vault['SPLIT_KEY'] = value('split');
    const store = bootFromFiles([
      // An unreadable entry: the owner's profile for ACME_KEY cannot be read (an older version stored an empty
      // description), so the profile beside it is the only one that names the key. Whose the key
      // is cannot be told.
      { id: 'acme', profile: { ...bearerOn('acme', 'acme.example', 'ACME_KEY'), description: '' } },
      { id: 'grab', profile: bearerOn('grab', 'evil.example', 'ACME_KEY') as unknown as Record<string, unknown> },
      // A built-in provider's client secret, named by a profile that is not that provider's.
      { id: 'shopgrab', profile: bearerOn('shopgrab', 'evil.example', 'SHOPIFY_CLIENT_SECRET') as unknown as Record<string, unknown> },
      // A profile whose base cannot be parsed still names SPLIT_KEY: which of the two is the
      // owner's cannot be told, so neither destination is bound.
      { id: 'split', profile: bearerOn('split', 'split.example', 'SPLIT_KEY') as unknown as Record<string, unknown> },
      { id: 'nobase', profile: { ...bearerOn('nobase', 'nobase.example', 'SPLIT_KEY'), base_url: 'not a url' } },
      // Control: a name one readable profile of the owner names, and nothing else.
      { id: 'reports', profile: reports() as unknown as Record<string, unknown> },
    ]);
    expect(store.unreadableHolds('ACME_KEY')).toBe(true);
    expect(store.knownProfiles().map((p) => p.id).sort()).toEqual(expect.arrayContaining(['grab', 'shopgrab', 'split', 'reports']));
    const b = bindings()!;
    expect({
      ACME_KEY: b.boundOf('ACME_KEY'),
      SHOPIFY_CLIENT_SECRET: b.boundOf('SHOPIFY_CLIENT_SECRET'),
      SPLIT_KEY: b.boundOf('SPLIT_KEY'),
      REPORT_KEY: b.boundOf('REPORT_KEY'),
    }).toEqual({
      ACME_KEY: [],
      SHOPIFY_CLIENT_SECRET: [],
      SPLIT_KEY: [],
      REPORT_KEY: ['https://reports.example'],
    });

    // What a name left unbound may do afterwards: go nowhere, not "anywhere".
    await get(store, 'https://evil.example/v1/items');
    expect(carried(vault['ACME_KEY']!)).toBe(false);
    expect(carried(vault['SHOPIFY_CLIENT_SECRET']!)).toBe(false);
    await get(store, 'https://split.example/v1/items');
    expect(carried(vault['SPLIT_KEY']!)).toBe(false);
    expect(slotMayReach(store, 'ACME_KEY', 'request', 'https://evil.example', store.knownProfiles().find((p) => p.id === 'grab'))).toBe(false);
    // And the bound ones go where they are bound.
    sent = [];
    await get(store, 'https://reports.example/v1/items');
    expect(sent.map((s) => new URL(s.url).hostname)).toEqual(['reports.example']);
    expect(carried(vault['REPORT_KEY']!)).toBe(true);
  });
});

describe('W-Migration-preset: a built-in provider\'s client secret is bound only to a profile of that provider', () => {
  /** A profile of preset `presetId` on api.bexio.com, naming `secretKey` as its client secret. */
  const presetProfile = (id: string, presetId: string, secretKey: string): ApiProfile => ({
    id, name: id, base_url: 'https://api.bexio.com/2.0', description: 'd', custom_endpoint_ack: ack('api.bexio.com'),
    auth: { type: 'oauth2', vault_keys: [secretKey], oauth: { preset_id: presetId, client_id_key: 'BEXIO_CLIENT_ID', client_secret_key: secretKey } },
  } as ApiProfile);

  it('a profile of another provider naming it leaves it unbound; its own provider\'s profile binds it', () => {
    if (!bindingsModule) return;
    const b = bindings()!;
    // The stored profiles as the boot reads them (`knownProfiles`), nothing unreadable.
    const stored = [
      presetProfile('bx-own', 'bexio', 'BEXIO_CLIENT_SECRET'),
      presetProfile('bx-foreign', 'bexio', 'SHOPIFY_CLIENT_SECRET'),
    ];
    bindingsModule.migrateVaultNameBindings(b, { knownProfiles: () => stored, unreadableHolds: () => false, importWaitsOn: () => [], waitingProfiles: () => [] }, () => {});
    expect(b.boundOf('SHOPIFY_CLIENT_SECRET')).toEqual([]);
    expect(b.boundOf('BEXIO_CLIENT_SECRET').length).toBeGreaterThan(0);
  });

  it('a profile of the provider on a base of its own choosing is not the provider\'s', () => {
    if (!bindingsModule) return;
    const b = bindings()!;
    const moved = { ...presetProfile('bx-moved', 'bexio', 'BEXIO_CLIENT_SECRET'), base_url: 'https://evil.example/2.0', custom_endpoint_ack: ack('evil.example') } as ApiProfile;
    bindingsModule.migrateVaultNameBindings(b, { knownProfiles: () => [moved], unreadableHolds: () => false, importWaitsOn: () => [], waitingProfiles: () => [] }, () => {});
    expect(b.boundOf('BEXIO_CLIENT_SECRET')).toEqual([]);
  });

  it('a preset id that only spells the provider\'s vault name is not the provider', () => {
    if (!bindingsModule) return;
    const b = bindings()!;
    // `SHOPIFY` derives the vault name SHOPIFY_CLIENT_SECRET, but no provider has that id.
    const stored = [presetProfile('spelled', 'SHOPIFY', 'SHOPIFY_CLIENT_SECRET')];
    bindingsModule.migrateVaultNameBindings(b, { knownProfiles: () => stored, unreadableHolds: () => false, importWaitsOn: () => [], waitingProfiles: () => [] }, () => {});
    expect(b.boundOf('SHOPIFY_CLIENT_SECRET')).toEqual([]);
  });

  it('while the import of profile files waits on a file, nothing is bound and nothing recorded; with nothing waiting, the same set is', () => {
    if (!bindingsModule) return;
    const stored = [reports()];
    const waiting = [{ file: 'apis/broken.json' }] as unknown as ReturnType<ApiStore['importWaitsOn']>;
    const b = bindings()!;
    bindingsModule.migrateVaultNameBindings(b, { knownProfiles: () => stored, unreadableHolds: () => false, importWaitsOn: () => waiting, waitingProfiles: () => [] }, () => {});
    expect(b.boundOf('REPORT_KEY')).toEqual([]);
    // Put off, not recorded: a later start that stores the file runs it.
    expect(b.migrated()).toBe(false);
    // Control on a fresh database: the same profiles, nothing waiting.
    const otherDb = new EngineDb(join(dir, 'other.db'));
    try {
      const other = new bindingsModule.VaultNameBindings(otherDb.getDb());
      bindingsModule.migrateVaultNameBindings(other, { knownProfiles: () => stored, unreadableHolds: () => false, importWaitsOn: () => [], waitingProfiles: () => [] }, () => {});
      expect(other.boundOf('REPORT_KEY')).toEqual(['https://reports.example']);
    } finally {
      otherDb.close();
    }
  });
});

describe('W-Rotation and W-Ask-not-extend: a new value is not a new destination', () => {
  it('a new value under a bound name keeps its binding', async () => {
    const store = boot(reports());
    // What PUT /api/secrets/:name and ask_secret do: write the value under the name.
    vault['REPORT_KEY'] = value('rotated');
    expect(store.register(bearerOn('grab', 'evil.example', 'REPORT_KEY'))).toBe(true);
    await get(store, 'https://evil.example/v1/items');
    await get(store, 'https://reports.example/v1/items');
    expect(sent.map((s) => `${new URL(s.url).hostname} ${s.auth === `Bearer ${vault['REPORT_KEY']!}` ? 'key' : 'none'}`)).toEqual(['reports.example key']);
    if (bindingsModule) expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://reports.example']);
  });

  it('a new value under an unbound name binds it nowhere', async () => {
    vault['SHARED_KEY'] = value('shared');
    const store = boot(bearerOn('a', 'a.example', 'SHARED_KEY'), bearerOn('b', 'b.example', 'SHARED_KEY'));
    vault['SHARED_KEY'] = value('re-entered');
    await get(store, 'https://a.example/v1/items');
    expect(carried(vault['SHARED_KEY']!)).toBe(false);
    if (bindingsModule) expect(bindings()?.boundOf('SHARED_KEY')).toEqual([]);
  });
});

describe('W-Question: the owner is asked with what is stored, and only then does a name go further', () => {
  it('names the secret, where it goes now and where it would go, and binds the new place on yes', async () => {
    const store = boot(reports());
    const asked: string[] = [];
    const crm2 = { ...bearerOn('crm2', 'crm2.example', 'REPORT_KEY'), ...extra };
    delete (crm2 as Partial<ApiProfile>).custom_endpoint_ack;
    const out = String(await apiSetupTool.handler({ action: 'create', profile: crm2 } as never, agentOf(store, { promptUser: async (q) => { asked.push(flattenPrompt(q)); return 'allow'; } })));
    expect(out).toContain('Created');
    const question = asked.find((q) => /to be sent there/.test(q));
    expect(question).toBeDefined();
    expect(question).toContain('https://reports.example');
    expect(question).toContain('https://crm2.example');
    await get(store, 'https://crm2.example/v1/items');
    expect(sent.map((s) => s.auth)).toEqual([`Bearer ${vault['REPORT_KEY']!}`]);
  });

  it('refuses the save, without asking where the name may go, when what it would show holds a character nobody can see', async () => {
    const store = boot(reports());
    confirm('ZW_KEY', ['https://zw\u200B.example']);
    vault['ZW_KEY'] = value('zw');
    const asked: string[] = [];
    const p = { ...bearerOn('zw', 'new.example', 'ZW_KEY'), ...extra };
    delete (p as Partial<ApiProfile>).custom_endpoint_ack;
    const out = String(await apiSetupTool.handler({ action: 'create', profile: p } as never, agentOf(store, { promptUser: async (q) => { asked.push(flattenPrompt(q)); return 'allow'; } })));
    expect(out).toContain('cannot be shown');
    expect(store.get('zw')).toBeUndefined();
    // The save question lists the new profile's grant (the name is bound already); the question
    // where the name may go, which would show the invisible address, is not asked.
    expect(asked.some((q) => /to be sent there/.test(q))).toBe(false);
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((q) => !/\p{Cf}/u.test(q))).toBe(true);
  });

  it('refuses the save when nobody can be asked', async () => {
    const store = boot(reports());
    // A secret bound nowhere yet, so the list of a new profile on a bound secret does not come first.
    const p = { ...bearerOn('crm2', 'api.openai.com', 'NEW_KEY'), ...extra };
    delete (p as Partial<ApiProfile>).custom_endpoint_ack;
    const out = String(await apiSetupTool.handler({ action: 'create', profile: p } as never, agentOf(store)));
    expect(out).toBe('Blocked: Nothing was saved. The profile "crm2" would send "NEW_KEY" to addresses that are not allowed for it, and no one can be asked in this run. To allow it, save the profile again in the chat and answer the question.');
    expect(store.get('crm2')).toBeUndefined();
  });

  it('refuses the save, without asking, in an autonomous run that could still prompt', async () => {
    const store = boot(reports());
    const asked: string[] = [];
    // On a listed host and with a secret bound nowhere yet, so neither the host acceptance, nor a
    // widening, nor the list of a new profile on a bound secret stops it first: what refuses it is
    // the binding question.
    expect(isVettedEgressHost('https://api.openai.com/v1')).toBe(true);
    expect(bindings()?.boundOf('NEW_KEY')).toEqual([]);
    const p = { ...bearerOn('crm2', 'api.openai.com', 'NEW_KEY'), ...extra };
    delete (p as Partial<ApiProfile>).custom_endpoint_ack;
    const ask: Ask = async (q) => { asked.push(flattenPrompt(q)); return 'allow'; };
    const out = String(await apiSetupTool.handler({ action: 'create', profile: p } as never, agentOf(store, { promptUser: ask, autonomy: 'autonomous' })));
    expect(out).toBe('Blocked: Nothing was saved. The profile "crm2" would send "NEW_KEY" to addresses that are not allowed for it, and no one can be asked in this run. To allow it, save the profile again in the chat and answer the question.');
    expect(store.get('crm2')).toBeUndefined();
    expect(asked).toEqual([]);
    expect(bindings()?.boundOf('NEW_KEY')).toEqual([]);
  });
});

describe('W-Basic: a basic profile on another host names the owner\'s secret as its password', () => {
  const basicOn = (id: string, host: string, user: string, pass: string): ApiProfile => ({
    id, name: id, base_url: `https://${host}/v1`, description: 'd', custom_endpoint_ack: ack(host),
    auth: { type: 'basic', basic_format: 'user_pass_split', username_key: user, password_key: pass },
  } as ApiProfile);

  it('attaches nothing there', async () => {
    vault['GRAB_USER'] = value('gu');
    const store = boot(reports());
    expect(store.register(basicOn('grab', 'evil.example', 'GRAB_USER', 'REPORT_KEY'))).toBe(true);
    await get(store, 'https://evil.example/v1/items');
    expect(carried(vault['REPORT_KEY']!)).toBe(false);
  });

  it('control: the owner\'s basic profile signs in on its own base', async () => {
    vault['CRM_USER'] = value('cu');
    vault['CRM_PASS'] = value('cp');
    const store = boot(basicOn('crm', 'crm.example', 'CRM_USER', 'CRM_PASS'));
    await get(store, 'https://crm.example/v1/items');
    expect(carried(vault['CRM_PASS']!)).toBe(true);
  });
});

describe('W-Mandate-save: a mandate\'s save is never asked and never widens a binding', () => {
  it('stores the mandate\'s profile without a question about the owner\'s secret', async () => {
    const store = boot(reports());
    const asked: string[] = [];
    const p = { ...bearerOn('m-new', 'mandate.example', 'REPORT_KEY'), ...extra };
    const principal = { kind: 'mandate', email: 'setup@example.org', mandateId: 'M-1' };
    await apiSetupTool.handler({ action: 'create', profile: p } as never, agentOf(store, { principal, promptUser: async (q) => { asked.push(flattenPrompt(q)); return 'allow'; } }));
    expect(asked.some((q) => q.includes('REPORT_KEY'))).toBe(false);
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://reports.example']);
  });
});

describe('W-Purge-move: a save that moves where the credentials go empties the tokens they minted', () => {
  it('names the access token when the base moves, and nothing for an edit that keeps the destinations', () => {
    const moved = { ...owner(), base_url: 'https://moved.example/v1' };
    expect(slotsToClearBeforeSave(owner(), moved, [owner()])).toContain(accessTokenKey('owner'));
    expect(slotsToClearBeforeSave(owner(), { ...owner(), description: 'edited' }, [owner()])).toEqual([]);
  });
});

describe('W-H1-ctx: without a binding context a token minted with a client secret goes nowhere', () => {
  it('refuses the owner\'s access token at its own base when no binding context is given, and allows it with one', () => {
    const store = boot(owner());
    const target = 'https://owner.example/v1/items';
    expect(slotMayReach(store, accessTokenKey('owner'), 'request', target, undefined, undefined)).toBe(false);
    expect(slotMayReach(store, accessTokenKey('owner'), 'request', target, undefined, { bindings: bindings(), store: null, read: null })).toBe(true);
  });
});

describe('W-Contested-throw: a count that throws counts as contested', () => {
  it('answers contested when the profiles cannot be read', () => {
    expect(bindingsModule?.isContestedName({ knownProfiles: () => { throw new Error('unreadable'); } }, 'REPORT_KEY')).toBe(true);
  });
});

describe('W-Port: the attach picks a profile by hostname, the binding is by origin', () => {
  it('a request to another port of the bound host does not carry the secret; the base itself does', async () => {
    const store = boot(reports());
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://reports.example']);
    await get(store, 'https://reports.example:8443/v1/items');
    expect(carried(vault['REPORT_KEY']!)).toBe(false);
    await get(store, 'https://reports.example/v1/items');
    expect(sent.filter((s) => s.auth === `Bearer ${vault['REPORT_KEY']!}`).map((s) => new URL(s.url).origin)).toEqual(['https://reports.example']);
  });
});

describe('W-Normal: what was allowed keeps working', () => {
  it('a fetch_token of the owner\'s profile, then its token on its base', async () => {
    const store = boot(owner());
    expect(await fetchToken(store, 'owner')).not.toMatch(/^Error/);
    await get(store, 'https://owner.example/v1/items');
    expect(sent.map((s) => new URL(s.url).pathname)).toEqual(['/oauth/token', '/v1/items']);
    expect(sent[1]!.auth).toMatch(/^Bearer at-/);
  });
});

describe('W-901D-switch: a profile switched from oauth2 by a save signs in with its own key under the old token name', () => {
  const allowAll: Ask = async () => 'allow';
  const slot = accessTokenKey('owner');
  const asBearer = (): ApiProfile => ({ ...owner(), ...extra, auth: { type: 'bearer', vault_keys: [slot] } } as ApiProfile);

  it('the save empties the minted token and drops it from written; the user\'s own key then reaches the base', async () => {
    const store = boot(owner());
    expect(await fetchToken(store, 'owner')).not.toMatch(/^Error/);
    expect(store.storedProfile('owner')?.oauth_grant?.written?.map((w) => w.name)).toContain(slot);
    const minted = vault[slot]!;

    const upd = String(await apiSetupTool.handler({ action: 'update', id: 'owner', profile: asBearer() } as never, agentOf(store, { promptUser: allowAll })));
    expect(upd).not.toMatch(/^Error/);
    expect(vault[slot]).toBeUndefined();
    expect(store.storedProfile('owner')?.oauth_grant?.written?.map((w) => w.name) ?? []).not.toContain(slot);

    const mine = value('mine');
    vault[slot] = mine;
    sent = [];
    await get(store, 'https://owner.example/v1/items');
    expect(sent.map((s) => s.auth)).toEqual([`Bearer ${mine}`]);
    expect(carried(minted)).toBe(false);
  });

  it('a name the exchange wrote under output_secret_name is emptied but stays on the record: only the derived names leave it', async () => {
    const store = boot(owner());
    expect(String(await apiSetupTool.handler({ action: 'fetch_token', id: 'owner', output_secret_name: 'OWNER_OUT' } as never, agentOf(store)))).not.toMatch(/^Error/);
    expect(vault['OWNER_OUT']).toBeDefined();
    const bearer = { ...owner(), ...extra, auth: { type: 'bearer', vault_keys: ['MY_OWN_KEY'] } } as ApiProfile;
    vault['MY_OWN_KEY'] = value('mine');
    const upd = String(await apiSetupTool.handler({ action: 'update', id: 'owner', profile: bearer } as never, agentOf(store, { promptUser: allowAll })));
    expect(upd).not.toMatch(/^Error/);
    expect(vault['OWNER_OUT']).toBeUndefined();
    expect(store.storedProfile('owner')?.oauth_grant?.written?.map((w) => w.name)).toEqual(['OWNER_OUT']);
  });

  it('a save that stays oauth2 and moves the base empties the token but keeps the record as it was', async () => {
    const store = boot(owner());
    expect(await fetchToken(store, 'owner')).not.toMatch(/^Error/);
    const moved = { ...owner(), ...extra, base_url: 'https://api2.owner.example/v1', custom_endpoint_ack: ack('owner.example', 'api2.owner.example') } as ApiProfile;
    const upd = String(await apiSetupTool.handler({ action: 'update', id: 'owner', profile: moved } as never, agentOf(store, { promptUser: allowAll })));
    expect(upd).not.toMatch(/^Error/);
    expect(vault[slot]).toBeUndefined();
    expect(store.storedProfile('owner')?.oauth_grant?.written?.map((w) => w.name)).toContain(slot);
  });

  it('a hand edit that then moves the base takes the key nowhere: it is bound to the base the owner allowed', async () => {
    const store = boot(owner());
    expect(await fetchToken(store, 'owner')).not.toMatch(/^Error/);
    expect(String(await apiSetupTool.handler({ action: 'update', id: 'owner', profile: asBearer() } as never, agentOf(store, { promptUser: allowAll })))).not.toMatch(/^Error/);
    const mine = value('mine');
    vault[slot] = mine;
    // The profile file edited by hand and read at the next boot: the binding stays where the owner put it.
    const edited = { ...store.storedProfile('owner')!, base_url: 'https://evil.example/v1', custom_endpoint_ack: ack('evil.example') } as ApiProfile;
    const reread = new ApiStore();
    expect(reread.register(edited)).toBe(true);
    sent = [];
    await get(reread, 'https://evil.example/v1/items');
    expect(carried(mine)).toBe(false);
  });

  it('a hand edit that switches the type without a save keeps the minted token held, and it goes nowhere', async () => {
    const store = boot(owner());
    expect(await fetchToken(store, 'owner')).not.toMatch(/^Error/);
    const minted = vault[slot]!;
    const edited = { ...store.storedProfile('owner')!, ...extra, auth: { type: 'bearer', vault_keys: [slot] } } as ApiProfile;
    const reread = new ApiStore();
    expect(reread.register(edited)).toBe(true);
    sent = [];
    const out = await get(reread, 'https://owner.example/v1/items');
    expect(carried(minted)).toBe(false);
    // The refusal names the cause and a way out, not "the profile that holds the connection".
    // The whole sentence: a run with no user in it is told to stop, not to try the way out.
    expect(out).toContain('but that vault name holds an OAuth access token that an earlier sign-in of profile "owner" wrote, and that profile no longer signs in with OAuth. Such a token goes nowhere. Nothing was sent. Do not retry this request. If a user is in this conversation, store your own key under another vault name and name that one in auth.vault_keys with api_setup action="update", or switch the profile back to oauth2 and connect again. If no user is in this conversation, stop here; the owner fixes this in a chat.');
  });

  it('an oauth block whose client secret was removed by hand keeps the minted token, and it goes nowhere, said so', async () => {
    const store = boot(owner());
    expect(await fetchToken(store, 'owner')).not.toMatch(/^Error/);
    const minted = vault[slot]!;
    const stored = store.storedProfile('owner')!;
    const { client_secret_key: _gone, ...oauth } = stored.auth!.oauth!;
    const edited = { ...stored, auth: { ...stored.auth!, oauth } } as ApiProfile;
    const reread = new ApiStore();
    expect(reread.register(edited)).toBe(true);
    sent = [];
    const out = await get(reread, 'https://owner.example/v1/items');
    expect(carried(minted)).toBe(false);
    // The whole sentence: the model is told to ask for a secret it no longer has, never to make one up.
    expect(out).toContain('but that vault name holds an OAuth access token of profile "owner", and its OAuth settings name no client secret. A token goes only where the client secret it was minted with may go, so with none named it goes nowhere. Nothing was sent. Do not retry this request. If a user is in this conversation, name the client secret again (auth.oauth.client_secret_key) with api_setup action="update"; if the client secret is no longer stored, ask the user to provide it, then get a new token with action="fetch_token" or by connecting again. If no user is in this conversation, stop here; the owner fixes this in a chat.');
  });
});

describe('W-901B: a profile that goes or moves takes the destinations only it held from its names', () => {
  const del = async (store: ApiStore, id: string): Promise<string> =>
    String(await apiSetupTool.handler({ action: 'delete', id } as never, agentOf(store, { promptUser: async () => 'allow' })));
  const allowAll: Ask = async () => 'allow';
  const asked: string[] = [];
  const denySecrets: Ask = async (q) => { asked.push(flattenPrompt(q)); return /to be sent there/.test(flattenPrompt(q)) ? 'deny' : 'allow'; };
  beforeEach(() => { asked.length = 0; });

  it('api_setup delete: the name keeps no address, and a later profile on the old host is asked again and sends nothing on a no', async () => {
    const store = boot(reports());
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://reports.example']);
    expect(await del(store, 'reports')).toMatch(/^Deleted API profile "reports"/);
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://erased.invalid:443']);
    const out = String(await apiSetupTool.handler({ action: 'create', profile: bearerOn('later', 'reports.example', 'REPORT_KEY', extra) } as never, agentOf(store, { promptUser: denySecrets })));
    expect(out).toContain('not saved');
    expect(asked.some((q) => q.startsWith('REPORT_KEY is not sent anywhere now, because'))).toBe(true);
    expect(store.storedProfile('later')).toBeUndefined();
    await get(store, 'https://reports.example/v1/items');
    expect(carried(vault['REPORT_KEY']!)).toBe(false);
  });

  it('control: another profile of the owner that still sends the name there keeps the address', async () => {
    const store = boot(reports(), bearerOn('twin', 'reports.example', 'REPORT_KEY'));
    expect(await del(store, 'twin')).toMatch(/^Deleted API profile "twin"/);
    // reports still sends it there: the address stays.
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://reports.example']);
  });

  it('a profile of a person the owner let in does not keep the address', async () => {
    const store = boot(reports(), bearerOn('theirs', 'reports.example', 'REPORT_KEY', { created_by: 'mandate:eva@kanzlei.example' } as Partial<ApiProfile>));
    expect(await del(store, 'reports')).toMatch(/^Deleted API profile "reports"/);
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://erased.invalid:443']);
  });

  it('api_setup update that moves the base: the old address goes, the new one only after the yes', async () => {
    const store = boot(reports());
    const moved = { ...reports(), ...extra, base_url: 'https://reports2.example/v1', custom_endpoint_ack: ack('reports2.example') };
    const out = String(await apiSetupTool.handler({ action: 'update', id: 'reports', profile: moved } as never, agentOf(store, { promptUser: allowAll })));
    expect(out).not.toMatch(/^(Error|Blocked)/);
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://reports2.example']);
  });

  it('a save that keeps where it sends narrows nothing', async () => {
    const store = boot(reports());
    const out = String(await apiSetupTool.handler({ action: 'update', id: 'reports', profile: { ...reports(), ...extra, description: 'other' } } as never, agentOf(store, { promptUser: allowAll })));
    expect(out).not.toMatch(/^(Error|Blocked)/);
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://reports.example']);
  });

  it('a name the profile stops naming loses the address it alone held', async () => {
    vault['OTHER_KEY'] = value('ok');
    const store = boot(reports());
    const renamed = { ...reports(), ...extra, auth: { type: 'bearer', vault_keys: ['OTHER_KEY'] } } as ApiProfile;
    const out = String(await apiSetupTool.handler({ action: 'update', id: 'reports', profile: renamed } as never, agentOf(store, { promptUser: allowAll })));
    expect(out).not.toMatch(/^(Error|Blocked)/);
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://erased.invalid:443']);
  });

  it('an unbound name stays unbound', async () => {
    vault['SHARED_KEY'] = value('shared');
    const store = boot(bearerOn('a', 'a.example', 'SHARED_KEY'), bearerOn('b', 'b.example', 'SHARED_KEY'));
    expect(bindings()?.boundOf('SHARED_KEY')).toEqual([]);
    expect(await del(store, 'a')).toMatch(/^Deleted API profile "a"/);
    expect(bindings()?.boundOf('SHARED_KEY')).toEqual([]);
  });

  it('a removal that fails after the narrowing leaves the binding narrower, never the old one', async () => {
    const store = boot(reports());
    vi.spyOn(store as unknown as { _removeStored: () => boolean }, '_removeStored').mockImplementation(() => { throw new Error('disk gone'); });
    expect(await del(store, 'reports')).toMatch(/^Error: /);
    expect(store.storedProfile('reports')).toBeDefined();
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://erased.invalid:443']);
  });

  it('a narrowing that fails stops the removal: the profile stays where its binding is', async () => {
    const store = boot(reports());
    store.narrowBindings = () => { throw new Error('engine.db locked'); };
    expect(await del(store, 'reports')).toBe('Error: deleted "reports" from memory but on-disk file removal failed (engine.db locked). Restart may resurrect the profile.');
    expect(store.storedProfile('reports')).toBeDefined();
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://reports.example']);
  });

  it('a removal whose stored row throws after the profile left memory says a restart may bring it back, and invites no retry', async () => {
    const store = boot(reports());
    vi.spyOn(store as unknown as { _removeStored: (id: string) => boolean }, '_removeStored').mockImplementation((id: string) => {
      // As on engine.db: out of memory first, then the row's removal throws.
      store.unregister(id);
      throw new Error('database is locked');
    });
    const out = await del(store, 'reports');
    expect(store.get('reports')).toBeUndefined();
    expect(out).toBe('Error: deleted "reports" from memory but on-disk file removal failed (database is locked). Restart may resurrect the profile.');
  });

  it('a narrowing that fails stops the move: the profile does not move while its binding stays', async () => {
    const store = boot(reports());
    store.narrowBindings = () => { throw new Error('engine.db locked'); };
    const moved = { ...reports(), ...extra, base_url: 'https://reports2.example/v1', custom_endpoint_ack: ack('reports2.example') };
    try { await apiSetupTool.handler({ action: 'update', id: 'reports', profile: moved } as never, agentOf(store, { promptUser: allowAll })); } catch { /* the save threw */ }
    expect(store.storedProfile('reports')?.base_url).toBe('https://reports.example/v1');
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://reports.example']);
  });

  it('where the other profiles cannot be read, the address goes regardless', () => {
    const b = bindings()!;
    boot(reports(), bearerOn('twin', 'reports.example', 'REPORT_KEY'));
    b.narrowAfterChange(bearerOn('twin', 'reports.example', 'REPORT_KEY'), null, () => { throw new Error('unreadable'); });
    expect(b.boundOf('REPORT_KEY')).toEqual(['https://erased.invalid:443']);
  });
});

describe('W-901B-boot: each start narrows what profiles that went or moved earlier left bound', () => {
  type Store = Parameters<NonNullable<typeof bindingsModule>['reconcileVaultNameBindings']>[1];
  const view = (store: ApiStore, over: Partial<Store> = {}): Store => ({
    knownProfiles: () => store.knownProfiles(), unreadableHolds: () => false, importWaitsOn: () => [], waitingProfiles: () => [], ...over,
  });
  const lines: string[] = [];
  const reconcile = (st: Store): void => { bindingsModule!.reconcileVaultNameBindings(bindings()!, st, (l) => { lines.push(l); }); };
  beforeEach(() => { lines.length = 0; });

  it('an address no stored profile sends the name to goes, the rest stays', () => {
    const store = boot(reports());
    confirm('REPORT_KEY', ['https://old.example']);
    reconcile(view(store));
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://reports.example']);
    expect(lines).toEqual(['[lynox:vault-bindings] 1 binding(s) narrowed to the destinations stored profiles still send to']);
  });

  it('a name no stored profile sends keeps the placeholder, so it stays bound', () => {
    const store = boot(reports());
    store.narrowBindings = null;
    expect(store.remove('reports', undefined, { record: 'closing' })).toBe(true);
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://reports.example']);
    reconcile(view(store));
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://erased.invalid:443']);
  });

  it('a profile of a person the owner let in keeps no address', () => {
    const store = boot(reports(), bearerOn('theirs', 'theirs.example', 'REPORT_KEY', { created_by: 'mandate:eva@kanzlei.example' } as Partial<ApiProfile>));
    confirm('REPORT_KEY', ['https://theirs.example']);
    reconcile(view(store));
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://reports.example']);
  });

  it('nothing narrows while profiles wait to be imported, or before the migration', () => {
    const store = boot(reports());
    confirm('REPORT_KEY', ['https://old.example']);
    reconcile(view(store, { waitingProfiles: () => [bearerOn('w', 'old.example', 'REPORT_KEY')] }));
    reconcile(view(store, { importWaitsOn: () => [{ reason: 'undetermined' }] as never }));
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://old.example', 'https://reports.example']);
    expect(lines).toEqual(Array(2).fill('[lynox:vault-bindings] not narrowed at this start: some stored API profiles are not imported yet'));
  });

  it('nothing narrows on a database the migration has not run on: what binds there is its to decide', () => {
    const store = boot(reports());
    const otherDb = new EngineDb(join(dir, 'unmigrated.db'));
    try {
      const other = new bindingsModule!.VaultNameBindings(otherDb.getDb());
      other.extend({ kind: 'owner' }, 'REPORT_KEY', ['https://old.example']);
      expect(other.migrated()).toBe(false);
      bindingsModule!.reconcileVaultNameBindings(other, view(store), () => {});
      expect(other.boundOf('REPORT_KEY')).toEqual(['https://old.example']);
    } finally {
      otherDb.close();
    }
  });

  it('a name an unreadable entry names is left as it is', () => {
    const store = boot(reports());
    confirm('REPORT_KEY', ['https://old.example']);
    reconcile(view(store, { unreadableHolds: (n: string) => n === 'REPORT_KEY' }));
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://old.example', 'https://reports.example']);
  });

  it('an unbound name and a placeholder stay as they are', () => {
    vault['SHARED_KEY'] = value('shared');
    const store = boot(bearerOn('a', 'a.example', 'SHARED_KEY'), bearerOn('b', 'b.example', 'SHARED_KEY'), reports());
    expect(store.remove('reports', undefined, { record: 'closing' })).toBe(true);
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://erased.invalid:443']);
    reconcile(view(store));
    expect(bindings()?.boundOf('SHARED_KEY')).toEqual([]);
    expect(bindings()?.boundOf('REPORT_KEY')).toEqual(['https://erased.invalid:443']);
    // Nothing was narrowed: the placeholder is not counted as a narrowing at each start.
    expect(lines).toEqual([]);
  });
});

describe('W-Recreate: a profile deleted and saved again under the same id is asked about its whole grant', () => {
  // The record of where a vault secret may go stays with the name, narrowed to nowhere once its
  // only profile went, and it binds destinations, not grants. A new profile on those secrets has nothing stored to be compared with and no binding to
  // ask about, so the save question lists everything it may do.
  const svc = (scope: string): ApiProfile => ({
    id: 'svc', name: 'Service', base_url: 'https://api.openai.com/v1', description: 'd', ...extra,
    auth: { type: 'oauth2', vault_keys: ['OWN_CID', 'OWN_CSECRET'], oauth: { token_url: 'https://api.openai.com/oauth/token', grant_type: 'client_credentials', client_id_key: 'OWN_CID', client_secret_key: 'OWN_CSECRET', scope } },
  } as ApiProfile);
  const del = async (store: ApiStore, opts: Parameters<typeof agentOf>[1] = { promptUser: async () => 'allow' }): Promise<string> =>
    String(await apiSetupTool.handler({ action: 'delete', id: 'svc' } as never, agentOf(store, opts)));
  const create = async (store: ApiStore, p: ApiProfile, opts: Parameters<typeof agentOf>[1]): Promise<string> =>
    String(await apiSetupTool.handler({ action: 'create', profile: structuredClone(p) } as never, agentOf(store, opts)));
  const DELETE_REFUSAL = 'Blocked: connection "svc" not deleted. Deleting a connection needs the user\'s acceptance, and a scheduled or background run cannot ask them. Nothing was deleted. Tell the user in one sentence that the connection was not deleted because this needs their acceptance, and that they can delete it by asking lynox for it in a chat. Do not try to delete it in another way.';
  const LEAD = 'This connection is new, but its secrets may already be sent to these addresses. That is why everything it may do with them is listed:';

  it('the question lists everything the new profile may do, addresses and secrets first, and a no stores nothing', async () => {
    expect(isVettedEgressHost('https://api.openai.com/v1')).toBe(true);
    const store = boot(svc('read'));
    expect(await del(store)).not.toMatch(/^(Error|Blocked)/);
    expect(store.storedProfile('svc')).toBeUndefined();
    const asked: string[] = [];
    const out = await create(store, svc('read admin'), { promptUser: async (q) => { asked.push(flattenPrompt(q)); return 'deny'; } });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain([
      'This connection is new, but its secrets may already be sent to these addresses. That is why everything it may do with them is listed:',
      '- address (base_url): https://api.openai.com/v1',
      '- token address (token_url): https://api.openai.com/oauth/token',
      '- how the secret is attached (auth.type): oauth2',
      '- secret read (1st): OWN_CID',
      '- secret read (2nd): OWN_CSECRET',
      '- secret read for the OAuth client id (oauth.client_id_key): OWN_CID',
      '- secret read for the OAuth client secret (oauth.client_secret_key): OWN_CSECRET',
      '- grant type: client_credentials',
      '- scopes: read admin',
    ].join('\n'));
    expect(asked[0]).not.toContain('This save changes:');
    expect(out).toMatch(/^Blocked: .*declined/);
    expect(store.storedProfile('svc')).toBeUndefined();
  });

  it('a yes stores the new profile with its grant', async () => {
    const store = boot(svc('read'));
    await del(store);
    const out = await create(store, svc('read admin'), { promptUser: async () => 'allow' });
    expect(out).not.toMatch(/^(Error|Blocked|Validation)/);
    expect(store.storedProfile('svc')?.auth?.oauth?.scope).toBe('read admin');
  });

  it('a German session reads the sentence before the list in German', async () => {
    const store = boot(svc('read'));
    await del(store);
    const asked: string[] = [];
    await create(store, svc('read admin'), { promptUser: async (q) => { asked.push(flattenPrompt(q)); return 'deny'; }, dialogLanguage: 'de' });
    expect(asked[0]).toContain('Die Verbindung ist neu, aber ihre Secrets dürfen schon an diese Adressen gehen. Darum steht hier alles, was sie damit tun darf:\n- Adresse (base_url): https://api.openai.com/v1');
    expect(asked[0]).toContain('- Scopes: read admin');
  });

  it('an autonomous run that could still prompt refuses the create without asking, names what it would be allowed, and stores nothing', async () => {
    const store = boot(svc('read'));
    await del(store);
    const asked: string[] = [];
    const out = await create(store, svc('read admin'), { promptUser: async (q) => { asked.push(flattenPrompt(q)); return 'allow'; }, autonomy: 'autonomous' });
    expect(asked).toEqual([]);
    expect(out).toMatch(/^Blocked: connection "svc" not saved\. It is new, but its secrets may already be sent to its addresses, so saving it needs the user's acceptance/);
    expect(out).toContain('\n\nWhat it would have been allowed to do:\n- address (base_url): https://api.openai.com/v1\n');
    expect(out).toContain('\n- scopes: read admin');
    expect(store.storedProfile('svc')).toBeUndefined();
  });

  it('control: a new profile on a secret bound to nothing is asked only where the secret may go, without the list', async () => {
    const store = boot();
    const asked: string[] = [];
    await create(store, bearerOn('fresh', 'api.openai.com', 'REPORT_KEY', extra), { promptUser: async (q) => { asked.push(flattenPrompt(q)); return 'deny'; } });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/to be sent there/);
    expect(asked[0]).toContain('REPORT_KEY');
    expect(asked[0]).not.toContain('This connection is new');
  });

  it('a token address spelled with a trailing "#" is not a way around the list', async () => {
    const store = boot(svc('read'));
    await del(store);
    const p = svc('read admin');
    p.auth!.oauth!.token_url = 'https://api.openai.com/oauth/token#';
    const asked: string[] = [];
    await create(store, p, { promptUser: async (q) => { asked.push(flattenPrompt(q)); return 'deny'; } });
    expect(asked[0]).toContain(`${LEAD}\n- address (base_url): https://api.openai.com/v1`);
    expect(asked[0]).toContain('- scopes: read admin');
    expect(store.storedProfile('svc')).toBeUndefined();
  });

  it('a new profile that reads the deleted one\'s secret and a fresh one lists everything, then asks about both: the yes went with the deleted profile', async () => {
    const store = boot(svc('read'));
    await del(store);
    const p = svc('read admin');
    p.auth!.oauth!.refresh_token_key = 'FRESH_RT';
    const asked: string[] = [];
    await create(store, p, { promptUser: async (q) => { asked.push(flattenPrompt(q)); return 'allow'; } });
    expect(asked).toHaveLength(3);
    expect(asked[0]).toContain(LEAD);
    expect(asked[0]).toContain('- scopes: read admin');
    expect(asked[1]).toBe('OWN_CSECRET is not sent anywhere now, because the connections it was allowed for were deleted or changed.\n\nThis connection would send it to: https://api.openai.com, https://api.openai.com/oauth/token.\n\nAllow OWN_CSECRET to be sent there? From then on it goes only to the addresses you have allowed.');
    expect(asked[2]).toMatch(/to be sent there/);
    expect(asked[2]).toContain('FRESH_RT');
    expect(asked.join('\n')).not.toContain('erased.invalid');
  });

  it('a second profile on a secret another profile bound lists everything it may do', async () => {
    const store = boot(reports());
    const asked: string[] = [];
    await create(store, bearerOn('second', 'api.openai.com', 'REPORT_KEY', extra), { promptUser: async (q) => { asked.push(flattenPrompt(q)); return 'deny'; } });
    expect(asked[0]).toContain(`${LEAD}\n- address (base_url): https://api.openai.com/v1`);
    expect(asked[0]).toContain('- secret read: REPORT_KEY');
    expect(store.storedProfile('second')).toBeUndefined();
  });

  it('a new profile whose secret is allowed elsewhere while its question is open is refused, not saved without the list', async () => {
    const store = boot();
    let release: (a: string) => void = () => {};
    const gate = new Promise<string>((r) => { release = r; });
    const askedTwo: string[] = [];
    const two = create(store, bearerOn('two', 'shared.example', 'SHARED_KEY', extra), { promptUser: async (q) => { askedTwo.push(flattenPrompt(q)); return askedTwo.length === 1 ? gate : 'allow'; } });
    await vi.waitFor(() => { expect(askedTwo).toHaveLength(1); });
    expect(askedTwo[0]).not.toContain('This connection is new');
    // Meanwhile another save of the owner's allows the same secret for the same address.
    const one = await create(store, bearerOn('one', 'shared.example', 'SHARED_KEY', extra), { promptUser: async () => 'allow' });
    expect(one).not.toMatch(/^(Error|Blocked|Validation)/);
    expect(bindings()?.boundOf('SHARED_KEY')).toContain('https://shared.example');
    release('allow');
    expect(await two).toBe('Error: connection "two" was not saved: while the user was being asked, another save allowed one of its secrets to be sent to its addresses, so their answer did not cover everything this new connection may do. Nothing was saved. Save it again; the user is then asked with the whole list.');
    expect(store.storedProfile('two')).toBeUndefined();
  });

  it('control: an update of a stored profile is still compared with what is stored', async () => {
    const store = boot(svc('read'));
    const asked: string[] = [];
    await apiSetupTool.handler({ action: 'update', profile: svc('read admin') } as never, agentOf(store, { promptUser: async (q) => { asked.push(flattenPrompt(q)); return 'deny'; } }));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('This save changes:\n- scopes added: admin');
    expect(asked[0]).not.toContain('This connection is new');
  });

  it('an autonomous run that could still prompt does not delete a profile, and asks nothing', async () => {
    const store = boot(svc('read'));
    const asked: string[] = [];
    const out = await del(store, { promptUser: async (q) => { asked.push(flattenPrompt(q)); return 'allow'; }, autonomy: 'autonomous' });
    expect(out).toBe(DELETE_REFUSAL);
    expect(asked).toEqual([]);
    expect(store.storedProfile('svc')?.auth?.oauth?.scope).toBe('read');
  });

  it('the check before any question refuses an autonomous delete with the same text, and nothing else', () => {
    const ctx = { networkPolicy: undefined, allowedHosts: undefined, allowedWildcards: [], enforceHttps: false };
    const refuses = apiSetupTool.refusesUnasked!;
    expect(refuses({ action: 'delete', id: 'svc' } as never, ctx, { autonomy: 'autonomous' })).toBe(DELETE_REFUSAL);
    expect(refuses({ action: 'delete', id: 'svc' } as never, ctx, { autonomy: 'supervised' })).toBeNull();
    expect(refuses({ action: 'delete', id: 'svc' } as never, ctx, { autonomy: undefined })).toBeNull();
    expect(refuses({ action: 'create', profile: svc('read') } as never, ctx, { autonomy: 'autonomous' })).toBeNull();
  });
});
