import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineDb } from './engine-db.js';
import { ConnectionStore } from './connection-store.js';
import { GrantLedger } from './grant-ledger.js';
import { ApiStore, type ApiProfile } from './api-store.js';
import {
  ERASURE_DEADLINE_MS, closeGoogleEndedUnseen, closeGoogleOnProviderRefusal, closeGoogleRemoval, endedGrants, mintGoogleGrant,
  setErasureOnDeleteForTests, setProviderErasureForTests, writeConnectionRecord,
} from './connection-erasure.js';
import { googleMintHandler, googleProviderRevokedHandler, recordGoogleRemoval, runGoogleEpochBoot } from './google-epochs.js';
import { GoogleAuth, GoogleDisconnectedDuringRefreshError } from '../integrations/google/google-auth.js';
import type { SecretVault } from './secret-vault.js';
import { installPinnedFetchBridge, dnsLookupStub } from '../../tests/helpers/pinned-fetch-bridge.js';

const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);
vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn(async () => dnsLookupStub()) },
}));

let restoreBridge: (() => void) | undefined;
beforeAll(() => { restoreBridge = installPinnedFetchBridge(); });
afterAll(() => { restoreBridge?.(); });

const KEY = 'GOOGLE_OAUTH_TOKENS';
const READ = 'https://www.googleapis.com/auth/gmail.readonly';
const DRIVE = 'https://www.googleapis.com/auth/drive.file';

/** A vault over a map, with the two faults the boot must survive: a write that throws, a key that does not decrypt. */
function makeVault() {
  const store = new Map<string, string>();
  const state = { failSet: false, wrongKey: false };
  const vault = {
    get: (k: string) => (state.wrongKey ? null : store.get(k) ?? null),
    set: (k: string, v: string) => { if (state.failSet) throw new Error('disk full'); store.set(k, v); },
    delete: (k: string) => store.delete(k),
    has: (k: string) => store.has(k),
  };
  return { vault: vault as unknown as SecretVault, store, state };
}

/** A deferred answer, so a test can act while a call waits for it. */
function deferred(): { promise: Promise<Response>; resolve: (r: Response) => void } {
  let resolve: (r: Response) => void = () => {};
  const promise = new Promise<Response>((r) => { resolve = r; });
  return { promise, resolve };
}

const ok = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
const refused = (): Response => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
const settle = (): Promise<void> => new Promise((r) => setImmediate(r));

