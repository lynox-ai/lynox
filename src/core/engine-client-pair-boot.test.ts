import { describe, it, expect, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Engine } from './engine.js';
import { SecretVault } from './secret-vault.js';
import { reloadConfig } from './config.js';
import type { LynoxConfig } from '../types/index.js';

/**
 * The BOOT proof for the Google client pair.
 *
 * `google-client-pair.test.ts` proves the resolver decides correctly. That is not
 * the property that broke: the old code resolved each half through a DIFFERENT
 * mechanism — the store for the id, the `?? process.env` tail for the secret — and
 * a unit test of a resolver cannot see which mechanism `init()` actually reaches
 * for. Point the engine back at the store and every resolver test stays green.
 *
 * So this boots a real Engine against a tmp data dir and asserts what the engine
 * HANDED TO the auth factory: the source it chose and, for the case that
 * matters, the secret VALUE. (Until 2026-09-01 that factory was
 * `createGoogleTools`, which built the credential AND the tools together. The
 * two were split so the tools can exist before the credential does; the pair
 * now goes to `createGoogleAuth`, and this file follows the pair.) A resolver that returns the vault id with the env
 * secret still reports `source: 'vault'` — the value is the assertion.
 */
const PROBE_TOOL = 'google_probe_tool';
/**
 * The fixture is a suspect, and here it was the defect. It used to return
 * `tools: []` and capture only `clientId`/`clientSecret`, which made two things
 * UNOBSERVABLE BY CONSTRUCTION rather than by omission: whether the registration
 * loop runs at all, and whether the vault, scopes and key path reach the auth
 * factory. Deleting any of those lines from the engine left every test green.
 * It returns one real tool now and captures the whole options object.
 *
 * Both halves are mocked because the engine now calls both: `createGoogleTools`
 * unconditionally (it takes a resolver and no credential), `createGoogleAuth`
 * only when a pair resolved. `calls` therefore records the PAIR decisions, which
 * is what every assertion below is about.
 */
const captured = vi.hoisted(() => ({
  calls: [] as Record<string, unknown>[],
  /** Every configuration a reload handed the existing credential, in order. */
  reconfigs: [] as Record<string, unknown>[],
  /** Set by the one test that needs createGoogleTools to blow up. */
  explode: false,
}));
vi.mock('../integrations/google/index.js', () => ({
  createGoogleTools: () => ({
    tools: [{ definition: { name: 'google_probe_tool', description: 'probe', parameters: {} }, execute: async () => '' }],
  }),
  createGoogleAuth: (opts: Record<string, unknown>) => {
    captured.calls.push({ ...opts });
    if (captured.explode) throw new Error('createGoogleAuth failed');
    // Connected while it has a client pair: enough for the engine's answer to follow the pair.
    let paired = typeof opts['clientId'] === 'string';
    return {
      isAuthenticated: () => paired,
      get isConfigured() { return paired; },
      hasBrokerRefreshHandle: () => false,
      reconfigure: (cfg: Record<string, unknown>) => {
        captured.reconfigs.push({ ...cfg });
        paired = typeof cfg['clientId'] === 'string';
      },
    };
  },
}));

