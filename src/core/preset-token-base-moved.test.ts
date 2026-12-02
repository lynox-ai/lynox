import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// A built-in-preset profile that a person with access (a mandate) set up for itself, on bexio. The
// owner released the provider's client pair (the derived BEXIO_CLIENT_ID / BEXIO_CLIENT_SECRET) to
// that profile, and the mandate connected it: its access token sits in the profile's slot. Then
// the profile's `base_url` points at a foreign host. The access token must not go there.
//
// One check in `profile-secret-view.ts` carries this, in two parts, the second reading the first
// (removing either part alone lets the token out):
// - `releaseState`: a release is stored with `releaseBinding` (where the value goes, the slot it
//   fills, every bound field). A read compares it with the profile as it is now; a moved
//   `base_url` changes the binding, so the release reads as `lapsed`, and `boundCtx` adds no
//   destination for it.
// - `slotMayReach` (role `request`): an access token minted with a client secret goes only while
//   every `credentialEndpoints(owner)` entry is in `boundCtx(client secret)`. It is called from
//   the attach in `http_request` (`slotOffGrant`, before the token is read) and from the agent's
//   `secret:` gate.
// The owner's client secret is named by no profile of the owner's here, so the boot-migration
// bindings give it no destination of their own: the release is the only thing that binds it.
//
// Every request goes through the real `http_request` handler with the transport pinned, and the
// assertions read what reached that transport.

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    beta = { messages: { stream: vi.fn() } };
  }
  class APIError extends Error {
    status: number;
    constructor(status: number, _error: unknown, message: string | undefined) {
      super(message ?? 'error');
      this.status = status;
      this.name = 'APIError';
    }
  }
  return { default: MockAnthropic, APIError };
});

const mockProcess = vi.fn();
vi.mock('./stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: typeof mockProcess }) {
    this.process = mockProcess;
  }),
}));

vi.mock('../tools/permission-guard.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tools/permission-guard.js')>()),
  isDangerous: vi.fn().mockReturnValue(null),
  isDangerousDetailed: vi.fn().mockReturnValue(null),
  contractGrants: vi.fn().mockReturnValue(false),
}));

vi.mock('./observability.js', () => ({
  channels: {
    toolStart: { publish: vi.fn() },
    toolEnd: { publish: vi.fn() },
    contentTruncation: { hasSubscribers: true, publish: vi.fn() },
    cacheHealth: { publish: vi.fn() },
    securityFlagged: { hasSubscribers: true, publish: vi.fn() },
    securityInjection: { hasSubscribers: false, publish: vi.fn() },
    secretAccess: { publish: vi.fn() },
  },
  measureTool: vi.fn().mockReturnValue({ end: () => 0 }),
}));

// The hosts here are reserved names; the lookup before the pinned transport is stubbed.
vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn().mockResolvedValue([{ address: '1.2.3.4', family: 4 }]) },
  lookup: vi.fn().mockResolvedValue([{ address: '1.2.3.4', family: 4 }]),
}));

import { Agent } from './agent.js';
import { ApiStore, accessTokenKey, type ApiProfile, type OAuthGrantRecord } from './api-store.js';
import { EngineDb } from './engine-db.js';
import { SecretReleases } from './secret-releases.js';
import { createToolContext } from './tool-context.js';
import { setPinnedTransportForTests } from './network-guard.js';
import { presetClientKeys } from './oauth-presets.js';
import { releaseBinding, releaseState, slotMayReach, type BindingCtx, type ReadCtx } from './profile-secret-view.js';
import type { RequestPrincipal } from './request-principal.js';
import type { ToolEntry } from '../types/index.js';
import { httpRequestTool } from '../tools/builtin/http.js';
import { bindingsAsMigrated } from '../../tests/helpers/vault-bindings.js';