describe('Google epochs', () => {
  let dir: string;
  let db: EngineDb;
  let raw: import('better-sqlite3').Database;
  let ledger: GrantLedger;
  let v: ReturnType<typeof makeVault>;
  let dbAvailable: boolean;
  let n: number;
  let restoreSwitches: Array<() => void>;

  const auth = (): GoogleAuth => new GoogleAuth({
    clientId: 'test-client', clientSecret: 'test-secret', vault: v.vault,
    mintGrant: googleMintHandler(() => (dbAvailable ? raw : null)),
    onProviderRevoked: googleProviderRevokedHandler(() => (dbAvailable ? raw : null)),
  });
  const consent = async (a: GoogleAuth, opts: { expired?: boolean; scopes?: string[] } = {}): Promise<string> => {
    n++;
    const access = `access-token-${String(n)}-xxxxxxxx`;
    await a.setTokens({
      access_token: access, refresh_token: `refresh-token-${String(n)}-xxxxxxxx`,
      expires_at: opts.expired ? Date.now() - 1000 : Date.now() + 3_600_000, scopes: opts.scopes ?? [READ],
    });
    return access;
  };
  const records = () => raw.prepare('SELECT * FROM connection_records ORDER BY id').all() as Array<Record<string, unknown>>;
  const openEpoch = () => ledger.openEpoch('google', 'google');
  const storedGrant = (): string | undefined => {
    const s = v.store.get(KEY);
    return s === undefined ? undefined : (JSON.parse(s) as { grant_id?: string }).grant_id;
  };
  const removal = (a: GoogleAuth, cause: 'owner_delete' | 'client_switch' = 'owner_delete', principal: 'owner' | 'cp' = 'owner') =>
    recordGoogleRemoval(dbAvailable ? raw : null, v.vault, a, cause, principal, new Date());
  const tokenObject = (a: GoogleAuth): unknown => (a as unknown as { tokenData: unknown }).tokenData;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-google-epochs-'));
    db = new EngineDb(join(dir, 'engine.db'));
    raw = db.getDb();
    ledger = new GrantLedger(raw);
    v = makeVault();
    dbAvailable = true;
    n = 0;
    restoreSwitches = [];
    mockFetch.mockReset();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    for (const r of restoreSwitches) r();
    vi.restoreAllMocks();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('drop → reconnect → drop: each connection is its own epoch, and an event about an earlier grant closes nothing', async () => {
    const a = auth();
    await consent(a, { expired: true });
    const g1 = a.grantId!;
    const e1 = ledger.epochOf(g1, 'google')!;
    const stale = auth(); // a second instance bound to the first grant

    // Drop 1, the owner's revoke: the record closes E1 before the revoke awaits; a claim lands in
    // that await and opens an epoch of its own, which today's revoke() then drops the token of.
    expect(removal(a)).toMatchObject({ closedIt: true });
    const revokeAnswer = deferred();
    mockFetch.mockImplementationOnce(() => revokeAnswer.promise);
    const revoking = a.revoke();
    await consent(a);
    const window = a.grantId!;
    const e2 = ledger.epochOf(window, 'google')!;
    revokeAnswer.resolve(ok({}));
    await revoking;

    // Reconnect: a consent, so a new epoch; the window's epoch is superseded.
    await consent(a);
    const g2 = a.grantId!;
    const e3 = ledger.epochOf(g2, 'google')!;

    // Google refuses the first grant to the stale instance: recorded by that grant, closes nothing.
    mockFetch.mockImplementationOnce(async () => refused());
    await expect(stale.getAccessToken()).rejects.toThrow('Token refresh failed');
    // The vault keeps the reconnect's token: the stale refusal deleted nothing.
    expect(storedGrant()).toBe(g2);
    expect(a.isAuthenticated()).toBe(true);

    // Drop 2, by the grant of the reconnect.
    expect(removal(a)).toMatchObject({ closedIt: true });

    expect(new Set([e1, e2, e3]).size).toBe(3);
    expect(ledger.epochGrants(e1)).toEqual([g1]);
    expect(ledger.epochGrants(e2)).toEqual([window]);
    expect(ledger.epochGrants(e3)).toEqual([g2]);
    expect(openEpoch()).toBeUndefined();
    expect(records().map((r) => [r['cause'], r['principal'], r['named_grant'], r['epoch_id'], r['closed_it']])).toEqual([
      ['owner_delete', 'owner', g1, e1, 1],
      ['superseded', 'system', window, e2, 1],
      ['provider_revoked', 'provider', g1, e1, 0],
      ['owner_delete', 'owner', g2, e3, 1],
    ]);
    // Each record's epoch holds exactly its named grant.
    for (const r of records()) expect(ledger.epochGrants(r['epoch_id'] as string)).toEqual([r['named_grant']]);
  });

  it('a scope-change joins the epoch of the grant it refreshed, by membership, and the owner\'s revoke through the second instance closes it', async () => {
    const a0 = auth();
    await consent(a0, { expired: true });
    const g1 = a0.grantId!;
    const e1 = ledger.epochOf(g1, 'google')!;
    const b = auth(); // on T1/G1 too

    mockFetch.mockImplementationOnce(async () => ok({ access_token: 'access-a0-refreshed', expires_in: 3600, scope: `${READ} ${DRIVE}` }));
    await expect(a0.getAccessToken()).resolves.toBe('access-a0-refreshed');
    const g1a = a0.grantId!;
    expect(g1a).not.toBe(g1);
    expect(ledger.get(g1a)).toMatchObject({ kind: 'google', reason: 'scope-change' });

    // B's refresh names G1, which is no longer the epoch's last grant but still lies in it.
    mockFetch.mockImplementationOnce(async () => ok({ access_token: 'access-b-refreshed', expires_in: 3600, scope: `${DRIVE} ${READ}` }));
    await expect(b.getAccessToken()).resolves.toBe('access-b-refreshed');
    const g1b = b.grantId!;
    expect(storedGrant()).toBe(g1b);
    expect(ledger.epochGrants(e1)).toEqual([g1, g1a, g1b]);
    expect(openEpoch()?.epoch_id).toBe(e1);

    expect(removal(b)).toMatchObject({ closedIt: true });
    expect(records().map((r) => [r['cause'], r['named_grant'], r['epoch_id'], r['closed_it']])).toEqual([['owner_delete', g1b, e1, 1]]);
    expect(ledger.epoch(e1)).toMatchObject({ last_grant_id: g1b });
  });

  it('a refresh that answers the same scopes in another order mints nothing and keeps the grant', async () => {
    const a = auth();
    await consent(a, { expired: true, scopes: [READ, DRIVE] });
    const g1 = a.grantId!;
    mockFetch.mockImplementationOnce(async () => ok({ access_token: 'access-refreshed-xx', expires_in: 3600, scope: `${DRIVE} ${READ}` }));
    await a.getAccessToken();
    expect(a.grantId).toBe(g1);
    expect(storedGrant()).toBe(g1);
    expect((raw.prepare("SELECT COUNT(*) AS c FROM connection_grants WHERE kind = 'google'").get() as { c: number }).c).toBe(1);
  });

  it('a stale credential\'s scope-change refresh stores nothing over the newer consent, and a grant in no open epoch mints nothing', async () => {
    const a = auth();
    await consent(a, { expired: true });
    const stale = auth();
    const first = stale.grantId!;
    await consent(a); // the stale instance's grant is now in a closed epoch
    const live = storedGrant();
    mockFetch.mockImplementationOnce(async () => ok({ access_token: 'access-stale-xxxxx', expires_in: 3600, scope: `${READ} ${DRIVE}` }));
    // The vault holds another token than the one the stale credential refreshed: the answer is
    // dropped, and the caller is told to retry rather than handed a token nobody stored.
    await expect(stale.getAccessToken()).rejects.toThrow('changed while it was refreshed');
    expect(stale.grantId).toBe(first);
    expect(storedGrant()).toBe(live);
    expect((raw.prepare("SELECT COUNT(*) AS c FROM connection_grants WHERE reason = 'scope-change'").get() as { c: number }).c).toBe(0);
    // The membership test decides it, not a join the closed epoch refuses: no mint was tried and failed.
    expect(vi.mocked(console.warn).mock.calls.map((c) => String(c[0])).some((l) => l.includes('Google grant mint failed'))).toBe(false);
    expect(mintGoogleGrant(raw, 'scope-change', first, new Date())).toBeNull();
    expect(mintGoogleGrant(raw, 'scope-change', 'a-grant-in-no-epoch', new Date())).toBeNull();
  });

  it('a stale instance refused on a token the live one rotated records nothing; the live one refused on its own token deletes it, records the grant and closes the epoch', async () => {
    const a = auth();
    await consent(a, { expired: true });
    const g1 = a.grantId!;
    const e1 = ledger.epochOf(g1, 'google')!;
    const stale = auth(); // bound to the same token, before the rotation
    // The live instance refreshes: Google rotates the refresh token, the grant stays. The answer
    // expires within the refresh buffer, so the next call refreshes again.
    mockFetch.mockImplementationOnce(async () => ok({ access_token: 'access-rotated-xxxx', refresh_token: 'refresh-token-rotated-x', expires_in: 1, scope: READ }));
    await a.getAccessToken();
    expect(storedGrant()).toBe(g1);

    // The stale instance presents the outdated token and is refused: no record, the vault and the
    // epoch stay, and only its own copy goes.
    mockFetch.mockImplementationOnce(async () => refused());
    await expect(stale.getAccessToken()).rejects.toThrow('Token refresh failed');
    expect(records()).toEqual([]);
    expect(openEpoch()?.epoch_id).toBe(e1);
    expect(storedGrant()).toBe(g1);
    expect(stale.isAuthenticated()).toBe(false);

    // The grant is gone after all: the live instance is refused on the token the vault holds. It
    // deletes it, the refusal is recorded by the grant, and that record closes the epoch.
    mockFetch.mockImplementationOnce(async () => refused());
    await expect(a.getAccessToken()).rejects.toThrow('Token refresh failed');
    expect(v.store.has(KEY)).toBe(false);
    expect(a.isAuthenticated()).toBe(false);
    expect(openEpoch()).toBeUndefined();
    expect(records().map((r) => [r['cause'], r['principal'], r['named_grant'], r['epoch_id'], r['closed_it']])).toEqual([
      ['provider_revoked', 'provider', g1, e1, 1],
    ]);
  });

  it('a stale instance refused while a scope-change grant of the same epoch is stored records nothing, and the epoch stays open', async () => {
    const a = auth();
    await consent(a, { expired: true });
    const g1 = a.grantId!;
    const e1 = ledger.epochOf(g1, 'google')!;
    const stale = auth();
    // The live instance refreshes: a rotated token with other scopes, so a scope-change grant joins E1.
    mockFetch.mockImplementationOnce(async () => ok({ access_token: 'access-scoped-xxxxx', refresh_token: 'refresh-token-scoped-x', expires_in: 3600, scope: `${READ} ${DRIVE}` }));
    await a.getAccessToken();
    const g2 = a.grantId!;
    expect(g2).not.toBe(g1);
    expect(ledger.epochGrants(e1)).toEqual([g1, g2]);

    mockFetch.mockImplementationOnce(async () => refused());
    await expect(stale.getAccessToken()).rejects.toThrow('Token refresh failed');
    expect(records()).toEqual([]);
    expect(openEpoch()?.epoch_id).toBe(e1);
    expect(storedGrant()).toBe(g2);
    expect(stale.isAuthenticated()).toBe(false);
  });

  it('a stale instance refused while the stored grant shares an epoch that is already closed records the refusal, closing nothing', async () => {
    const a = auth();
    await consent(a, { expired: true });
    const g1 = a.grantId!;
    const e1 = ledger.epochOf(g1, 'google')!;
    const stale = auth();
    // A scope-change grant joins E1, then the owner's removal closes E1 by it; the token stays stored.
    mockFetch.mockImplementationOnce(async () => ok({ access_token: 'access-scoped-xxxxx', refresh_token: 'refresh-token-scoped-x', expires_in: 3600, scope: `${READ} ${DRIVE}` }));
    await a.getAccessToken();
    const g2 = a.grantId!;
    expect(ledger.epochGrants(e1)).toEqual([g1, g2]);
    expect(removal(a)).toMatchObject({ closedIt: true });

    mockFetch.mockImplementationOnce(async () => refused());
    await expect(stale.getAccessToken()).rejects.toThrow('Token refresh failed');
    expect(records().map((r) => [r['cause'], r['principal'], r['named_grant'], r['epoch_id'], r['closed_it']])).toEqual([
      ['owner_delete', 'owner', g2, e1, 1],
      ['provider_revoked', 'provider', g1, e1, 0],
    ]);
    expect(openEpoch()).toBeUndefined();
    expect(storedGrant()).toBe(g2);
  });

  it('a stale instance refused after a new consent records its grant in its closed epoch, closing nothing, and keeps the new token', async () => {
    const a = auth();
    await consent(a, { expired: true });
    const g1 = a.grantId!;
    const e1 = ledger.epochOf(g1, 'google')!;
    const stale = auth();
    await consent(a); // a new consent: E1 is superseded, a new epoch opens
    const g2 = a.grantId!;
    const e2 = ledger.epochOf(g2, 'google')!;

    mockFetch.mockImplementationOnce(async () => refused());
    await expect(stale.getAccessToken()).rejects.toThrow('Token refresh failed');
    expect(records().map((r) => [r['cause'], r['principal'], r['named_grant'], r['epoch_id'], r['closed_it']])).toEqual([
      ['superseded', 'system', g1, e1, 1],
      ['provider_revoked', 'provider', g1, e1, 0],
    ]);
    expect(openEpoch()?.epoch_id).toBe(e2);
    expect(storedGrant()).toBe(g2);
  });

  it('a stale instance refused while the stored token carries no grant records the refusal and closes the open epoch', async () => {
    const a = auth();
    await consent(a, { expired: true });
    const g1 = a.grantId!;
    const e1 = ledger.epochOf(g1, 'google')!;
    const stale = auth();
    // Another token without a grant (its mint failed): nothing says the epoch goes on under it.
    const other = JSON.parse(v.store.get(KEY)!) as Record<string, unknown>;
    delete other['grant_id'];
    v.store.set(KEY, JSON.stringify({ ...other, refresh_token: 'refresh-token-no-grant-x' }));

    mockFetch.mockImplementationOnce(async () => refused());
    await expect(stale.getAccessToken()).rejects.toThrow('Token refresh failed');
    expect(records().map((r) => [r['cause'], r['principal'], r['named_grant'], r['epoch_id'], r['closed_it']])).toEqual([
      ['provider_revoked', 'provider', g1, e1, 1],
    ]);
    expect(openEpoch()).toBeUndefined();
    expect(v.store.has(KEY)).toBe(true);
  });

  it('re-consent on a second instance, the stale one cannot write the first token back, reboot: the open epoch holds the newer grant', async () => {
    const a = auth();
    await consent(a, { expired: true });
    const reloaded = auth();
    await consent(reloaded);
    const g2 = reloaded.grantId!;
    const e2 = ledger.epochOf(g2, 'google')!;
    // The stale instance refreshes T1; the vault holds T2, so the answer is not stored.
    mockFetch.mockImplementationOnce(async () => ok({ access_token: 'access-written-back', expires_in: 3600, scope: READ }));
    await expect(a.getAccessToken()).rejects.toThrow('changed while it was refreshed');
    expect(storedGrant()).toBe(g2);

    const booted = auth();
    expect(runGoogleEpochBoot(raw, v.vault, booted, new Date())).toBe('kept');
    const open = raw.prepare("SELECT epoch_id FROM connection_epochs WHERE kind = 'google' AND closed_at IS NULL").all() as Array<{ epoch_id: string }>;
    expect(open.map((o) => o.epoch_id)).toEqual([e2]);
    expect(booted.grantId).toBe(g2);
  });

  it('a refresh in flight while the same instance re-consents touches neither the new token nor its epoch', async () => {
    const a = auth();
    await consent(a, { expired: true });
    const answer = deferred();
    mockFetch.mockImplementationOnce(() => answer.promise);
    const refreshing = a.getAccessToken();
    await settle();
    const t2 = await consent(a);
    const g2 = a.grantId!;
    answer.resolve(ok({ access_token: 'access-of-the-old-one', expires_in: 3600, scope: `${READ} ${DRIVE}` }));
    await expect(refreshing).resolves.toBe(t2);
    expect(a.grantId).toBe(g2);
    expect(storedGrant()).toBe(g2);
    expect(JSON.parse(v.store.get(KEY)!)).toMatchObject({ access_token: t2, scopes: [READ] });
    expect(openEpoch()?.epoch_id).toBe(ledger.epochOf(g2, 'google'));
    expect(ledger.epochGrants(ledger.epochOf(g2, 'google')!)).toEqual([g2]);
  });

  it('a refusal of the old token arriving after a re-consent records the old grant and drops nothing', async () => {
    const a = auth();
    await consent(a, { expired: true });
    const g1 = a.grantId!;
    const answer = deferred();
    mockFetch.mockImplementationOnce(() => answer.promise);
    const refreshing = a.getAccessToken();
    await settle();
    const t2 = await consent(a);
    const g2 = a.grantId!;
    answer.resolve(refused());
    await expect(refreshing).rejects.toThrow('Token refresh failed');
    expect(a.holdsGrant).toBe(true);
    expect(JSON.parse(v.store.get(KEY)!)).toMatchObject({ access_token: t2 });
    expect(openEpoch()?.epoch_id).toBe(ledger.epochOf(g2, 'google'));
    expect(records().map((r) => [r['cause'], r['named_grant'], r['closed_it']])).toEqual([
      ['superseded', g1, 1],
      ['provider_revoked', g1, 0],
    ]);
  });

  it('the refresh skips by object identity, also when two failed mints leave both tokens without a grant', async () => {
    dbAvailable = false;
    const a = auth();
    await consent(a, { expired: true });
    expect(a.grantId).toBeUndefined();
    const answer = deferred();
    mockFetch.mockImplementationOnce(() => answer.promise);
    const refreshing = a.getAccessToken();
    await settle();
    const t2 = await consent(a);
    expect(a.grantId).toBeUndefined();
    answer.resolve(ok({ access_token: 'access-of-the-old-one', expires_in: 3600, scope: READ }));
    await expect(refreshing).resolves.toBe(t2);
    expect(JSON.parse(v.store.get(KEY)!)).toMatchObject({ access_token: t2 });
    // Each failed mint is logged, naming the consent it was for.
    const warned = vi.mocked(console.warn).mock.calls.map((c) => String(c[0])).filter((l) => l.includes('Google grant mint failed (consent)'));
    expect(warned).toHaveLength(2);
  });

  it('a refusal whose record cannot be written is logged, and the refused token is still dropped', async () => {
    const a = auth();
    await consent(a, { expired: true });
    const e1 = openEpoch()!.epoch_id;
    dbAvailable = false; // the refusal hook throws
    mockFetch.mockImplementationOnce(async () => refused());
    await expect(a.getAccessToken()).rejects.toThrow('Token refresh failed');
    expect(a.holdsGrant).toBe(false);
    expect(v.store.has(KEY)).toBe(false);
    expect(vi.mocked(console.warn).mock.calls.map((c) => String(c[0])).some((l) => l.includes('Recording Google\'s refusal of the grant failed'))).toBe(true);
    expect(records()).toEqual([]);
    // The boot closes the epoch then.
    dbAvailable = true;
    expect(runGoogleEpochBoot(raw, v.vault, null, new Date())).toBe('closed');
    expect(records()).toMatchObject([{ cause: 'ended_unseen', epoch_id: e1 }]);
  });

  it('a stored token whose grant is not a string loads without a grant, and the boot gives it one', () => {
    v.store.set(KEY, JSON.stringify({ access_token: 'access-token-xxxxxxxx', refresh_token: 'refresh-token-xxxxxxx', expires_at: Date.now() + 3_600_000, scopes: [READ], grant_id: 5 }));
    const loaded = auth();
    expect(loaded.holdsGrant).toBe(true);
    expect(loaded.grantId).toBeUndefined();
    expect(runGoogleEpochBoot(raw, v.vault, loaded, new Date())).toBe('backfilled');
    expect(typeof loaded.grantId).toBe('string');
    expect(storedGrant()).toBe(loaded.grantId);
  });

  it('a grant in an open epoch of another kind lies in no Google epoch: it closes nothing, joins nothing', async () => {
    ledger.startEpoch('mail', 'google', 'other-kind-grant', new Date());
    expect(ledger.grantInOpenEpoch('other-kind-grant', 'google')).toBe(false);
    expect(ledger.grantInOpenEpoch('other-kind-grant', 'mail')).toBe(true);
    expect(ledger.epochOf('other-kind-grant', 'google')).toBeUndefined();
    expect(closeGoogleRemoval(raw, 'owner_delete', 'owner', 'other-kind-grant', new Date())).toMatchObject({ closedIt: false });
    expect(records()).toMatchObject([{ named_grant: 'other-kind-grant', epoch_id: null, closed_it: 0 }]);
    expect(ledger.openEpoch('mail', 'google')).toBeDefined();
    // Nor does a scope-change that names it join anything.
    const a = auth();
    await consent(a, { expired: true });
    const own = a.grantId!;
    (a as unknown as { tokenData: { grant_id: string } }).tokenData.grant_id = 'other-kind-grant';
    mockFetch.mockImplementationOnce(async () => ok({ access_token: 'access-refreshed-xx', expires_in: 3600, scope: `${READ} ${DRIVE}` }));
    await a.getAccessToken();
    expect(a.grantId).toBeUndefined();
    expect(ledger.epochGrants(ledger.epochOf(own, 'google')!)).toEqual([own]);
  });

  it('a refresh whose connection was dropped while it waited fails with a named error, not on the missing token', async () => {
    const a = auth();
    await consent(a, { expired: true });
    const answer = deferred();
    mockFetch.mockImplementationOnce(() => answer.promise);
    const refreshing = a.getAccessToken();
    await settle();
    a.disconnect();
    answer.resolve(ok({ access_token: 'access-of-the-old-one', expires_in: 3600, scope: READ }));
    await expect(refreshing).rejects.toBeInstanceOf(GoogleDisconnectedDuringRefreshError);
    expect(v.store.has(KEY)).toBe(false);
  });

  it('a claim during the revoke\'s await: the owner record closes the first epoch, the second stays open, and revoke() leaves the new token', async () => {
    const a = auth();
    await consent(a);
    const g1 = a.grantId!;
    const e1 = ledger.epochOf(g1, 'google')!;
    expect(removal(a)).toMatchObject({ closedIt: true });
    const answer = deferred();
    mockFetch.mockImplementationOnce(() => answer.promise);
    const revoking = a.revoke();
    await settle();
    await consent(a);
    const g2 = a.grantId!;
    const e2 = ledger.epochOf(g2, 'google')!;
    answer.resolve(ok({}));
    await expect(revoking).resolves.toEqual({ revokedAtGoogle: true });

    expect(records().map((r) => [r['cause'], r['principal'], r['named_grant'], r['epoch_id'], r['closed_it']])).toEqual([['owner_delete', 'owner', g1, e1, 1]]);
    expect(openEpoch()?.epoch_id).toBe(e2);
    expect(ledger.epochGrants(e2)).toEqual([g2]);
    // The revoke drops only the token it revoked: the consent that landed during its await stays.
    expect(a.holdsGrant).toBe(true);
    expect(a.grantId).toBe(g2);
    expect(storedGrant()).toBe(g2);
  });

  it('a re-consent without a drop opens a new epoch and closes the old one superseded, as a closing record of the Google connection', async () => {
    const a = auth();
    await consent(a);
    const g1 = a.grantId!;
    const e1 = ledger.epochOf(g1, 'google')!;
    await consent(a);
    const g2 = a.grantId!;
    const e2 = ledger.epochOf(g2, 'google')!;
    expect(e2).not.toBe(e1);
    expect(ledger.epochGrants(e1)).toEqual([g1]);
    expect(ledger.epochGrants(e2)).toEqual([g2]);
    expect(ledger.epoch(e1)).toMatchObject({ first_grant_id: g1, last_grant_id: g1 });
    expect(ledger.epoch(e1)!.closed_at).not.toBeNull();
    const [record] = records();
    expect(ledger.epoch(e1)!.closed_record_id).toBe(record!['id']);
    expect(record).toMatchObject({
      kind: 'closing', connection_id: 'google', connection_kind: 'google', cause: 'superseded', principal: 'system',
      named_grant: g1, epoch_id: e1, closed_it: 1, revoked_grant: null, history_state: 'not reached',
      covered_grants_json: '[]', ended_grants_json: '[]', label: null,
    });
    expect(Date.parse(record!['deadline'] as string) - Date.parse(record!['created_at'] as string)).toBe(ERASURE_DEADLINE_MS);
    expect(ledger.get(g2)).toMatchObject({ connection_id: 'google', kind: 'google', reason: 'consent' });
  });

  it('an api profile whose id is google keeps its latest grant, backfill and ended set through Google mints', async () => {
    const conn = new ConnectionStore(db);
    const store = new ApiStore();
    store.loadFromConnections(conn);
    store.setConnectionStore(conn);
    store.setGrantLedger(ledger);
    const profile: ApiProfile = { id: 'google', name: 'google', base_url: 'https://google.example', description: 'd', auth: { type: 'bearer', vault_keys: ['GOOGLE_API_KEY'] } };
    expect(store.save(profile).ok).toBe(true);
    const apiGrant = store.get('google')!.oauth_grant!.grant_id!;
    const endedBefore = [...endedGrants(raw, 'google')];

    const a = auth();
    await consent(a, { expired: true });
    mockFetch.mockImplementationOnce(async () => ok({ access_token: 'access-refreshed-xx', expires_in: 3600, scope: `${READ} ${DRIVE}` }));
    await a.getAccessToken();
    await consent(a);
    removal(a);
    expect((raw.prepare("SELECT COUNT(*) AS c FROM connection_grants WHERE connection_id = 'google' AND kind = 'google'").get() as { c: number }).c).toBe(3);

    expect(ledger.latest('google')?.grant_id).toBe(apiGrant);
    expect(ledger.forConnection('google').map((g) => g.grant_id)).toEqual([apiGrant]);
    expect(store.backfillGrants()).toBe(0);
    expect(store.get('google')!.oauth_grant!.grant_id).toBe(apiGrant);
    expect([...endedGrants(raw, 'google')]).toEqual(endedBefore);
    // A record of the Google connection never counts as ending an api grant of the same id.
    raw.prepare(`INSERT INTO connection_records (kind, connection_id, ended_grants_json, history_state, created_at, deadline, connection_kind)
      VALUES ('closing', 'google', ?, 'not reached', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z', 'google')`).run(JSON.stringify([apiGrant]));
    expect(endedGrants(raw, 'google').has(apiGrant)).toBe(false);
    expect(endedGrants(raw, 'google', 'google').has(apiGrant)).toBe(true);
  });

  it('no record of the Google connection is an erasure, for any cause, with both api switches on', async () => {
    restoreSwitches.push(setErasureOnDeleteForTests(true), setProviderErasureForTests(true));
    const a = auth();
    await consent(a);
    await consent(a); // superseded
    closeGoogleOnProviderRefusal(raw, a.grantId, new Date());
    await consent(a);
    closeGoogleRemoval(raw, 'owner_delete', 'owner', a.grantId, new Date());
    await consent(a);
    closeGoogleRemoval(raw, 'owner_delete', 'cp', a.grantId, new Date());
    await consent(a);
    closeGoogleRemoval(raw, 'client_switch', 'owner', a.grantId, new Date());
    await consent(a);
    closeGoogleEndedUnseen(raw, new Date());
    closeGoogleRemoval(raw, 'owner_delete', 'owner', undefined, new Date()); // names nothing
    const all = records();
    expect(new Set(all.map((r) => r['cause']))).toEqual(new Set(['superseded', 'provider_revoked', 'owner_delete', 'client_switch', 'ended_unseen']));
    for (const r of all) {
      expect(r, String(r['cause'])).toMatchObject({ kind: 'closing', connection_kind: 'google', covered_grants_json: '[]', history_state: 'not reached', revoked_grant: null });
    }
  });

  it('api records written by the unchanged writers read NULL in principal, epoch, named grant and closed_it', () => {
    writeConnectionRecord(raw, 'shop', 'closing', new Date());
    writeConnectionRecord(raw, 'shop', 'closing', new Date(), { revokedGrant: 'g-refused', stamped: false, trustedEndpoint: true });
    const rows = raw.prepare('SELECT cause, connection_kind, principal, epoch_id, named_grant, closed_it FROM connection_records ORDER BY id').all();
    expect(rows).toEqual([
      { cause: 'owner_delete', connection_kind: 'api', principal: null, epoch_id: null, named_grant: null, closed_it: null },
      { cause: 'provider_revoked', connection_kind: 'api', principal: null, epoch_id: null, named_grant: null, closed_it: null },
    ]);
  });

  describe('a removal\'s record', () => {
    it('is written by the control plane\'s alias as cp, and by the switch back as client_switch', async () => {
      const a = auth();
      await consent(a);
      expect(removal(a, 'owner_delete', 'cp')).toMatchObject({ closedIt: true });
      await consent(a);
      expect(removal(a, 'client_switch', 'owner')).toMatchObject({ closedIt: true });
      expect(records().map((r) => [r['cause'], r['principal']])).toEqual([['owner_delete', 'cp'], ['client_switch', 'owner']]);
    });

    it('is not written only when no token is held, none is stored and no epoch is open', async () => {
      const a = auth();
      expect(removal(a)).toBe('nothing to record');
      // No epoch open, the credential holds a token the vault no longer has: recorded.
      dbAvailable = false;
      await consent(a);
      dbAvailable = true;
      v.store.delete(KEY);
      expect(openEpoch()).toBeUndefined();
      expect(removal(a)).toMatchObject({ closedIt: false });
      // No epoch open, no token held, only the vault has one (it does not decrypt here): recorded.
      a.disconnect();
      v.store.set(KEY, 'stored-but-unreadable');
      v.state.wrongKey = true;
      const empty = auth();
      expect(empty.holdsGrant).toBe(false);
      expect(removal(empty)).toMatchObject({ closedIt: false });
      expect(records()).toHaveLength(2);
      v.state.wrongKey = false;
      v.store.delete(KEY);
      await consent(a);
      a.disconnect();
      // The token is gone but its epoch is still open: the removal is recorded, naming nothing.
      expect(removal(a)).toMatchObject({ closedIt: false });
      expect(records().at(-1)).toMatchObject({ named_grant: null, epoch_id: null, closed_it: 0 });
      expect(openEpoch()).toBeDefined();
    });

    it('is best effort: without engine.db, or when the write throws, it is logged and returns without throwing', async () => {
      const a = auth();
      await consent(a);
      const logged = (): string => vi.mocked(process.stderr.write).mock.calls.map((c) => String(c[0])).join('');
      dbAvailable = false;
      expect(removal(a)).toBe('not recorded');
      expect(logged()).toContain('The owner_delete of the Google connection is not recorded: engine.db is not available');
      dbAvailable = true;
      raw.exec('DROP TABLE connection_epochs');
      expect(removal(a, 'client_switch')).toBe('not recorded');
      expect(logged()).toMatch(/The client_switch of the Google connection is not recorded: .*connection_epochs/);
      expect(records()).toEqual([]);
    });
  });

  describe('the boot', () => {
    it('key not present: the open epoch closes ended_unseen by system, with no credential', async () => {
      const a = auth();
      await consent(a);
      const g1 = a.grantId!;
      v.store.delete(KEY);
      expect(runGoogleEpochBoot(raw, v.vault, null, new Date())).toBe('closed');
      expect(openEpoch()).toBeUndefined();
      expect(records()).toMatchObject([{ cause: 'ended_unseen', principal: 'system', named_grant: g1, epoch_id: ledger.epochOf(g1, 'google'), closed_it: 1, kind: 'closing' }]);
    });

    it('entry present and loaded: a grant in the open epoch keeps it; a token without a grant closes it and gets a backfill', async () => {
      const a = auth();
      await consent(a);
      expect(runGoogleEpochBoot(raw, v.vault, auth(), new Date())).toBe('kept');
      expect(records()).toEqual([]);

      // A consent whose mint failed: the token carries no grant, and the old epoch is still open.
      const e1 = openEpoch()!.epoch_id;
      dbAvailable = false;
      await consent(a);
      dbAvailable = true;
      expect(storedGrant()).toBeUndefined();
      const booted = auth();
      expect(runGoogleEpochBoot(raw, v.vault, booted, new Date())).toBe('backfilled');
      expect(records()).toMatchObject([{ cause: 'ended_unseen', epoch_id: e1, closed_it: 1 }]);
      expect(openEpoch()!.epoch_id).toBe(ledger.epochOf(booted.grantId!, 'google'));
      expect(storedGrant()).toBe(booted.grantId);
    });

    it('entry present and no credential built: nothing is opened or closed', async () => {
      const a = auth();
      await consent(a);
      const before = openEpoch();
      expect(runGoogleEpochBoot(raw, v.vault, null, new Date())).toBe('not loaded');
      expect(openEpoch()).toEqual(before);
      expect(records()).toEqual([]);
    });

    it('a boot without a vault closes nothing', async () => {
      const a = auth();
      await consent(a);
      const before = openEpoch();
      expect(runGoogleEpochBoot(raw, null, null, new Date())).toBe('no vault');
      expect(runGoogleEpochBoot(raw, null, auth(), new Date())).toBe('no vault');
      expect(openEpoch()).toEqual(before);
      expect(records()).toEqual([]);
    });

    it('a boot with a wrong vault key (entry present, not decryptable) closes nothing', async () => {
      const a = auth();
      await consent(a);
      const before = openEpoch();
      v.state.wrongKey = true;
      const booted = auth();
      expect(booted.holdsGrant).toBe(false);
      expect(runGoogleEpochBoot(raw, v.vault, booted, new Date())).toBe('not loaded');
      expect(openEpoch()).toEqual(before);
      expect(records()).toEqual([]);
    });

    it('a brokered tenant whose revoke record could not be written: the reboot without a token closes the epoch ended_unseen', async () => {
      const a = auth();
      await consent(a);
      const e1 = openEpoch()!.epoch_id;
      dbAvailable = false;
      expect(removal(a)).toBe('not recorded');
      mockFetch.mockImplementationOnce(async () => ok({}));
      await a.revoke();
      dbAvailable = true;
      // No token stored: a brokered boot builds no credential.
      expect(runGoogleEpochBoot(raw, v.vault, null, new Date())).toBe('closed');
      expect(records()).toMatchObject([{ cause: 'ended_unseen', principal: 'system', epoch_id: e1, closed_it: 1 }]);
    });

    it('a backfill whose vault write throws mints nothing, opens nothing, and leaves the credential\'s token as it was', async () => {
      dbAvailable = false;
      const a = auth();
      await consent(a);
      dbAvailable = true;
      const booted = auth();
      const tokenBefore = tokenObject(booted);
      const grantsBefore = (raw.prepare('SELECT COUNT(*) AS c FROM connection_grants').get() as { c: number }).c;
      v.state.failSet = true;
      expect(() => runGoogleEpochBoot(raw, v.vault, booted, new Date())).toThrow('disk full');
      expect(tokenObject(booted)).toBe(tokenBefore);
      expect(booted.grantId).toBeUndefined();
      expect((raw.prepare('SELECT COUNT(*) AS c FROM connection_grants').get() as { c: number }).c).toBe(grantsBefore);
      expect(raw.prepare('SELECT COUNT(*) AS c FROM connection_epochs').get()).toEqual({ c: 0 });
      // A second failing boot writes no record either.
      expect(() => runGoogleEpochBoot(raw, v.vault, booted, new Date())).toThrow('disk full');
      expect(records()).toEqual([]);
    });
  });

  describe('the migration', () => {
    // Back to before v85: the later migrations go too, so the next open runs v85 and every one after it.
    // v85's own tables go as well (they are empty here), so that finding them again shows v85 ran.
    const rewindTo84 = (): void => {
      expect(raw.prepare('SELECT (SELECT COUNT(*) FROM connection_epochs) + (SELECT COUNT(*) FROM connection_epoch_grants) AS n').get()).toEqual({ n: 0 });
      raw.exec(`ALTER TABLE keyword_cards DROP COLUMN candidates_json; ALTER TABLE keyword_cards DROP COLUMN rounds_json; ALTER TABLE keyword_cards DROP COLUMN fanout_json; DROP INDEX IF EXISTS idx_bulk_runs_planning_thread; ALTER TABLE bulk_runs DROP COLUMN planning_thread_id; DROP INDEX IF EXISTS idx_bulk_runs_created_by; DROP TABLE IF EXISTS planner_origin; ALTER TABLE bulk_runs DROP COLUMN target_collection_id; ALTER TABLE triggers DROP COLUMN last_agent_run_id; ALTER TABLE inbound_events DROP COLUMN limit_kind; ALTER TABLE bulk_targets DROP COLUMN target_image_shared; ALTER TABLE bulk_targets DROP COLUMN target_parent; ALTER TABLE bulk_targets DROP COLUMN target_image_of; ALTER TABLE bulk_targets DROP COLUMN target_image_n; ALTER TABLE bulk_runs DROP COLUMN judge_model; ALTER TABLE bulk_targets DROP COLUMN unwritten_fields; ALTER TABLE bulk_targets DROP COLUMN target_handle; ALTER TABLE triggers DROP COLUMN confirmed_hosts; ALTER TABLE triggers DROP COLUMN created_from_chat; ALTER TABLE workflows DROP COLUMN created_from_chat; ALTER TABLE workflows DROP COLUMN created_untrusted; ALTER TABLE bulk_targets DROP COLUMN unsourced_ack; ALTER TABLE bulk_targets DROP COLUMN source_numbers; ALTER TABLE bulk_runs DROP COLUMN metafield_types; ALTER TABLE bulk_runs DROP COLUMN purged_at; ALTER TABLE bulk_runs DROP COLUMN list_form; ALTER TABLE bulk_runs DROP COLUMN started_at;
        ALTER TABLE bulk_targets DROP COLUMN markup_key_hmac; ALTER TABLE bulk_targets DROP COLUMN markup_values;
        ALTER TABLE bulk_host_probes DROP COLUMN target_measured;
        ALTER TABLE audit_log DROP COLUMN target_named;
        ALTER TABLE triggers DROP COLUMN text_by_mandate_id; ALTER TABLE bulk_targets DROP COLUMN seen_at;
        ALTER TABLE bulk_runs DROP COLUMN first_approved_max; ALTER TABLE bulk_runs DROP COLUMN seen_confirmed_at;
        DROP TABLE content_chats; ALTER TABLE triggers DROP COLUMN text_by;
        DROP TABLE connection_epoch_grants; DROP TABLE connection_epochs;
        DELETE FROM schema_version WHERE version >= 85;`);
      expect(raw.prepare('SELECT MAX(version) AS v FROM schema_version').get()).toEqual({ v: 84 });
    };
    // After the reopen: v85 to v97 are recorded again, and v85's tables are back.
    const expectRanAgain = (): void => {
      expect(raw.prepare('SELECT version FROM schema_version WHERE version >= 85 ORDER BY version').all()).toEqual([{ version: 85 }, { version: 86 }, { version: 87 }, { version: 88 }, { version: 89 }, { version: 90 }, { version: 91 }, { version: 92 }, { version: 93 }, { version: 94 }, { version: 95 }, { version: 96 }, { version: 97 }, { version: 98 }, { version: 99 }, { version: 100 }, { version: 101 }, { version: 102 }, { version: 103 }, { version: 104 }, { version: 105 }, { version: 106 }, { version: 107 }, { version: 108 }, { version: 109 }, { version: 110 }, { version: 111 }, { version: 112 }, { version: 113 }, { version: 114 }, { version: 115 }, { version: 116 }, { version: 117 }]);
      expect(raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('connection_epochs', 'connection_epoch_grants') ORDER BY name`).all())
        .toEqual([{ name: 'connection_epoch_grants' }, { name: 'connection_epochs' }]);
    };

    it('keeps the api provider index and its conflict target, and checks kind, principal and cause', () => {
      const index = raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'idx_connection_records_provider_erasure'").get() as { sql: string };
      expect(index.sql.replace(/\s+/g, ' ')).toBe("CREATE UNIQUE INDEX idx_connection_records_provider_erasure ON connection_records(connection_id, revoked_grant) WHERE kind = 'erasure' AND cause = 'provider_revoked' AND history_state <> 'cancelled'");
      const insert = (cols: string, vals: string): void => {
        raw.prepare(`INSERT INTO connection_records (kind, connection_id, history_state, created_at, deadline${cols}) VALUES ('closing', 'x', 'not reached', 't', 't'${vals})`).run();
      };
      for (const cause of ['client_switch', 'account_replaced', 'superseded', 'ended_unseen']) expect(() => insert(', cause', `, '${cause}'`)).not.toThrow();
      expect(() => insert(', cause', ", 'other'")).toThrow(/CHECK/);
      expect(() => insert(', connection_kind', ", 'mail'")).not.toThrow();
      expect(() => insert(', connection_kind', ", 'other'")).toThrow(/CHECK/);
      expect(() => insert(', principal', ", 'someone'")).toThrow(/CHECK/);
      expect(() => insert(', closed_it', ', 2')).toThrow(/CHECK/);
    });

    it('carries a record of the old layout over column by column, with the new columns empty', () => {
      // The table as it stood before this version (v52's layout), with one row that fills every column.
      raw.exec(`DROP TABLE connection_records;
        CREATE TABLE connection_records (
          id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('erasure', 'closing')), connection_id TEXT NOT NULL, label TEXT,
          covered_grants_json TEXT NOT NULL DEFAULT '[]', ended_grants_json TEXT NOT NULL DEFAULT '[]', runs_active_json TEXT,
          history_state TEXT NOT NULL CHECK (history_state IN ('pending', 'done', 'not reached', 'failed', 'late', 'cancelled')),
          created_at TEXT NOT NULL, deadline TEXT NOT NULL, done_at TEXT, wal_scrub_pending INTEGER NOT NULL DEFAULT 0,
          cause TEXT NOT NULL DEFAULT 'owner_delete' CHECK (cause IN ('owner_delete', 'provider_revoked')),
          hold_until TEXT, cancelled_at TEXT, revoked_grant TEXT, kept_after_hold INTEGER);
        CREATE INDEX idx_connection_records_connection ON connection_records(connection_id);`);
      const old = {
        id: 41, kind: 'erasure', connection_id: 'shop', label: 'Shop', covered_grants_json: '["g1","g2"]', ended_grants_json: '["g0"]',
        runs_active_json: '["run-1"]', history_state: 'cancelled', created_at: '2026-01-01T00:00:00.000Z', deadline: '2026-01-31T00:00:00.000Z',
        done_at: '2026-01-02T00:00:00.000Z', wal_scrub_pending: 1, cause: 'provider_revoked', hold_until: '2026-01-15T00:00:00.000Z',
        cancelled_at: '2026-01-03T00:00:00.000Z', revoked_grant: 'g2', kept_after_hold: 3,
      };
      const cols = Object.keys(old);
      raw.prepare(`INSERT INTO connection_records (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...Object.values(old));
      rewindTo84();
      db.close();
      db = new EngineDb(join(dir, 'engine.db'));
      raw = db.getDb();
      expectRanAgain();
      expect(raw.prepare('SELECT * FROM connection_records').all()).toEqual([
        { ...old, connection_kind: 'api', principal: null, epoch_id: null, named_grant: null, closed_it: null },
      ]);
    });

    it('carries every record over and allows one open epoch per connection', () => {
      raw.prepare(`INSERT INTO connection_records (id, kind, connection_id, history_state, created_at, deadline, cause, hold_until, revoked_grant)
        VALUES (7, 'erasure', 'shop', 'pending', 'c', 'd', 'provider_revoked', 'h', 'g')`).run();
      rewindTo84();
      db.close();
      db = new EngineDb(join(dir, 'engine.db'));
      raw = db.getDb();
      expectRanAgain();
      expect(raw.prepare('SELECT id, kind, cause, hold_until, revoked_grant, connection_kind, principal FROM connection_records').all())
        .toEqual([{ id: 7, kind: 'erasure', cause: 'provider_revoked', hold_until: 'h', revoked_grant: 'g', connection_kind: 'api', principal: null }]);
      ledger = new GrantLedger(raw);
      ledger.startEpoch('google', 'google', 'g1', new Date());
      expect(() => ledger.startEpoch('google', 'google', 'g2', new Date())).toThrow(/UNIQUE/);
    });
  });
});