describe('Engine boot — the Google client pair is resolved from ONE source', () => {
  const dirs: string[] = [];
  const engines: Engine[] = [];
  // GOOGLE_SERVICE_ACCOUNT_KEY belongs here since one case sets it: freshDataDir
  // is what stops a marker leaking from one case into the next, and a key it does
  // not know about leaks silently.
  const ENV_KEYS = ['LYNOX_DATA_DIR', 'LYNOX_VAULT_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET',
    'GOOGLE_SERVICE_ACCOUNT_KEY',
    'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE'] as const;
  const saved = new Map<string, string | undefined>();

  function setEnv(key: string, value: string | undefined): void {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }

  afterEach(async () => {
    for (const e of engines) { try { await e.shutdown(); } catch { /* best effort */ } }
    engines.length = 0;
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    saved.clear();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
    captured.calls.length = 0;
    captured.explode = false;
    captured.reconfigs.length = 0;
    reloadConfig();
  });

  function freshDataDir(label: string): string {
    const dir = mkdtempSync(join(tmpdir(), `lynox-${label}-`));
    dirs.push(dir);
    // Clear every marker: one leaked from the ambient environment would make a
    // self-host case silently assert the managed path.
    for (const k of ENV_KEYS) setEnv(k, undefined);
    setEnv('LYNOX_DATA_DIR', dir);
    return dir;
  }

  async function boot(): Promise<Engine> {
    reloadConfig();
    const engine = new Engine({} as LynoxConfig);
    engines.push(engine);
    await engine.init();
    return engine;
  }

  it('env pair only → source is env, and the env values are what got built', async () => {
    const dir = freshDataDir('cp-env');
    setEnv('GOOGLE_CLIENT_ID', 'env-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'env-secret');
    // The two arguments no test anywhere set a value for, so their VALUES were
    // never exercised: presence alone survives `scopes: undefined` and a renamed
    // env key, which is exactly what a config-field rename produces.
    setEnv('LYNOX_VAULT_KEY', 'test-vault-key-for-boot-0000000000');
    setEnv('GOOGLE_SERVICE_ACCOUNT_KEY', '/tmp/sa-key.json');
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      google_oauth_scopes: ['https://www.googleapis.com/auth/calendar.events'],
    }, null, 2) + '\n');

    const engine = await boot();
    expect(engine.getGoogleClientSource()).toBe('env');
    // toStrictEqual, and the reason is narrower than "the whole object": a subset
    // match cannot see an EXTRA argument at all, and plain toEqual sees one only
    // if its value is defined — `extra: process.env['UNSET']` slips through both.
    // Passing the secret a second time under another name is exactly the shape
    // this module exists against, so the strict form is the one that holds.
    expect(captured.calls.at(-1)).toStrictEqual({
      clientId: 'env-id',
      clientSecret: 'env-secret',
      serviceAccountKeyPath: '/tmp/sa-key.json',
      vault: expect.anything(),
      scopes: ['https://www.googleapis.com/auth/calendar.events'],
      // §3.8 threads the live host-policy view in, so every Google call obeys
      // `network_policy`. `expect.anything()` here keeps the strict shape's real
      // property (an EXTRA argument still fails); the identity is asserted on
      // the next line, because that is the part a snapshot would break.
      hostPolicy: expect.anything(),
      // §3.10's token-change hook, threaded at every construction site so the
      // `connections` row follows the credential. Same treatment as
      // `hostPolicy`: presence in the strict shape (an EXTRA argument still
      // fails), behaviour on its own below — presence alone is satisfied by
      // `() => {}`, which is the whole failure mode this wave exists against.
      onTokenChange: expect.any(Function),
      // The grant a stored token is minted under, and the record of Google's
      // refusal of it: presence here, behaviour in `google-epochs.test.ts`.
      mintGrant: expect.any(Function),
      onProviderRevoked: expect.any(Function),
    });
    // Identity, not equality: a `{ ...this._toolContext }` snapshot deep-equals
    // the context and would pass the block above, while freezing the policy at
    // boot — an operator's later `deny-all` would then not reach Google at all.
    // Mutation: spread the context at the call site ⇒ this must fail.
    expect(captured.calls.at(-1)?.hostPolicy, 'the LIVE context, not a copy')
      .toBe(engine.getToolContext());
    // The BOOT path has its own registration loop, and deleting it survived
    // every suite until this line — the reload fix closed only the other copy.
    expect(engine.registry.find(PROBE_TOOL), 'the boot must register the built tools').toBeDefined();
  });

  it('the boot hook writes the connection row, and a refresh keeps granted_at', async () => {
    freshDataDir('cp-row');
    setEnv('GOOGLE_CLIENT_ID', 'env-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'env-secret');
    setEnv('LYNOX_VAULT_KEY', 'test-vault-key-for-boot-0000000000');
    const engine = await boot();

    // The hook the boot actually handed in — not one this test constructs. A
    // test that calls its own handler proves the handler, never the wiring.
    const hook = captured.calls.at(-1)?.onTokenChange as
      ((e: { reason: string; tokenData: { scopes: string[]; email?: string; expires_at: number } | null }) => void) | undefined;
    expect(hook, 'the boot must hand in a token-change hook').toBeDefined();

    const store = (engine as unknown as { _connectionStore: {
      get(id: string): { name: string; kind: string; configJson: string; vaultKeys: string[] } | undefined;
    } | null })._connectionStore;
    expect(store, 'the store must be RETAINED — it used to go out of scope').not.toBeNull();
    expect(store!.get('google'), 'no row before a grant').toBeUndefined();

    hook!({ reason: 'grant', tokenData: { scopes: ['s1'], email: 'a@b.c', expires_at: 1 } });
    const row = store!.get('google');
    expect(row?.kind).toBe('google');
    expect(row?.name).toBe('a@b.c');
    expect(row?.vaultKeys).toEqual(['GOOGLE_OAUTH_TOKENS']);
    const granted = (JSON.parse(row!.configJson) as { granted_at: string; scopes: string[]; client_source: string }).granted_at;
    expect(granted).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect((JSON.parse(row!.configJson) as { client_source: string }).client_source).toBe('env');

    // A refresh replaces an access token under an authorisation that already
    // exists. Rewriting `granted_at` here would answer "when was this last
    // used", which is a different question — and nothing would say so.
    hook!({ reason: 'refresh', tokenData: { scopes: ['s1', 's2'], email: 'a@b.c', expires_at: 2 } });
    const after = store!.get('google');
    expect((JSON.parse(after!.configJson) as { granted_at: string }).granted_at).toBe(granted);
    expect((JSON.parse(after!.configJson) as { scopes: string[] }).scopes).toEqual(['s1', 's2']);

    hook!({ reason: 'disconnect', tokenData: null });
    expect(store!.get('google'), 'the row goes with the grant').toBeUndefined();
  });

  it('the row id is CONSTANT, so a reconnect under another account leaves no orphan', async () => {
    freshDataDir('cp-row-id');
    setEnv('LYNOX_VAULT_KEY', 'test-vault-key-for-boot-0000000000');
    setEnv('GOOGLE_CLIENT_ID', 'env-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'env-secret');
    const engine = await boot();
    const hook = captured.calls.at(-1)?.['onTokenChange'] as
      ((e: { reason: string; tokenData: { scopes: string[]; email?: string; expires_at: number } | null }) => void);
    const store = (engine as unknown as { _connectionStore: {
      get(id: string): { name: string } | undefined;
      getByKind(kind: string): { id: string }[];
    } | null })._connectionStore!;

    hook({ reason: 'grant', tokenData: { scopes: ['s'], email: 'first@x.y', expires_at: 1 } });
    hook({ reason: 'grant', tokenData: { scopes: ['s'], email: 'second@x.y', expires_at: 2 } });
    // Keying on the address would leave `first@x.y` standing forever with a
    // vault slot that no longer holds its token — one slot, one row.
    expect(store.getByKind('google').map((r) => r.id)).toEqual(['google']);
    expect(store.get('google')?.name).toBe('second@x.y');
  });

  it('leaves a FOREIGN connection sitting on the same id completely alone', async () => {
    // `connections.id` is a global primary key and an `api` profile's id is
    // `slugify(title)`, so a user who sets up an API called "Google" owns this
    // id first. An unconditional upsert would replace their kind, name,
    // endpoints, auth shape and vault keys — and repoint any trigger that
    // references the row — for a slot nothing reads yet.
    freshDataDir('cp-row-collision');
    setEnv('LYNOX_VAULT_KEY', 'test-vault-key-for-boot-0000000000');
    setEnv('GOOGLE_CLIENT_ID', 'env-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'env-secret');
    const engine = await boot();
    const hook = captured.calls.at(-1)?.['onTokenChange'] as
      ((e: { reason: string; tokenData: { scopes: string[]; email?: string; expires_at: number } | null }) => void);
    const store = (engine as unknown as { _connectionStore: {
      get(id: string): { kind: string; name: string; configJson: string; vaultKeys: string[] } | undefined;
      upsert(row: Record<string, unknown>): void;
    } | null })._connectionStore!;

    const theirs = {
      id: 'google', kind: 'api', name: 'Google Custom Search', subjectId: null,
      direction: 'outbound', configJson: JSON.stringify({ base_url: 'https://example.test' }),
      vaultKeys: ['THEIR_API_KEY'], status: 'active',
    };
    store.upsert(theirs);

    hook({ reason: 'grant', tokenData: { scopes: ['s'], email: 'a@b.c', expires_at: 1 } });
    const afterGrant = store.get('google');
    expect(afterGrant?.kind, 'their row must survive a Google grant').toBe('api');
    expect(afterGrant?.name).toBe('Google Custom Search');
    expect(afterGrant?.vaultKeys).toEqual(['THEIR_API_KEY']);

    hook({ reason: 'refresh', tokenData: { scopes: ['s'], expires_at: 2 } });
    expect(store.get('google')?.kind).toBe('api');

    hook({ reason: 'disconnect', tokenData: null });
    // `remove` is kind-scoped, so a Google disconnect must not delete it either.
    expect(store.get('google')?.kind, 'their row must survive a Google disconnect').toBe('api');
  });

  it('a disconnect removes the row even if the event still carries a grant', async () => {
    freshDataDir('cp-row-stale');
    setEnv('LYNOX_VAULT_KEY', 'test-vault-key-for-boot-0000000000');
    setEnv('GOOGLE_CLIENT_ID', 'env-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'env-secret');
    const engine = await boot();
    const hook = captured.calls.at(-1)?.['onTokenChange'] as
      ((e: { reason: string; tokenData: { scopes: string[]; email?: string; expires_at: number } | null }) => void);
    const store = (engine as unknown as { _connectionStore: { get(id: string): unknown } | null })._connectionStore!;

    hook({ reason: 'grant', tokenData: { scopes: ['s'], expires_at: 1 } });
    expect(store.get('google')).toBeDefined();
    // The handler reads the REASON, not only the payload. Keyed on the payload
    // alone, announcing before clearing `tokenData` would leave the row behind
    // — and the ordering inside `_dropTokens` is not something a consumer of
    // the event should have to know.
    hook({ reason: 'disconnect', tokenData: { scopes: ['s'], expires_at: 1 } });
    expect(store.get('google'), 'the reason alone must be enough').toBeUndefined();
  });

  /**
   * §3.10's failure mode, named in the PRD: *"a hook missing at the claim site
   * means the D8 connection row is never written for the flow Stage 1 exists
   * for"*. Presence at two of three sites looks like coverage and is not, so
   * this drives each site and asserts the hook it handed in actually WRITES.
   */
  it('all THREE construction sites hand in a working hook — boot, reload, claim', async () => {
    type Hook = (e: { reason: string; tokenData: { scopes: string[]; email?: string; expires_at: number } | null }) => void;
    const grant = { reason: 'grant', tokenData: { scopes: ['s'], email: 'x@y.z', expires_at: 1 } };
    function rowAfterLastHook(engine: Engine): unknown {
      const opts = captured.calls.at(-1);
      expect(opts, 'this site must call the auth factory at all').toBeDefined();
      const hook = opts?.['onTokenChange'] as Hook | undefined;
      expect(hook, 'this site handed in NO token-change hook').toBeDefined();
      const store = (engine as unknown as { _connectionStore: { get(id: string): unknown } | null })._connectionStore;
      hook!(grant);
      return store?.get('google');
    }

    // ── 1. boot, with a pair
    freshDataDir('cp-three-boot');
    captured.calls.length = 0;
    setEnv('LYNOX_VAULT_KEY', 'test-vault-key-for-boot-0000000000');
    setEnv('GOOGLE_CLIENT_ID', 'env-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'env-secret');
    const booted = await boot();
    expect(rowAfterLastHook(booted), 'boot site').toBeDefined();

    // ── 2. reloadGoogle, after the pair appears
    freshDataDir('cp-three-reload');
    captured.calls.length = 0;
    setEnv('LYNOX_VAULT_KEY', 'test-vault-key-for-boot-0000000000');
    const reloaded = await boot();
    expect(captured.calls, 'no pair at boot ⇒ no construction').toHaveLength(0);
    setEnv('GOOGLE_CLIENT_ID', 'late-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'late-secret');
    expect(await reloaded.reloadGoogle()).toBe(true);
    expect(rowAfterLastHook(reloaded), 'reload site').toBeDefined();

    // ── 3. ensureGoogleAuth — the CLAIM path, and the one the PRD warns about.
    // A brokered tenant resolves NO pair, so this site is the only one that
    // ever builds its credential.
    freshDataDir('cp-three-claim');
    captured.calls.length = 0;
    setEnv('LYNOX_VAULT_KEY', 'test-vault-key-for-boot-0000000000');
    setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst_claim');
    const brokered = await boot();
    expect(captured.calls, 'a brokered tenant builds nothing at boot').toHaveLength(0);
    expect(await brokered.ensureGoogleAuth()).not.toBeNull();
    expect(rowAfterLastHook(brokered), 'claim site').toBeDefined();
  });

  it('the engine builds a Google credential in exactly ONE place, and assigns it only from null', () => {
    // The process holds one Google credential for its lifetime. The behavioural tests cover the
    // sites that exist TODAY; this is the membership half: a second construction site, or an
    // assignment that replaces the credential, would pass them silently. Comments and string
    // contents are stripped so a sentence cannot satisfy a count.
    const strip = (src: string): string => src
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      .replace(/'(?:[^'\\\n]|\\.)*'/g, "''");
    const src = strip(readFileSync(fileURLToPath(new URL('./engine.ts', import.meta.url)), 'utf8'));
    expect(src.match(/\bcreateGoogleAuth\s*\(/g) ?? [], 'the factory is called from `_createGoogleAuth` only').toHaveLength(1);
    const creates = [...src.matchAll(/\bthis\._createGoogleAuth\s*\(/g)];
    expect(creates, '`_createGoogleAuth` is called from two places').toHaveLength(2);
    const body = (head: string): [number, number] => {
      const at = src.indexOf(head);
      return [at, src.indexOf('\n  }\n', at)];
    };
    const [slot, slotEnd] = body('private async _googleAuthSlot(');
    const [revoke, revokeEnd] = body('async withGoogleAuthToRevoke<');
    expect(slot, 'the creation slot exists').toBeGreaterThan(-1);
    expect(revoke, 'the revoke helper exists').toBeGreaterThan(-1);
    const within = (i: number, [a, b]: [number, number]): boolean => i > a && i < b;
    expect(creates.filter((c) => within(c.index, [slot, slotEnd])), 'one is the creation slot').toHaveLength(1);
    expect(creates.filter((c) => within(c.index, [revoke, revokeEnd])), 'the other the revoke helper').toHaveLength(1);
    // The revoke helper's credential is never installed: it touches no field of the slot.
    expect(src.slice(revoke, revokeEnd)).not.toMatch(/this\._googleAuth(?:Held|Creating)?\s*=(?!=)/);

    // Every installed credential comes through the slot, and the slot builds nothing while a
    // revoke's own credential holds the vault's token: the wait stands before the creation.
    const slotCalls = [...src.matchAll(/\bthis\._googleAuthSlot\s*\(/g)];
    expect(slotCalls.filter((c) => !within(c.index, [slot, slotEnd])), 'the four creation paths: boot, claim, broker build, reload').toHaveLength(4);
    const slotBody = src.slice(slot, slotEnd);
    const waits = slotBody.indexOf('this._googleRevoking');
    expect(waits, 'the slot waits for a running revoke').toBeGreaterThan(-1);
    expect(waits < slotBody.indexOf('this._createGoogleAuth('), 'before it creates').toBe(true);
    const assigns = [...src.matchAll(/\bthis\._googleAuth\s*=(?!=)/g)];
    expect(assigns, '`_googleAuth` has one assignment').toHaveLength(1);
    const line = src.slice(src.lastIndexOf('\n', assigns[0]!.index), assigns[0]!.index);
    expect(line, 'guarded by null').toMatch(/this\._googleAuth === null &&/);

    // No other construction of the credential: only the factory builds a `GoogleAuth` of this
    // module. (The Vertex provider builds google-auth-library's class of the same name.)
    const root = fileURLToPath(new URL('..', import.meta.url));
    const constructions = execFileSync('git', ['grep', '-l', 'new GoogleAuth(', '--', '*.ts', ':!*.test.ts'], { cwd: root, encoding: 'utf8' })
      .split('\n').filter(Boolean)
      .filter((f) => /from '[^']*google-auth\.js'/.test(readFileSync(join(root, f), 'utf8')));
    expect(constructions).toEqual(['integrations/google/index.ts']);
    // The exported factory has no caller outside the engine's helper.
    const callers = execFileSync('git', ['grep', '-l', 'createGoogleAuth(', '--', '*.ts', ':!*.test.ts'], { cwd: root, encoding: 'utf8' })
      .split('\n').filter(Boolean).sort();
    expect(callers).toEqual(['core/engine.ts', 'integrations/google/index.ts']);
  });

  it('an env pair on a provisioned instance is the managed broker', async () => {
    freshDataDir('cp-broker');
    setEnv('GOOGLE_CLIENT_ID', 'env-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'env-secret');
    setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst_boot');
    const engine = await boot();
    expect(engine.isGoogleManagedBroker()).toBe(true);
  });

  it('an empty env id leaves Google unbuilt — `??` would have passed it through', async () => {
    freshDataDir('cp-empty');
    setEnv('GOOGLE_CLIENT_ID', '');           // an unset var interpolated to ''
    setEnv('GOOGLE_CLIENT_SECRET', 'env-secret');
    const engine = await boot();
    expect(engine.getGoogleClientSource()).toBeNull();
    expect(captured.calls).toHaveLength(0);
  });

  it('BOTH sources → the vault wins, and the built secret is the VAULT secret', async () => {
    // THE case. The old readers took the id from the vault and the secret from the
    // environment, because the store preloads only the secret and never consents it.
    // Asserting `source === 'vault'` alone would pass against that defect — the id
    // did come from the vault. The secret value is what makes this test real, and
    // it is red against any resolver that reads through SecretStore.
    freshDataDir('cp-both');
    setEnv('LYNOX_VAULT_KEY', 'test-vault-key-for-boot-0000000000');
    const seed = new SecretVault();
    seed.set('GOOGLE_CLIENT_ID', 'vault-id');
    seed.set('GOOGLE_CLIENT_SECRET', 'vault-secret');

    setEnv('GOOGLE_CLIENT_ID', 'env-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'env-secret');

    const engine = await boot();
    expect(engine.getGoogleClientSource()).toBe('vault');
    expect(captured.calls.at(-1)).toMatchObject({ clientId: 'vault-id', clientSecret: 'vault-secret' });
    // A tenant running their OWN client is not the broker — and the marker is
    // set here on purpose, because without it this assertion reads false for the
    // wrong reason: freshDataDir clears the marker, so it would pass with the
    // source term deleted. The point is that a provisioned instance resolving
    // from the VAULT is still not the broker.
    setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst_vault_byo');
    expect(engine.isGoogleManagedBroker(), 'a vault pair is the tenant\'s own, marker or not').toBe(false);
  });

  it('env id + vault secret builds NOTHING — the config tier must not re-assemble it', async () => {
    // The hole the first version of this change left open. userConfig used to be a
    // MIRROR: config.ts copied the env id into it and engine-init copied the vault
    // secret into it, so this exact split re-assembled one tier down and was reported
    // as source 'config' — a source that had never held a pair. Real path: an
    // operator rotates GOOGLE_CLIENT_ID in the environment while the old secret
    // sits in the vault, and gets PROJECT-B's id with PROJECT-A's secret, i.e.
    // invalid_client.
    freshDataDir('cp-crossmix');
    setEnv('LYNOX_VAULT_KEY', 'test-vault-key-for-boot-0000000000');
    const seed = new SecretVault();
    seed.set('GOOGLE_CLIENT_SECRET', 'PROJECT-A-secret');   // vault: secret only

    setEnv('GOOGLE_CLIENT_ID', 'PROJECT-B-id');             // env: id only

    const engine = await boot();
    expect(engine.getGoogleClientSource()).toBeNull();
    expect(captured.calls).toHaveLength(0);
  });

  it('config→vault migration is PAIR-ATOMIC: an old vault secret blocks it, and nothing is deleted', async () => {
    // The fix-round's own regression. The migration loop decides per FIELD: it skips
    // a name the vault already holds. With an old secret in the vault and the
    // operator's CURRENT pair in config.json, the secret entry was skipped, the id
    // was moved in beside the OLD secret, and the id was then deleted from
    // config.json — a vault pair assembled from two eras, and no way back because the
    // correct id was gone from disk. Destructive, and it manufactured exactly the
    // mixed pair this whole change exists to prevent.
    const dir = freshDataDir('cp-migrate');
    setEnv('LYNOX_VAULT_KEY', 'test-vault-key-for-boot-0000000000');
    const seed = new SecretVault();
    seed.set('GOOGLE_CLIENT_SECRET', 'PROJECT-A-secret');   // an older era, secret only

    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      google_client_id: 'PROJECT-B-id',
      google_client_secret: 'PROJECT-B-secret',
    }, null, 2) + '\n');

    const engine = await boot();

    // Nothing may be built from a pair assembled across the two eras.
    // No `if (built)` here, and that is the point: guarding the equality made it
    // stop firing in exactly the case where the config tier stops producing a
    // pair at all — the assert above still passes against `undefined`, so the
    // whole test went green with NOTHING built.
    const built = captured.calls.at(-1);
    expect(built, 'the config pair must reach createGoogleAuth').toBeDefined();
    expect(built?.clientSecret).not.toBe('PROJECT-A-secret');
    expect(built).toMatchObject({ clientId: 'PROJECT-B-id', clientSecret: 'PROJECT-B-secret' });
    expect(engine.getGoogleClientSource()).not.toBe('vault');

    // And config.json must still hold the operator's pair — it is the only copy.
    const after = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8')) as Record<string, unknown>;
    expect(after['google_client_id']).toBe('PROJECT-B-id');
    expect(after['google_client_secret']).toBe('PROJECT-B-secret');
  });

  it('reloadGoogle resolves the CONFIG tier when the migration was blocked', async () => {
    // Its own test rather than an appendix to the one above: a reload defect
    // reporting under "migration is PAIR-ATOMIC" sends the reader to the wrong
    // code. The setup is repeated on purpose — sharing it would couple a
    // destructive-migration regression to a reload regression.
    //
    // The config tier only reaches a reload where the config→vault migration did
    // NOT run, and it is conditional (engine-init.ts: vault holds neither,
    // config holds both, env holds neither). An old vault secret is one way to
    // block it; a single env half is another. Everywhere else the pair has moved
    // into the vault by the time reload runs, and the vault tier wins.
    const dir = freshDataDir('cp-reload-config');
    setEnv('LYNOX_VAULT_KEY', 'test-vault-key-for-boot-0000000000');
    const seed = new SecretVault();
    seed.set('GOOGLE_CLIENT_SECRET', 'PROJECT-A-secret');
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      google_client_id: 'PROJECT-B-id',
      google_client_secret: 'PROJECT-B-secret',
    }, null, 2) + '\n');

    const engine = await boot();
    const built = captured.calls.at(-1);
    captured.reconfigs.length = 0;
    await engine.reloadGoogle();

    const reloaded = captured.reconfigs.at(-1);
    expect(reloaded, 'reloadGoogle must reconfigure from the config tier').toBeDefined();
    expect(reloaded).toMatchObject({ clientId: 'PROJECT-B-id', clientSecret: 'PROJECT-B-secret' });
    expect(engine.getGoogleClientSource()).toBe('config');
    // The vault handle itself, asserted where one actually exists: nulling this
    // argument would leave the tools unable to read a stored token, and until
    // now nothing looked at it. It is handed in at the one construction.
    expect(built?.['vault'], 'the vault must reach createGoogleAuth').toBeDefined();
  });

  it('reloadGoogle drives the whole reported state, in both directions', async () => {
    // Five things hang off a reload and each was killed by nothing before this:
    // the resolved source, the managed-broker verdict, the GoogleAuth handle,
    // the registered tools, and the return value. They are asserted in one test
    // because they are one state machine — a reload that half-updates is the
    // failure mode.
    //
    // The consequence that makes this more than tidiness: `GET /api/secrets/status`
    // reports `configured.google` from `getGoogleClientSource() !== null`
    // (src/server/http-api.ts). A source left standing after the credentials are
    // removed therefore tells the settings surface that Google is configured on
    // an engine that resolves nothing. (`GET /api/google/status` does NOT show
    // this — it returns early on a null GoogleAuth and never reaches
    // client_source. An earlier version of this comment named it, and it was
    // wrong: that endpoint cannot display the symptom.)
    freshDataDir('cp-reload-source');
    const engine = await boot();
    expect(engine.getGoogleClientSource()).toBeNull();
    expect(captured.calls).toHaveLength(0);

    // ── nothing → an env pair, on a SELF-HOST engine.
    setEnv('GOOGLE_CLIENT_ID', 'late-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'late-secret');
    expect(await engine.reloadGoogle(), 'a reload that builds must report success').toBe(true);
    expect(engine.getGoogleClientSource()).toBe('env');
    expect(captured.calls.at(-1)).toMatchObject({ clientId: 'late-id', clientSecret: 'late-secret' });
    // The POSITIVE half, and it is what makes the null assertion in phase 4 mean
    // anything: without it, `getGoogleAuth()` reads null there because the boot
    // never set a handle, not because the reload cleared one — and deleting the
    // assignment in reloadGoogle stays green. The vacuous-negative trap, one
    // round after fixing the same trap on isGoogleManagedBroker.
    expect(engine.getGoogleAuth(), 'a reload that builds must install the auth handle').not.toBeNull();
    // The literal reading of "every Google tool was dead": deleting the
    // registration loop used to survive every suite, because the fixture
    // returned no tools. It returns one now, so the loop is observable.
    expect(engine.registry.find(PROBE_TOOL), 'the built tools must reach the registry').toBeDefined();
    // The other three arguments the auth factory is handed. Deleting any of them
    // used to survive every suite, because the fixture captured only id and
    // secret. Presence, not value — in THIS phase there is no vault key and no
    // configured scope list, so the values are legitimately undefined; the
    // vault's VALUE is asserted in the migration case below, where one exists.
    const opts = Object.keys(captured.calls.at(-1) ?? {});
    for (const key of ['vault', 'scopes', 'serviceAccountKeyPath']) {
      expect(opts, `the auth factory must still be handed ${key}`).toContain(key);
    }
    // An env pair alone is NOT the managed broker — the provisioning marker is
    // the other half of that verdict.
    expect(engine.isGoogleManagedBroker(), 'env alone is a self-host pair').toBe(false);

    // ── the same pair, now on a provisioned instance. No reload: the verdict
    // reads process.env live, so it flips without one. Calling reloadGoogle here
    // would look like the cause and be decoration — measured, deleting it left
    // the suite green.
    setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst_reload');
    expect(engine.isGoogleManagedBroker(), 'env + a provisioning marker IS the broker').toBe(true);

    // An EMPTY marker is not a marker. The shape is the one this module's own
    // header calls out: a deployment interpolating an unset variable
    // (`NAME=${NAME:-}`) hands the process an empty string rather than nothing.
    // Weakening the check to `!== undefined` would make a self-host engine
    // report as the managed broker, and only this case catches that.
    setEnv('LYNOX_MANAGED_INSTANCE_ID', '');
    expect(engine.isGoogleManagedBroker(), 'an empty marker is not a provisioned instance').toBe(false);
    setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst_reload');

    // ── and back to nothing.
    setEnv('GOOGLE_CLIENT_ID', undefined);
    setEnv('GOOGLE_CLIENT_SECRET', undefined);
    const handle = engine.getGoogleAuth();
    expect(await engine.reloadGoogle(), 'a reload that leaves no pair must report not connected').toBe(false);
    expect(engine.getGoogleClientSource(), 'the source must clear').toBeNull();
    expect(engine.isGoogleManagedBroker(), 'and the broker verdict with it').toBe(false);
    // The object stays: the one credential takes the configuration without a pair in place, so
    // every holder of it sees the change. With nothing left to use it reads as absent.
    expect((engine as unknown as { _googleAuth: unknown })._googleAuth, 'the one credential stays').toBe(handle);
    expect(captured.reconfigs.at(-1), 'the credentials go from its configuration').not.toHaveProperty('clientId', expect.anything());
    expect(engine.getGoogleAuth(), 'the auth handle reads as absent with the credentials gone').toBeNull();
  });

  it('reloadGoogle reconfigures the one credential and never builds a second one', async () => {
    // The process holds ONE Google credential: the tools, the mail context and the routes read the
    // same object. A reload that built a new one left the mail context on the old one, whose
    // refresh then wrote the vault under a configuration that was no longer in force.
    freshDataDir('cp-reload-one');
    setEnv('GOOGLE_CLIENT_ID', 'first-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'first-secret');
    const engine = await boot();
    const handleBefore = engine.getGoogleAuth();
    expect(handleBefore, 'the boot must have built the credential').not.toBeNull();
    const builds = captured.calls.length;

    setEnv('GOOGLE_CLIENT_ID', 'second-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'second-secret');
    // A build that would throw is never reached: nothing is built.
    captured.explode = true;
    expect(await engine.reloadGoogle()).toBe(true);
    expect(captured.calls, 'a reload builds nothing when a credential exists').toHaveLength(builds);
    expect(engine.getGoogleAuth(), 'the same object, reconfigured').toBe(handleBefore);
    expect(captured.reconfigs.at(-1)).toMatchObject({ clientId: 'second-id', clientSecret: 'second-secret' });
  });

  it('reloadGoogle reports failure when building the first credential throws', async () => {
    // No pair at boot, so nothing exists; the reload is the first build, and it throws.
    freshDataDir('cp-reload-throw');
    const engine = await boot();
    expect(engine.getGoogleAuth()).toBeNull();
    setEnv('GOOGLE_CLIENT_ID', 'boom-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'boom-secret');
    captured.explode = true;
    expect(await engine.reloadGoogle(), 'a reload that throws must report failure').toBe(false);
    expect(engine.getGoogleAuth()).toBeNull();
    expect(engine.getGoogleClientSource(), 'the source reflects the attempted pair').toBe('env');
  });

  it('reloadGoogle re-resolves after the pair has migrated into the vault', async () => {
    // reloadGoogle has a live production caller — `POST /api/google/reload`
    // (src/server/http-api.ts). What it did NOT have was a test: the HTTP API
    // suite replaces it with a vi.fn(), so the real method ran nowhere.
    //
    // This case is the ordinary shape: config.json supplies the pair, init
    // migrates it into the vault, and the reload therefore resolves 'vault'
    // even though config.json is where the operator wrote it.
    const dir = freshDataDir('cp-reload');
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      google_client_id: 'cfg-id',
      google_client_secret: 'cfg-secret',
    }, null, 2) + '\n');
    const engine = await boot();
    captured.reconfigs.length = 0;

    await engine.reloadGoogle();

    const rebuilt = captured.reconfigs.at(-1);
    expect(rebuilt, 'reloadGoogle must hand the pair on').toBeDefined();
    expect(rebuilt).toMatchObject({ clientId: 'cfg-id', clientSecret: 'cfg-secret' });
    expect(engine.getGoogleClientSource()).toBe('vault');
  });

  it('two first calls of ensureGoogleAuth at once (claim and preview) get one object, built once', async () => {
    freshDataDir('cp-slot-ensure');
    setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst_slot');
    const engine = await boot();
    expect(captured.calls).toHaveLength(0);
    const [a, b] = await Promise.all([engine.ensureGoogleAuth(), engine.ensureGoogleAuth()]);
    expect(a).not.toBeNull();
    expect(b).toBe(a);
    expect(captured.calls, 'the creation is shared, not repeated').toHaveLength(1);
  });

  it('ensureGoogleAuth and reloadGoogle at once, and two reloads at once, end with one object', async () => {
    freshDataDir('cp-slot-mixed');
    setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst_slot');
    const engine = await boot();
    setEnv('GOOGLE_CLIENT_ID', 'late-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'late-secret');
    const [claimed] = await Promise.all([engine.ensureGoogleAuth(), engine.reloadGoogle()]);
    await Promise.all([engine.reloadGoogle(), engine.reloadGoogle()]);
    expect(captured.calls).toHaveLength(1);
    expect((engine as unknown as { _googleAuth: unknown })._googleAuth).toBe(claimed);
    // The pair reached the one object, whichever call created it.
    expect(captured.reconfigs.at(-1)).toMatchObject({ clientId: 'late-id' });
  });

  it('a first creation that fails leaves the slot empty, and the next call creates', async () => {
    freshDataDir('cp-slot-fail');
    setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst_slot');
    const engine = await boot();
    captured.explode = true;
    const [a, b] = await Promise.all([engine.ensureGoogleAuth(), engine.ensureGoogleAuth()]);
    expect(a).toBeNull();
    expect(b).toBeNull();
    captured.explode = false;
    expect(await engine.ensureGoogleAuth()).not.toBeNull();
  });

  it('a claim that joins a broker build which kept nothing creates its own', async () => {
    // The broker build keeps a credential only when it loaded a token with the control plane's
    // handle; the claim keeps whatever it builds. Joined to the first, the claim must not be
    // handed the first's empty answer.
    freshDataDir('cp-slot-join');
    setEnv('LYNOX_VAULT_KEY', 'test-vault-key-for-boot-0000000000');
    setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst_slot');
    new SecretVault().set('GOOGLE_OAUTH_TOKENS', '{"stored":"without a handle"}');
    const engine = await boot();
    expect(engine.getGoogleAuth(), 'the broker build at boot kept nothing').toBeNull();
    const [, claimed] = await Promise.all([engine.reloadGoogle(), engine.ensureGoogleAuth()]);
    expect(claimed, 'the claim gets a credential').not.toBeNull();
  });

  it('boot, claim, two reloads and a pair change keep the same object throughout', async () => {
    freshDataDir('cp-slot-life');
    setEnv('GOOGLE_CLIENT_ID', 'first-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'first-secret');
    setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst_slot');
    const engine = await boot();
    const one = (engine as unknown as { _googleAuth: unknown })._googleAuth;
    expect(one).not.toBeNull();
    expect(await engine.ensureGoogleAuth()).toBe(one);
    await engine.reloadGoogle();
    await engine.reloadGoogle();
    setEnv('GOOGLE_CLIENT_ID', 'second-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'second-secret');
    await engine.reloadGoogle();
    expect(engine.getGoogleAuth()).toBe(one);
    expect(captured.calls).toHaveLength(1);
  });

  it('no pair anywhere → nothing built, no source', async () => {
    freshDataDir('cp-none');
    const engine = await boot();
    expect(engine.getGoogleClientSource()).toBeNull();
    expect(captured.calls).toHaveLength(0);
  });
});
