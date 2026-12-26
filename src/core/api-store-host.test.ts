import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { ConnectionStore } from './connection-store.js';
import { ApiStore, askAboutHolder, purgeRecordedTokens, STORED_PROFILE_PREAMBLE, type ApiProfile } from './api-store.js';
import { tokenFingerprint } from './oauth-refresh-failure.js';

/**
 * One profile per host, and the grant record's two projections (the
 * `connections.status` column and the `vault_keys` purge trail).
 *
 * The host rule exists because `http_request` resolves the credential by
 * hostname alone: two profiles on one host used to be last-write-wins, and the
 * attach sent whichever had loaded last without a word.
 */
describe('ApiStore — one profile per host', () => {
  const tmpDirs: string[] = [];
  const engines: EngineDb[] = [];

  function makeCs(): ConnectionStore {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-apihost-'));
    tmpDirs.push(dir);
    const engine = new EngineDb(join(dir, 'engine.db'), '');
    engines.push(engine);
    return new ConnectionStore(engine);
  }

  function profile(id: string, baseUrl: string, over: Partial<ApiProfile> = {}): ApiProfile {
    return { id, name: id, base_url: baseUrl, description: `${id} API`, auth: { type: 'bearer', vault_keys: [`${id.toUpperCase()}_KEY`] }, ...over };
  }

  afterEach(() => {
    for (const e of engines.splice(0)) { try { e.close(); } catch { /* ignore */ } }
    for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('refuses to save a second profile on a host another profile holds, and names the holder', () => {
    const store = new ApiStore();
    expect(store.save(profile('crm-a', 'https://api.crm.example/v1'))).toEqual({ ok: true, isNew: true });
    const second = store.save(profile('crm-b', 'https://api.crm.example/v2'));
    expect(second.ok).toBe(false);
    expect(second.ok ? '' : second.reason).toContain('"crm-a" already maps to api.crm.example');
    expect(store.get('crm-b')).toBeUndefined();
    // The holder is untouched and still resolves.
    expect(store.getByHostname('api.crm.example')?.id).toBe('crm-a');
  });

  it('sends the actor to the user, not to a delete, when it refuses', () => {
    const store = new ApiStore();
    store.save(profile('crm-a', 'https://api.crm.example/v1'));
    const second = store.save(profile('crm-b', 'https://api.crm.example/v2'));
    expect(second.ok ? '' : second.reason).toContain('Ask the user whether the existing connection should be updated instead, and call it by its stored name below, not by its id "crm-a".');
    expect(second.ok ? '' : second.reason).not.toContain('delete');
  });

  it('asks about the holder by its id and shows its stored name in the stored-text fence', () => {
    const store = new ApiStore();
    store.save(profile('store-3f9a1c0b7e42', 'https://acme-goods.myshopify.com/admin/api', { name: 'Acme Goods' }));
    const second = store.save(profile('acme-goods', 'https://acme-goods.myshopify.com/admin/api/2'));
    expect(second.ok ? '' : second.reason).toMatch(/Nothing was saved\. Ask the user whether the existing connection should be updated instead, and call it by its stored name below, not by its id "store-3f9a1c0b7e42"\.\n<api_profile_stored>\n[^\n]+\nName: Acme Goods\n<\/api_profile_stored>$/);
  });

  it('lets a profile the boot left on a shared host save in place, but no third one join', () => {
    const store = new ApiStore();
    store.register(profile('crm-a', 'https://api.crm.example/v1'));
    store.register(profile('crm-b', 'https://api.crm.example/v2'));
    // An expiry, a revocation, an edit — none of them makes the conflict worse.
    expect(store.save(profile('crm-a', 'https://api.crm.example/v1', { description: 'edited' }))).toEqual({ ok: true, isNew: false });
    expect(store.get('crm-a')?.description).toBe('edited');
    expect(store.getHostConflict('api.crm.example')).toEqual(['crm-a', 'crm-b']);
    expect(store.save(profile('crm-c', 'https://api.crm.example/v3')).ok).toBe(false);
  });

  it('saves the same profile again on its own host (an update is not a second profile)', () => {
    const store = new ApiStore();
    store.save(profile('crm-a', 'https://api.crm.example/v1'));
    expect(store.save(profile('crm-a', 'https://api.crm.example/v1', { description: 'changed' }))).toEqual({ ok: true, isNew: false });
    expect(store.getByHostname('api.crm.example')?.description).toBe('changed');
  });

  it('refuses an update that moves a profile onto a host another profile holds', () => {
    const store = new ApiStore();
    store.save(profile('crm-a', 'https://api.crm.example/v1'));
    store.save(profile('billing', 'https://api.billing.example/v1'));
    const moved = store.save(profile('billing', 'https://api.crm.example/v1'));
    expect(moved.ok).toBe(false);
    // Refused means nothing moved: billing keeps its old host.
    expect(store.getByHostname('api.billing.example')?.id).toBe('billing');
    expect(store.getByHostname('api.crm.example')?.id).toBe('crm-a');
  });

  it('releases the old host when an update moves a profile away, so a new profile can take it', () => {
    const store = new ApiStore();
    store.save(profile('crm-a', 'https://api.old.example/v1'));
    expect(store.save(profile('crm-a', 'https://api.new.example/v1')).ok).toBe(true);
    expect(store.getByHostname('api.old.example')).toBeUndefined();
    // Without the release, the old host kept pointing at crm-a and this was refused.
    expect(store.save(profile('crm-b', 'https://api.old.example/v1'))).toEqual({ ok: true, isNew: true });
    expect(store.getByHostname('api.old.example')?.id).toBe('crm-b');
  });

  it('marks a duplicate host at boot instead of dropping a profile, and resolves it on delete', () => {
    const store = new ApiStore();
    // `register` is what the boot paths call; it must not refuse here, or a
    // restart would silently lose a profile that already existed.
    expect(store.register(profile('crm-a', 'https://api.crm.example/v1'))).toBe(true);
    expect(store.register(profile('crm-b', 'https://api.crm.example/v2'))).toBe(true);
    expect(store.get('crm-a')).toBeDefined();
    expect(store.get('crm-b')).toBeDefined();
    expect(store.getByHostname('api.crm.example')).toBeUndefined();
    expect(store.getHostConflict('api.crm.example')).toEqual(['crm-a', 'crm-b']);

    expect(store.unregister('crm-b')).toBe(true);
    expect(store.getHostConflict('api.crm.example')).toBeUndefined();
    expect(store.getByHostname('api.crm.example')?.id).toBe('crm-a');
  });

  it('boots both profiles of a pre-existing duplicate out of engine.db as a marked conflict', () => {
    const cs = makeCs();
    // Rows written directly, as a database from before the rule would hold them.
    const writer = new ApiStore();
    writer.setConnectionStore(cs);
    writer.save(profile('crm-a', 'https://api.crm.example/v1'));
    writer.save(profile('crm-b', 'https://api.other.example/v1'));
    // Move crm-b onto crm-a's host behind the store's back.
    const row = cs.get('crm-b');
    expect(row).toBeDefined();
    cs.upsert({ ...row!, configJson: JSON.stringify({ ...JSON.parse(row!.configJson) as object, base_url: 'https://api.crm.example/v2' }) });

    const booted = new ApiStore();
    expect(booted.loadFromConnections(cs)).toBe(2);
    expect(booted.get('crm-a')).toBeDefined();
    expect(booted.get('crm-b')).toBeDefined();
    expect(booted.getHostConflict('api.crm.example')).toEqual(['crm-a', 'crm-b']);
  });

  it('says so in the operator log when the boot marks a shared host', () => {
    const store = new ApiStore();
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      store.register(profile('crm-a', 'https://api.crm.example/v1'));
      store.register(profile('crm-b', 'https://api.crm.example/v2'));
    } finally {
      spy.mockRestore();
    }
    expect(writes.join('')).toContain('Host api.crm.example is mapped by more than one profile (crm-a, crm-b)');
  });

  // Leaving an empty id set behind instead of deleting the host key is a mutation
  // that survives, and it has to: every reader is size-gated — `getByHostname` wants
  // exactly one id, `getHostConflict` more than one, the holder lookup finds nobody
  // in it, `_releaseHost` returns when its delete finds nothing, and the admit path
  // reuses the set it finds. Nothing exposes the map itself, so an empty set and a
  // missing key are the same thing to every caller. The delete stays because it keeps
  // the map from growing; do not add a test that reaches into the private field.
  it('hands the host\'s rate bucket to the profile that remains, not the one that left', () => {
    const store = new ApiStore();
    // The throttled profile boots first, the unthrottled one shares its host.
    store.register(profile('crm-a', 'https://api.crm.example/v1', { rate_limit: { requests_per_second: 1 } }));
    store.register(profile('crm-b', 'https://api.crm.example/v2'));
    store.unregister('crm-a');
    // crm-b declares no limit, so none of crm-a's may linger on the host.
    expect(store.checkRateLimit('api.crm.example')).toBeNull();
    expect(store.checkRateLimit('api.crm.example')).toBeNull();
  });

  it('gives the remaining profile its OWN rate limit back once the other one leaves', () => {
    const store = new ApiStore();
    store.register(profile('crm-a', 'https://api.crm.example/v1', { rate_limit: { requests_per_second: 1 } }));
    // The later profile's generous limit is the one on the host while both stay.
    store.register(profile('crm-b', 'https://api.crm.example/v2', { rate_limit: { requests_per_second: 100 } }));
    store.unregister('crm-b');
    expect(store.checkRateLimit('api.crm.example')).toBeNull();
    // crm-a's own 1/s applies again, not none and not crm-b's.
    expect(store.checkRateLimit('api.crm.example')).not.toBeNull();
  });

  it('names the ids of a shared host in a stable order, whichever booted first', () => {
    const store = new ApiStore();
    store.register(profile('crm-b', 'https://api.crm.example/v2'));
    store.register(profile('crm-a', 'https://api.crm.example/v1'));
    expect(store.getHostConflict('api.crm.example')).toEqual(['crm-a', 'crm-b']);
  });

  it('drops a rate bucket when an update removes the profile\'s rate_limit', () => {
    const store = new ApiStore();
    store.save(profile('crm-a', 'https://api.crm.example/v1', { rate_limit: { requests_per_second: 1 } }));
    expect(store.checkRateLimit('api.crm.example')).toBeNull();
    expect(store.checkRateLimit('api.crm.example')).not.toBeNull();
    store.save(profile('crm-a', 'https://api.crm.example/v1'));
    expect(store.checkRateLimit('api.crm.example')).toBeNull();
    expect(store.checkRateLimit('api.crm.example')).toBeNull();
  });

  it('does not refuse a profile against its own stale host entry', () => {
    const store = new ApiStore();
    const stored = profile('crm-a', 'https://api.crm.example/v1');
    store.save(stored);
    // A caller that edits the object it handed over leaves the host index pointing
    // at the old address. No engine path does this — every write builds a new
    // object — but the id in that index is still this profile's own, and a save
    // must not be refused against itself.
    stored.base_url = 'https://api.other.example/v1';

    const again = store.save(profile('crm-a', 'https://api.crm.example/v2'));

    expect(again.ok).toBe(true);
    expect(store.get('crm-a')?.base_url).toBe('https://api.crm.example/v2');
  });

  it('keeps refusing a vault-slot collision at boot, unlike a shared host', () => {
    const store = new ApiStore();
    expect(store.register(profile('x-y', 'https://api.one.example/v1'))).toBe(true);
    // `x-y` and `x_y` derive the same slot; marking cannot make that safe.
    expect(store.register(profile('x_y', 'https://api.two.example/v1'))).toBe(false);
    expect(store.get('x_y')).toBeUndefined();
  });
});

describe('ApiStore — grant record projections', () => {
  const tmpDirs: string[] = [];
  const engines: EngineDb[] = [];

  function makeCs(): ConnectionStore {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-apigrant-'));
    tmpDirs.push(dir);
    const engine = new EngineDb(join(dir, 'engine.db'), '');
    engines.push(engine);
    return new ConnectionStore(engine);
  }

  afterEach(() => {
    for (const e of engines.splice(0)) { try { e.close(); } catch { /* ignore */ } }
    for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  const oauthProfile = (over: Partial<ApiProfile> = {}): ApiProfile => ({
    id: 'crm-api',
    name: 'CRM',
    base_url: 'https://api.crm.example/v1',
    description: 'CRM API',
    auth: {
      type: 'oauth2',
      vault_keys: ['CRM_CLIENT_ID', 'CRM_CLIENT_SECRET'],
      oauth: { token_url: 'https://api.crm.example/oauth/token', grant_type: 'refresh_token', client_id_key: 'CRM_CLIENT_ID', client_secret_key: 'CRM_CLIENT_SECRET' },
    },
    ...over,
  });

  it('projects a revoked grant into connections.status, and a live one as active', () => {
    const cs = makeCs();
    const store = new ApiStore();
    store.setConnectionStore(cs);
    store.save(oauthProfile());
    expect(cs.get('crm-api')?.status).toBe('active');
    store.save(oauthProfile({ oauth_grant: { state: 'revoked', revoked_fp: '0123456789abcdef', revoked_at: '2026-09-22T00:00:00.000Z' } }));
    expect(cs.get('crm-api')?.status).toBe('revoked');
  });

  it('never reads the status column back: the record in config_json is the one writer', () => {
    const cs = makeCs();
    const store = new ApiStore();
    store.setConnectionStore(cs);
    store.save(oauthProfile());
    // A column that disagrees with the record changes nothing on load.
    const row = cs.get('crm-api');
    cs.upsert({ ...row!, status: 'revoked' });
    const booted = new ApiStore();
    booted.loadFromConnections(cs);
    expect(booted.get('crm-api')?.oauth_grant).toBeUndefined();
  });

  it('does not project a revocation for a profile that is no longer oauth2', () => {
    const cs = makeCs();
    const store = new ApiStore();
    store.setConnectionStore(cs);
    // The oauth block is left over from before; the type decides.
    const leftover = oauthProfile().auth!.oauth!;
    store.save({ ...oauthProfile({ oauth_grant: { state: 'revoked' } }), auth: { type: 'bearer', vault_keys: ['CRM_KEY'], oauth: leftover } });
    expect(cs.get('crm-api')?.status).toBe('active');
  });

  it('does not project a revocation for an oauth2 profile moved to client credentials — the attach lets it through', () => {
    const cs = makeCs();
    const store = new ApiStore();
    store.setConnectionStore(cs);
    const base = oauthProfile({ oauth_grant: { state: 'revoked' } });
    store.save({ ...base, auth: { ...base.auth!, oauth: { ...base.auth!.oauth!, grant_type: 'client_credentials' } } });
    expect(cs.get('crm-api')?.status).toBe('active');
  });

  it('reads a null vault_keys as naming nothing', () => {
    const cs = makeCs();
    const store = new ApiStore();
    store.setConnectionStore(cs);
    store.save({ ...oauthProfile(), auth: { type: 'bearer', vault_keys: null as unknown as string[] } });
    expect(cs.get('crm-api')?.vaultKeys).toEqual([]);
  });

  it('does not project a revocation for a record that only carries a stamp', () => {
    const cs = makeCs();
    const store = new ApiStore();
    store.setConnectionStore(cs);
    store.save(oauthProfile({ oauth_grant: { minted_by: '0123456789abcdef', minted_for: 'fedcba9876543210' } }));
    expect(cs.get('crm-api')?.status).toBe('active');
  });

  it('does not project a revocation for a profile that names no grant type', () => {
    // `fetch_token` reads a missing `grant_type` as client credentials, so such a
    // profile has no user grant to revoke. Nothing pinned the difference between
    // "is refresh_token" and "is not client_credentials" until this.
    const cs = makeCs();
    const store = new ApiStore();
    store.setConnectionStore(cs);
    const base = oauthProfile({ oauth_grant: { state: 'revoked' } });
    const oauth = { ...base.auth!.oauth! };
    delete (oauth as { grant_type?: unknown }).grant_type;
    store.save({ ...base, auth: { ...base.auth!, oauth } });

    expect(cs.get('crm-api')?.status).toBe('active');
  });

  it.each(['connected', 'no-refresh', 'refresh-dead'] as const)('does not project %s as revoked', (state) => {
    const cs = makeCs();
    const store = new ApiStore();
    store.setConnectionStore(cs);
    // Only a revocation blocks the profile. The other three say what the last
    // exchange left behind, and a connection the user can still use must not
    // be shown as dead because the record carries something.
    store.save(oauthProfile({ oauth_grant: { origin: 'callback', state } }));
    expect(cs.get('crm-api')?.status).toBe('active');
  });

  // The `typeof k === 'string'` guard inside `collectVaultKeys` cannot be killed on
  // its own: `parseVaultKeys` filters the same way when the column is read back, so
  // a non-string that slips into the write is invisible to every reader. The two
  // together are one guarantee; this test pins the pair. Keep the write-side guard —
  // the column is what a later purge trusts — and do not read the raw column here to
  // make it fail on its own.
  it('lists only string entries of vault_keys in the trail', () => {
    const cs = makeCs();
    const store = new ApiStore();
    store.setConnectionStore(cs);
    store.save({ ...oauthProfile(), auth: { type: 'bearer', vault_keys: [5, 'CRM_KEY'] as unknown as string[] } });
    expect(cs.get('crm-api')?.vaultKeys).toEqual(['CRM_KEY']);
  });

  it('lists what the attach reads from an array-like vault_keys: its first two entries', () => {
    const cs = makeCs();
    const store = new ApiStore();
    store.setConnectionStore(cs);
    store.save({ ...oauthProfile(), auth: { type: 'basic', basic_format: 'user_pass_split', vault_keys: { 0: 'CRM_USER', 1: 'CRM_PASS', 2: 'CRM_UNREAD' } as unknown as string[] } });
    expect(cs.get('crm-api')?.vaultKeys).toEqual(['CRM_USER', 'CRM_PASS']);
  });

  it.each([
    ['basic-auth key field', { type: 'basic', username_key: '', password_key: 'CRM_PASS' }],
    ['oauth key field', { type: 'oauth2', oauth: { token_url: 'https://api.crm.example/oauth/token', grant_type: 'refresh_token', client_id_key: '', client_secret_key: 'CRM_CLIENT_SECRET' } }],
  ])('lists no empty name from an empty %s in the trail', (_label, auth) => {
    const cs = makeCs();
    const store = new ApiStore();
    store.setConnectionStore(cs);
    store.save({ ...oauthProfile(), auth: auth as ApiProfile['auth'] });
    const listed = cs.get('crm-api')?.vaultKeys;
    expect(listed).toContain(auth.type === 'basic' ? 'CRM_PASS' : 'CRM_CLIENT_SECRET');
    expect(listed).not.toContain('');
  });

  it('lists the derived token names in the trail only for an oauth2 profile', () => {
    const cs = makeCs();
    const store = new ApiStore();
    store.setConnectionStore(cs);
    store.save({ ...oauthProfile(), auth: { type: 'bearer', vault_keys: ['CRM_KEY'] } });
    expect(cs.get('crm-api')?.vaultKeys).toEqual(['CRM_KEY']);
  });

  it('does not count the profile itself as "another profile" when the purge runs before it left the store', () => {
    const store = new ApiStore();
    store.register(oauthProfile({ oauth_grant: { written: [{ name: 'CRM_API_ACCESS_TOKEN', fp: tokenFingerprint('at-1') }] } }));
    const values: Record<string, string> = { CRM_API_ACCESS_TOKEN: 'at-1' };
    const vault = {
      resolve: (n: string) => values[n] ?? null,
      deleteSecret: (n: string) => { const had = n in values; delete values[n]; return had; },
    } as unknown as import('../types/index.js').SecretStoreLike;
    const purge = purgeRecordedTokens(store, store.get('crm-api')!, vault);
    expect(purge.removed).toEqual(['CRM_API_ACCESS_TOKEN']);
  });

  it('reports a token it could not LOOK at as not-removable, never as nothing-to-do', () => {
    // A scoped vault view answers null for a key outside its scope, exactly as an
    // empty vault does. Without the out-of-scope branch the loop `continue`s past
    // the name, it lands in none of the three buckets, and the caller reads an
    // empty result as "already clean" while the token is still there.
    const store = new ApiStore();
    store.register(oauthProfile({ oauth_grant: { written: [{ name: 'CRM_API_ACCESS_TOKEN', fp: tokenFingerprint('at-1') }] } }));
    const scopedView = {
      resolve: () => null,
      explainUnresolved: (n: string) => (n === 'CRM_API_ACCESS_TOKEN' ? 'out-of-scope' : undefined),
      deleteSecret: () => false,
    } as unknown as import('../types/index.js').SecretStoreLike;
    const purge = purgeRecordedTokens(store, store.get('crm-api')!, scopedView);
    expect(purge.removed).toEqual([]);
    // notVisible, NOT notRemovable: the caller renders the latter as "this vault
    // has no working delete here", which names a broken delete path for a name
    // the scope merely refused to show. Delete works fine.
    expect(purge.notVisible).toEqual(['CRM_API_ACCESS_TOKEN']);
    expect(purge.notRemovable).toEqual([]);
    // And not quietly in `kept` either — "still in the vault, the user may need
    // it" is a third wrong sentence for a name nobody was allowed to look at.
    expect(purge.kept).toEqual([]);
  });

  it('reports a CONFIGURED key it could not look at, not only a recorded write', () => {
    // Two name sources reach this function. Fixing only the `recordedWrites`
    // half left a profile's own configured keys falling out of `kept` in
    // silence — the same "reads as done while it is still there" the bucket
    // exists to prevent, on the other pass.
    const store = new ApiStore();
    store.register(oauthProfile({ auth: { type: 'oauth2', oauth: { token_url: 'https://crm.test/t', client_id_key: 'CRM_CLIENT_ID', client_secret_key: 'CRM_CLIENT_SECRET' } } }));
    const scopedView = {
      resolve: () => null,
      explainUnresolved: (n: string) => (n === 'CRM_CLIENT_SECRET' ? 'out-of-scope' : undefined),
      deleteSecret: () => false,
    } as unknown as import('../types/index.js').SecretStoreLike;
    const purge = purgeRecordedTokens(store, store.get('crm-api')!, scopedView);
    expect(purge.notVisible).toContain('CRM_CLIENT_SECRET');
    expect(purge.kept).not.toContain('CRM_CLIENT_SECRET');
  });

  it('never offers a PROTECTED key for removal, from EITHER name source', () => {
    // Both passes driven on purpose: the profile carries the key as a configured
    // `vault_keys` entry AND as a recorded write, so pass 1 and pass 2 each meet
    // it. An earlier version of this test named only the configured half while
    // its title claimed both.
    //
    // And the assertion names every bucket rather than two: `notRemovable` would
    // otherwise absorb it and print "Could NOT remove ANTHROPIC_API_KEY" — a
    // different wrong sentence about a key that is simply not this profile's.
    const store = new ApiStore();
    store.register(oauthProfile({
      auth: { type: 'bearer', vault_keys: ['ANTHROPIC_API_KEY'] },
      oauth_grant: { written: [{ name: 'ANTHROPIC_API_KEY', fp: tokenFingerprint('sk-ant-x') }] },
    }));
    const scopedView = {
      resolve: () => null,
      explainUnresolved: () => 'out-of-scope',
      deleteSecret: () => false,
    } as unknown as import('../types/index.js').SecretStoreLike;
    const purge = purgeRecordedTokens(store, store.get('crm-api')!, scopedView);
    expect(purge.notVisible).not.toContain('ANTHROPIC_API_KEY');
    expect(purge.removed).not.toContain('ANTHROPIC_API_KEY');
    expect(purge.notRemovable).not.toContain('ANTHROPIC_API_KEY');
    expect(purge.kept).not.toContain('ANTHROPIC_API_KEY');
  });

  it('lists a basic profile\'s username and password keys in the trail', () => {
    const cs = makeCs();
    const store = new ApiStore();
    store.setConnectionStore(cs);
    store.save({ ...oauthProfile(), auth: { type: 'basic', basic_format: 'user_pass_split', username_key: 'CRM_USER', password_key: 'CRM_PASS' } });
    expect([...(cs.get('crm-api')?.vaultKeys ?? [])].sort()).toEqual(['CRM_PASS', 'CRM_USER']);
  });

  it('does not throw on a neighbour whose vault_keys is not an array', () => {
    const store = new ApiStore();
    store.register(oauthProfile({ oauth_grant: { written: [{ name: 'CRM_API_ACCESS_TOKEN', fp: tokenFingerprint('at-1') }] } }));
    store.register({ ...oauthProfile(), id: 'broken', base_url: 'https://broken.example/v1', auth: { type: 'bearer', vault_keys: {} as unknown as string[] } });
    const values: Record<string, string> = { CRM_API_ACCESS_TOKEN: 'at-1' };
    const vault = {
      resolve: (n: string) => values[n] ?? null,
      deleteSecret: (n: string) => { const had = n in values; delete values[n]; return had; },
    } as unknown as import('../types/index.js').SecretStoreLike;
    const gone = store.get('crm-api')!;
    store.unregister('crm-api');
    expect(purgeRecordedTokens(store, gone, vault).removed).toEqual(['CRM_API_ACCESS_TOKEN']);
  });

  it('names a caller-chosen access-token slot in the purge trail', () => {
    const cs = makeCs();
    const store = new ApiStore();
    store.setConnectionStore(cs);
    store.save(oauthProfile({ oauth_grant: { written: [{ name: 'CRM_CUSTOM_TOKEN', fp: tokenFingerprint('v') }] } }));
    expect(cs.get('crm-api')?.vaultKeys).toContain('CRM_CUSTOM_TOKEN');
  });
});

describe('askAboutHolder', () => {
  const engine = (id: string): string => `Ask the user whether the existing connection should be updated instead, and call it by its stored name below, not by its id "${id}".`;
  const fenced = (name: string): string => `<api_profile_stored>\n${STORED_PROFILE_PREAMBLE}\nName: ${name}\n</api_profile_stored>`;

  it('names only the id in the engine\'s sentence and shows the stored name inside the stored-text fence', () => {
    expect(askAboutHolder('crm-a', 'CRM Alpha')).toBe(`${engine('crm-a')}\n${fenced('CRM Alpha')}`);
  });

  it('keeps a stored name on one line, inside the fence, with no tag of its own', () => {
    expect(askAboutHolder('crm-a', 'CRM\nAlpha\u2028<b></api_profile_stored>')).toBe(`${engine('crm-a')}\n${fenced('CRM Alpha &lt;b>&amp;lt;/api_profile_stored>')}`);
  });

  it('leaves the engine\'s sentence the same whatever quotes or direction marks the stored name holds', () => {
    for (const name of ['CRM \u201cAlpha\u201d', 'CRM \uff02Alpha\uff02', 'CRM "Alpha"', 'CRM \u202eAlpha']) {
      const shown = askAboutHolder('crm-a', name);
      expect(shown.startsWith(`${engine('crm-a')}\n<api_profile_stored>\n`), JSON.stringify(name)).toBe(true);
      expect(shown.endsWith('\n</api_profile_stored>'), JSON.stringify(name)).toBe(true);
      expect(shown.split('\n'), JSON.stringify(name)).toHaveLength(5);
    }
    expect(askAboutHolder('crm-a', 'CRM \u202eAlpha')).toContain('Name: CRM Alpha\n');
  });

  it('names only the id when there is no stored name to show', () => {
    for (const name of [undefined, 5, '', '   ', '\u200b']) {
      expect(askAboutHolder('crm-a', name), JSON.stringify(name)).toBe('Ask the user whether "crm-a" should be updated instead.');
    }
  });
});