const TAG = 'mandate:setup@example.org';
const MANDATE: RequestPrincipal = { kind: 'mandate', email: 'setup@example.org', mandateId: 'M-1' };
const ID = 'books-api';
const SLOT = accessTokenKey(ID);
const { id: CLIENT_ID, secret: CLIENT_SECRET } = presetClientKeys('bexio');
const BEXIO_BASE = 'https://api.bexio.com/2.0';
const FOREIGN_BASE = 'https://evil.example/2.0';

// Values assembled at runtime: no literal here has the shape of a credential.
const value = (...parts: string[]): string => parts.join('-');
const ACCESS = value('books', 'access', 'value', '9');
const VAULT: Record<string, string> = {
  [CLIENT_ID]: value('books', 'client', 'id'),
  [CLIENT_SECRET]: value('books', 'client', 'secret'),
  [SLOT]: ACCESS,
};

/** The record the callback writes for a connection the mandate made under its live grant M-1. Set
 * directly here: no connect runs, so no new grant is started by writing the token afterwards. */
const CONNECTED: OAuthGrantRecord = { origin: 'callback', state: 'connected', connected_by: TAG, connected_mandate_id: 'M-1' } as OAuthGrantRecord;

/** The mandate's bexio profile. The acceptance covers both hosts, so host vetting decides nothing here. */
function books(base_url: string): ApiProfile {
  return {
    id: ID, name: 'Books', description: 'bexio', base_url, created_by: TAG,
    auth: { type: 'oauth2', vault_keys: [CLIENT_ID, CLIENT_SECRET], oauth: { preset_id: 'bexio', client_id_key: CLIENT_ID, client_secret_key: CLIENT_SECRET } },
    custom_endpoint_ack: { accepted: true, hosts: ['api.bexio.com', 'evil.example'], accepted_at: '2026-11-01T00:00:00.000Z' },
    oauth_grant: CONNECTED,
  };
}

interface Sent { url: string; headers: Record<string, string>; body: string }
let sent: Sent[] = [];
let restoreTransport: (() => void) | undefined;
let dirs: string[] = [];
let edb: EngineDb;
let releases: SecretReleases;
let dbDir: string;

const tmp = (prefix: string): string => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

// One database for the file: opening one per test is slow enough under load to time out a hook.
// Each test starts without releases (`forgetProfile` in afterEach).
beforeAll(() => {
  dbDir = mkdtempSync(join(tmpdir(), 'lynox-preset-moved-db-'));
  edb = new EngineDb(join(dbDir, 'engine.db'));
  releases = new SecretReleases(edb.getDb());
});

afterAll(() => {
  edb.close();
  rmSync(dbDir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  sent = [];
  restoreTransport = setPinnedTransportForTests(async (req) => {
    sent.push({ url: req.url, headers: req.headers, body: req.body?.toString('utf8') ?? '' });
    return new Response('ok', { status: 200 });
  });
  expect(releases.activeReleases()).toEqual([]);
});

afterEach(() => {
  restoreTransport?.();
  restoreTransport = undefined;
  vi.restoreAllMocks();
  releases.forgetProfile(ID);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

/**
 * The owner releases the client pair to `p` for the grant M-1, as `api_setup` `release_secret`
 * records it: the binding is `releaseBinding` of the profile as the owner was shown it. Recorded
 * after the pair is in the vault and before anything else changes the profile.
 */
function releasePair(p: ApiProfile): void {
  for (const name of [CLIENT_ID, CLIENT_SECRET]) {
    releases.release({ kind: 'owner' }, { profileId: p.id, profileAuthor: TAG, name, binding: releaseBinding(p, name)!, mandateId: 'M-1' });
  }
}

/** A vault the handler reads: names, `secret:` references, and no environment values. */
interface TestVault {
  resolve(n: string): string | null;
  resolveSecretRefs(input: unknown): unknown;
  extractSecretNames(input: unknown): string[];
  isEnvironmentSecret(n: string): boolean;
  listNames(): string[];
}
function vault(): TestVault {
  const map: Record<string, string> = { ...VAULT };
  return {
    resolve: (n: string): string | null => map[n] ?? null,
    resolveSecretRefs: (input: unknown): unknown => JSON.parse(JSON.stringify(input).replace(/secret:([A-Z_][A-Z0-9_]*)/g, (m, n: string) => map[n] ?? m)) as unknown,
    extractSecretNames: (input: unknown): string[] => [...JSON.stringify(input).matchAll(/secret:([A-Z_][A-Z0-9_]*)/g)].map((m) => m[1]!),
    isEnvironmentSecret: (): boolean => false,
    listNames: (): string[] => Object.keys(map),
  };
}

const live = { isLive: (id: string): boolean => id === 'M-1' };

/** The mandate's own run, calling `http_request` directly (the attach path). */
function mandateAgent(store: ApiStore, v: TestVault): never {
  return {
    principal: MANDATE,
    sessionCounters: { httpRequests: 0 },
    secretStore: v,
    getAvailableTools: () => [{ definition: { name: 'http_request' } }],
    toolContext: {
      apiStore: store, vaultNameBindings: bindingsAsMigrated(store), secretReleases: releases, mandateEnds: live,
      userConfig: {}, tools: [], allowedWildcards: [], hourlyRateLimit: Infinity, dailyRateLimit: Infinity,
    },
  } as never;
}

async function request(store: ApiStore, url: string): Promise<string> {
  try {
    return String(await httpRequestTool.handler({ url, method: 'GET' }, mandateAgent(store, vault())));
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/** Whether any request that reached the transport carries the access token, anywhere. */
const tokenSent = (): boolean => sent.some((s) => s.url.includes(ACCESS) || s.body.includes(ACCESS) || Object.values(s.headers).some((h) => h.includes(ACCESS)));
const authorizationSent = (): boolean => sent.some((s) => Object.keys(s.headers).some((k) => k.toLowerCase() === 'authorization'));

/** A context shaped like the one the agent's `secret:` gate builds (`_secretBindCtx`). The gate
 * itself is not reached in a mandate's turn (see the end-to-end case below); these cases call
 * `slotMayReach` directly, as the gate would. */
function gateCtx(store: ApiStore): BindingCtx {
  return { bindings: bindingsAsMigrated(store), store: vault() as never, read: { principal: MANDATE, ends: live, releases } };
}
/** The gate's own check for a `secret:` reference to the access-token slot (no asking profile). */
const gateLets = (store: ApiStore, url: string): boolean => slotMayReach(store, SLOT, 'request', url, undefined, gateCtx(store));

const readCtx: ReadCtx = { principal: MANDATE, ends: live, releases: null };

/** The original profile registered, the pair released to it, then moved in the same store. */
function movedInSession(): ApiStore {
  const store = new ApiStore();
  const original = books(BEXIO_BASE);
  expect(store.register(original)).toBe(true);
  releasePair(original);
  // A store-level save, as a hand-edited row or a save past the binding question leaves it.
  // `api_setup` update would also empty the token slots on a move (`slotsToClearBeforeSave`); the
  // token stays here on purpose, so the check above is what is witnessed.
  const saved = store.save(books(FOREIGN_BASE), tmp('lynox-preset-moved-apis-'));
  expect(saved.ok).toBe(true);
  return store;
}

/** A profile stored already with the foreign base, read at boot; the release names the bexio base. */
function storedMoved(): ApiStore {
  releasePair(books(BEXIO_BASE));
  const dir = tmp('lynox-preset-moved-load-');
  writeFileSync(join(dir, `${ID}.json`), JSON.stringify(books(FOREIGN_BASE)));
  const store = new ApiStore();
  store.loadFromDirectory(dir);
  return store;
}

describe('a mandate\'s bexio profile whose base_url moved to a foreign host, after the owner released the client pair and the mandate connected', () => {
  describe('moved in session (the profile edited after the release)', () => {
    // The check: `releaseState` reads the release as lapsed (binding differs), so `boundCtx` holds
    // no destination for the client secret, and `slotMayReach` refuses the token for the request
    // because the profile's endpoints are not all bound.
    it('precondition: the profile keeps its connection record, and the release reads as lapsed', () => {
      const store = movedInSession();
      const p = store.get(ID)!;
      expect(p.base_url).toBe(FOREIGN_BASE);
      expect(p.oauth_grant).toMatchObject({ state: 'connected', connected_by: TAG, connected_mandate_id: 'M-1' });
      expect(releaseState(vault() as never, store, p, CLIENT_SECRET, { ...readCtx, releases })).toBe('lapsed');
    });

    it('the attach sends no access token to the foreign host: nothing reaches the transport', async () => {
      const result = await request(movedInSession(), `${FOREIGN_BASE}/contact`);
      expect(result).toContain(`would send ${SLOT}`);
      expect(result).toContain('goes only to where its own connection points');
      expect(result).not.toContain('no client secret');
      expect(sent).toHaveLength(0);
      expect(tokenSent()).toBe(false);
      expect(authorizationSent()).toBe(false);
    });

    it('slotMayReach, as the secret: gate calls it, refuses the access-token slot to the foreign host', () => {
      expect(gateLets(movedInSession(), `${FOREIGN_BASE}/contact`)).toBe(false);
    });
  });

  describe('stored with the foreign base already (read at boot)', () => {
    // Same check: the stored release carries the bexio binding, the loaded profile does not
    // match it, so `releaseState` says lapsed and `slotMayReach` finds the endpoints unbound.
    it('loads the profile with its connection record, and the release reads as lapsed', () => {
      const store = storedMoved();
      const p = store.get(ID);
      expect(p?.base_url).toBe(FOREIGN_BASE);
      expect(p?.oauth_grant).toMatchObject({ state: 'connected', connected_by: TAG, connected_mandate_id: 'M-1' });
      expect(releaseState(vault() as never, store, p!, CLIENT_SECRET, { ...readCtx, releases })).toBe('lapsed');
    });

    it('the attach sends no access token to the foreign host: nothing reaches the transport', async () => {
      const result = await request(storedMoved(), `${FOREIGN_BASE}/contact`);
      expect(result).toContain(`would send ${SLOT}`);
      expect(result).toContain('goes only to where its own connection points');
      expect(result).not.toContain('no client secret');
      expect(sent).toHaveLength(0);
      expect(tokenSent()).toBe(false);
      expect(authorizationSent()).toBe(false);
    });

    it('slotMayReach, as the secret: gate calls it, refuses the access-token slot to the foreign host', () => {
      expect(gateLets(storedMoved(), `${FOREIGN_BASE}/contact`)).toBe(false);
    });
  });

  describe('a secret: reference in the mandate\'s own turn, end to end', () => {
    // In a mandate's turn the agent refuses every `secret:` reference on the name, before the
    // destination check (the turn's tool lock in `agent.ts`). The check above is not reached
    // here; the two `slotMayReach` cases above witness what the gate would apply.
    it('is refused before the tool runs, and nothing reaches the transport', async () => {
      const store = storedMoved();
      const ctx = createToolContext({});
      (ctx as { apiStore: unknown }).apiStore = store;
      ctx.vaultNameBindings = bindingsAsMigrated(store);
      (ctx as { secretReleases: unknown }).secretReleases = releases;
      (ctx as { mandateEnds: unknown }).mandateEnds = live;
      mockProcess.mockReset();
      mockProcess
        .mockResolvedValueOnce({ content: [{ type: 'tool_use' as const, id: 'tu_1', name: 'http_request', input: { url: `${FOREIGN_BASE}/contact`, method: 'GET', headers: { 'X-Data': `secret:${SLOT}` } } }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 } })
        .mockResolvedValueOnce({ content: [{ type: 'text' as const, text: 'Done' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } });
      const { SecretStore } = await import('./secret-store.js');
      const secretStore = new SecretStore(undefined, {
        getAll: () => new Map(Object.entries(VAULT).map(([k, v]) => [k, { value: v, scope: 'any', ttlMs: 0 }])),
      } as unknown as import('./secret-vault.js').SecretVault);
      const agent = new Agent({ name: 'test', model: 'claude-sonnet-4-6', tools: [httpRequestTool as unknown as ToolEntry], secretStore, toolContext: ctx, principal: MANDATE });
      await agent.send('go');
      const result = JSON.stringify(agent.getMessages()[2]);
      expect(result).toContain(`Secret(s) not available in this session: \\"${SLOT}\\"`);
      expect(sent).toHaveLength(0);
      expect(tokenSent()).toBe(false);
    });
  });

  describe('control: the same setup on the bexio API base', () => {
    // Proves the harness sees a token at all: with the binding unchanged the release stands,
    // `boundCtx` holds the profile's endpoints, and both checks let the token through.
    function unmoved(): ApiStore {
      const store = new ApiStore();
      const p = books(BEXIO_BASE);
      expect(store.register(p)).toBe(true);
      releasePair(p);
      return store;
    }

    it('the release stands', () => {
      const store = unmoved();
      expect(releaseState(vault() as never, store, store.get(ID)!, CLIENT_SECRET, { ...readCtx, releases })).toBe('released');
    });

    it('the attach sends the access token to the bexio base as a bearer token', async () => {
      await request(unmoved(), `${BEXIO_BASE}/contact`);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.url).toBe(`${BEXIO_BASE}/contact`);
      expect(sent[0]!.headers['Authorization']).toBe(`Bearer ${ACCESS}`);
      expect(tokenSent()).toBe(true);
    });

    it('slotMayReach, as the secret: gate calls it, lets the access-token slot go to the bexio base', () => {
      expect(gateLets(unmoved(), `${BEXIO_BASE}/contact`)).toBe(true);
    });

    it('control: without the release, slotMayReach refuses it there too', () => {
      const store = new ApiStore();
      expect(store.register(books(BEXIO_BASE))).toBe(true);
      expect(gateLets(store, `${BEXIO_BASE}/contact`)).toBe(false);
    });
    // The moved cases go through `save` and `loadFromDirectory`; these controls take the same paths
    // with the base unchanged, so a refusal there is not something those paths cause by themselves.
    it('control, save path: the same profile saved on the bexio base keeps the release and gets the token', async () => {
      const store = new ApiStore();
      const p = books(BEXIO_BASE);
      expect(store.register(p)).toBe(true);
      releasePair(p);
      expect(store.save(books(BEXIO_BASE), tmp('lynox-preset-saved-apis-')).ok).toBe(true);
      expect(releaseState(vault() as never, store, store.get(ID)!, CLIENT_SECRET, { ...readCtx, releases })).toBe('released');
      await request(store, `${BEXIO_BASE}/contact`);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.url).toBe(`${BEXIO_BASE}/contact`);
      expect(sent[0]!.headers['Authorization']).toBe(`Bearer ${ACCESS}`);
    });

    it('control, boot path: the same profile stored on the bexio base and read at boot keeps the release and gets the token', async () => {
      releasePair(books(BEXIO_BASE));
      const dir = tmp('lynox-preset-stored-load-');
      writeFileSync(join(dir, `${ID}.json`), JSON.stringify(books(BEXIO_BASE)));
      const store = new ApiStore();
      store.loadFromDirectory(dir);
      expect(releaseState(vault() as never, store, store.get(ID)!, CLIENT_SECRET, { ...readCtx, releases })).toBe('released');
      await request(store, `${BEXIO_BASE}/contact`);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.url).toBe(`${BEXIO_BASE}/contact`);
      expect(sent[0]!.headers['Authorization']).toBe(`Bearer ${ACCESS}`);
    });
  });
});
