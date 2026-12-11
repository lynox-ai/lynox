import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { GoogleAuth, type GoogleTokenChange } from './google-auth.js';
import type { SecretVault } from '../../core/secret-vault.js';
import { installPinnedFetchBridge, dnsLookupStub } from '../../../tests/helpers/pinned-fetch-bridge.js';

/**
 * One credential per process, reconfigured in place. What a refresh, a refusal and a revoke may
 * still do when the configuration or the held token changed while they waited for an answer.
 */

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
const CP = 'https://cp.example.test';
const PAIR_A = { clientId: 'client-a', clientSecret: 'secret-a' };
const PAIR_B = { clientId: 'client-b', clientSecret: 'secret-b' };

interface Stored {
  access_token: string; refresh_token: string; expires_at: number; scopes: string[];
  refresh_handle?: string; client_id?: string; grant_id?: string;
}

function makeVault() {
  const store = new Map<string, string>();
  const state = { failSet: false };
  const vault = {
    get: (k: string) => store.get(k) ?? null,
    set: (k: string, v: string) => { if (state.failSet) throw new Error('disk full'); store.set(k, v); },
    delete: (k: string) => store.delete(k),
    has: (k: string) => store.has(k),
  };
  const read = (): Stored | null => { const raw = store.get(KEY); return raw ? JSON.parse(raw) as Stored : null; };
  const write = (t: Stored): void => { store.set(KEY, JSON.stringify(t)); };
  return { vault: vault as unknown as SecretVault, store, state, read, write };
}

const token = (n: string, extra: Partial<Stored> = {}): Stored => ({
  access_token: `access-${n}-xxxxxxxx`, refresh_token: `refresh-${n}-xxxxxxxx`,
  expires_at: Date.now() - 1000, scopes: [READ], ...extra,
});

/** A deferred answer, so a test can act while a call waits for it. */
function deferred(): { promise: Promise<Response>; resolve: (r: Response) => void } {
  let resolve: (r: Response) => void = () => {};
  const promise = new Promise<Response>((r) => { resolve = r; });
  return { promise, resolve };
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const granted = (access: string, extra: Record<string, unknown> = {}): Response =>
  json(200, { access_token: access, expires_in: 3600, scope: READ, ...extra });
const cpGranted = (access: string, extra: Record<string, unknown> = {}): Response =>
  json(200, { access_token: access, expires_at: Date.now() + 3_600_000, ...extra });
const invalidGrant = (): Response => json(400, { error: 'invalid_grant' });
const invalidClient = (): Response => json(401, { error: 'invalid_client' });
const settle = (): Promise<void> => new Promise((r) => setImmediate(r));

/** Every request, with its body read: the URL and what was presented. */
interface Seen { url: string; body: string }
let seen: Seen[];
let answers: Array<(url: string) => Promise<Response> | Response>;
let inFlight: number;
let maxInFlight: number;

beforeEach(() => {
  seen = [];
  answers = [];
  inFlight = 0;
  maxInFlight = 0;
  mockFetch.mockReset();
  mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    seen.push({ url, body: typeof init?.body === 'string' ? init.body : '' });
    const next = answers.shift();
    if (!next) throw new Error(`unexpected request to ${url}`);
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try { return await next(url); } finally { inFlight--; }
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const answer = (r: Response | (() => Promise<Response>)): void => {
  answers.push(typeof r === 'function' ? () => r() : () => r);
};
const presented = (i: number): URLSearchParams => new URLSearchParams(seen[i]!.body);

function build(v: ReturnType<typeof makeVault>, pair: { clientId: string; clientSecret: string } | null) {
  const changes: GoogleTokenChange['reason'][] = [];
  const revoked: Array<string | undefined> = [];
  const auth = new GoogleAuth({
    ...(pair ?? {}), vault: v.vault,
    onTokenChange: (e) => { changes.push(e.reason); },
    onProviderRevoked: (g) => { revoked.push(g); },
  });
  return { auth, changes, revoked };
}

function brokered(): void {
  vi.stubEnv('LYNOX_MANAGED_CONTROL_PLANE_URL', CP);
  vi.stubEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst-one');
  vi.stubEnv('LYNOX_HTTP_SECRET', 'instance-secret-value');
}

describe('a refresh across a reconfigure (P3)', () => {
  it('(i) a control-plane refresh that rotates the handle is stored, and the next refresh presents the new handle', async () => {
    brokered();
    const v = makeVault();
    v.write(token('t1', { refresh_token: '', refresh_handle: 'handle-1' }));
    const { auth } = build(v, null);
    const open = deferred();
    answer(() => open.promise);
    const call = auth.getAccessToken();
    await settle();
    auth.reconfigure({});
    open.resolve(cpGranted('access-cp-2', { refresh_handle: 'handle-2' }));
    await expect(call).resolves.toBe('access-cp-2');
    expect(v.read()?.refresh_handle).toBe('handle-2');

    v.write({ ...v.read()!, expires_at: Date.now() - 1000 });
    auth.reconfigure({});
    answer(cpGranted('access-cp-3'));
    await expect(auth.getAccessToken()).resolves.toBe('access-cp-3');
    expect(JSON.parse(seen[1]!.body)).toMatchObject({ refresh_handle: 'handle-2' });
  });

  it('a refresh is merged onto what the instance holds at the commit, not onto what it presented', async () => {
    // The same token (same handle) gains a scope while the refresh waits: a re-read takes it into the
    // instance, and the answer must keep it instead of writing back the fields it presented.
    brokered();
    const v = makeVault();
    const WIDER = 'https://www.googleapis.com/auth/drive.file';
    v.write(token('t1', { refresh_token: '', refresh_handle: 'handle-1' }));
    const { auth } = build(v, null);
    const open = deferred();
    answer(() => open.promise);
    const call = auth.getAccessToken();
    await settle();
    v.write({ ...v.read()!, scopes: [READ, WIDER] });
    auth.reconfigure({});
    expect(auth.hasScope(WIDER), 'fixture: the instance holds the wider grant').toBe(true);
    open.resolve(cpGranted('access-cp-2'));
    await expect(call).resolves.toBe('access-cp-2');
    expect(v.read()?.scopes).toEqual([READ, WIDER]);
    expect(auth.hasScope(WIDER)).toBe(true);
  });

  it('(ii) a direct refresh that rotates the refresh token is stored, and with the same pair the next refresh succeeds', async () => {
    const v = makeVault();
    v.write(token('t1'));
    const { auth, changes } = build(v, PAIR_A);
    const open = deferred();
    answer(() => open.promise);
    const call = auth.getAccessToken();
    await settle();
    auth.reconfigure(PAIR_A);
    open.resolve(granted('access-2', { refresh_token: 'refresh-rotated-xxxxxxxx', expires_in: 1 }));
    await expect(call).resolves.toBe('access-2');
    expect(v.read()?.refresh_token).toBe('refresh-rotated-xxxxxxxx');

    answer(granted('access-3'));
    await expect(auth.getAccessToken()).resolves.toBe('access-3');
    expect(presented(1).get('refresh_token')).toBe('refresh-rotated-xxxxxxxx');
    expect(changes).toEqual(['refresh', 'refresh']);
  });

  it.each([
    ['(iii) invalid_grant', invalidGrant],
    ['(iv) invalid_client', invalidClient],
  ])('%s under the replaced configuration drops, records and announces nothing, and sets no cool-down', async (_name, refusal) => {
    const v = makeVault();
    v.write(token('t1'));
    const { auth, changes, revoked } = build(v, PAIR_A);
    const open = deferred();
    answer(() => open.promise);
    const call = auth.getAccessToken();
    await settle();
    auth.reconfigure(PAIR_B);
    open.resolve(refusal());
    await expect(call).rejects.toThrow('Token refresh failed');
    expect(v.read()?.refresh_token).toBe('refresh-t1-xxxxxxxx');
    expect(auth.holdsGrant).toBe(true);
    expect(changes).toEqual([]);
    expect(revoked).toEqual([]);
    expect(auth.foreignGrant).toBe(false);
    // No cool-down: the next call refreshes, under the configuration in force.
    answer(granted('access-b'));
    await expect(auth.getAccessToken()).resolves.toBe('access-b');
    expect(presented(1).get('client_id')).toBe('client-b');
  });

  it('a caller after the reconfigure joins the open refresh: never two at once, and it gets a valid token', async () => {
    const v = makeVault();
    v.write(token('t1'));
    const { auth } = build(v, PAIR_A);
    const open = deferred();
    answer(() => open.promise);
    const first = auth.getAccessToken();
    await settle();
    auth.reconfigure(PAIR_A);
    auth.reconfigure(PAIR_A);
    const second = auth.getAccessToken();
    await settle();
    open.resolve(granted('access-2'));
    await expect(first).resolves.toBe('access-2');
    await expect(second).resolves.toBe('access-2');
    expect(seen).toHaveLength(1);
    expect(maxInFlight).toBe(1);
  });

  it('(v) a refresh under pair A across a reload to pair B is stored with A\'s client id, and B\'s next refresh is a foreign grant, not a revocation', async () => {
    const v = makeVault();
    v.write(token('t1'));
    const { auth, changes, revoked } = build(v, PAIR_A);
    const open = deferred();
    answer(() => open.promise);
    const call = auth.getAccessToken();
    await settle();
    auth.reconfigure(PAIR_B);
    open.resolve(granted('access-2', { refresh_token: 'refresh-rotated-xxxxxxxx', expires_in: 1 }));
    await expect(call).resolves.toBe('access-2');
    expect(v.read()).toMatchObject({ refresh_token: 'refresh-rotated-xxxxxxxx', client_id: 'client-a' });
    expect(auth.foreignGrant).toBe(true);

    answer(invalidGrant());
    await expect(auth.getAccessToken()).rejects.toThrow('different Google client');
    expect(v.read()?.refresh_token).toBe('refresh-rotated-xxxxxxxx');
    expect(revoked).toEqual([]);
    expect(changes).toEqual(['refresh']);
  });

  it('(vi) a grant written while a refresh is open is not written over, and every caller gets the grant\'s token', async () => {
    const v = makeVault();
    v.write(token('t1'));
    const { auth } = build(v, PAIR_A);
    const open = deferred();
    answer(() => open.promise);
    const first = auth.getAccessToken();
    await settle();
    const joined = auth.getAccessToken();
    await settle();
    await auth.setTokens({ access_token: 'access-grant-xxxxxxxx', refresh_token: 'refresh-grant-xxxxxxxx', expires_at: Date.now() + 3_600_000, scopes: [READ] });
    open.resolve(granted('access-stale', { refresh_token: 'refresh-stale-rotated' }));
    await expect(first).resolves.toBe('access-grant-xxxxxxxx');
    await expect(joined).resolves.toBe('access-grant-xxxxxxxx');
    expect(v.read()).toMatchObject({ access_token: 'access-grant-xxxxxxxx', refresh_token: 'refresh-grant-xxxxxxxx' });
  });

  it('(vii) the vault changed by another writer while the instance still holds the token: one request, nothing stored, a transient error', async () => {
    const v = makeVault();
    v.write(token('t1'));
    const { auth } = build(v, PAIR_A);
    const open = deferred();
    answer(() => open.promise);
    const call = auth.getAccessToken();
    await settle();
    v.write(token('other', { expires_at: Date.now() + 3_600_000 }));
    open.resolve(granted('access-2'));
    await expect(call).rejects.toThrow('Retry in a moment');
    expect(seen).toHaveLength(1);
    expect(v.read()?.refresh_token).toBe('refresh-other-xxxxxxxx');
  });

  it('(viii) a grant whose vault write threw while a refresh is open: nothing stored, no mixed token, the caller gets the held grant', async () => {
    const v = makeVault();
    v.write(token('t1'));
    const { auth } = build(v, PAIR_A);
    const open = deferred();
    answer(() => open.promise);
    const call = auth.getAccessToken();
    await settle();
    v.state.failSet = true;
    await expect(auth.setTokens({ access_token: 'access-t2-xxxxxxxx', refresh_token: 'refresh-t2-xxxxxxxx', expires_at: Date.now() + 3_600_000, scopes: [READ] }))
      .rejects.toThrow('disk full');
    v.state.failSet = false;
    open.resolve(granted('access-for-t1'));
    await expect(call).resolves.toBe('access-t2-xxxxxxxx');
    expect(v.read()?.refresh_token).toBe('refresh-t1-xxxxxxxx');
    expect(v.read()?.access_token).toBe('access-t1-xxxxxxxx');
  });

  it('(ix) a reconfigure without a pair while a refresh is open (instance empty, vault holds the token): nothing stored, nothing announced', async () => {
    brokered();
    const v = makeVault();
    v.write(token('t1'));
    const { auth, changes } = build(v, PAIR_A);
    const open = deferred();
    answer(() => open.promise);
    const call = auth.getAccessToken();
    await settle();
    auth.reconfigure({});
    expect(auth.holdsGrant).toBe(false);
    open.resolve(granted('access-2', { refresh_token: 'refresh-rotated-xxxxxxxx' }));
    await expect(call).rejects.toThrow('Not authenticated');
    expect(v.read()?.refresh_token).toBe('refresh-t1-xxxxxxxx');
    expect(changes).toEqual([]);
  });

  it('(ix) an emptied vault is not degraded mode: the refresh is not stored', async () => {
    const v = makeVault();
    v.write(token('t1'));
    const { auth } = build(v, PAIR_A);
    const open = deferred();
    answer(() => open.promise);
    const call = auth.getAccessToken();
    await settle();
    v.store.delete(KEY);
    open.resolve(granted('access-2'));
    await expect(call).rejects.toThrow('Retry in a moment');
    expect(v.store.has(KEY)).toBe(false);
  });
});

describe('a token minted by another client (P5)', () => {
  it('is refused as a foreign grant: kept, not recorded, the foreign remedy, flagged from load on', async () => {
    const v = makeVault();
    v.write(token('t1', { client_id: 'client-a' }));
    const { auth, changes, revoked } = build(v, PAIR_B);
    expect(auth.foreignGrant, 'derived at load').toBe(true);
    answer(invalidGrant());
    await expect(auth.getAccessToken()).rejects.toThrow('different Google client');
    expect(v.read()?.refresh_token).toBe('refresh-t1-xxxxxxxx');
    expect(revoked).toEqual([]);
    expect(changes).toEqual([]);
    expect(auth.foreignGrant).toBe(true);
  });

  it('stays flagged past the cool-down and across a restart; cleared by a reconfigure, a grant and a successful refresh', async () => {
    const v = makeVault();
    v.write(token('t1', { client_id: 'client-a' }));
    const { auth } = build(v, PAIR_B);
    answer(invalidGrant());
    await expect(auth.getAccessToken()).rejects.toThrow('different Google client');
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 301_000);
    expect(auth.foreignGrant, 'not the cool-down').toBe(true);
    vi.mocked(Date.now).mockRestore();
    expect(build(v, PAIR_B).auth.foreignGrant, 'after a restart').toBe(true);

    auth.reconfigure(PAIR_A);
    expect(auth.foreignGrant, 'a reconfigure to the minting pair').toBe(false);
    auth.reconfigure(PAIR_B);
    expect(auth.foreignGrant).toBe(true);
    await auth.setTokens({ access_token: 'access-new-xxxxxxxx', refresh_token: 'refresh-new-xxxxxxxx', expires_at: Date.now() + 3_600_000, scopes: [READ] });
    expect(auth.foreignGrant, 'a grant').toBe(false);

    v.write(token('t3', { client_id: 'client-a' }));
    auth.reconfigure(PAIR_B);
    expect(auth.foreignGrant).toBe(true);
    answer(granted('access-accepted'));
    await expect(auth.getAccessToken()).resolves.toBe('access-accepted');
    expect(auth.foreignGrant, 'a refresh Google accepted under the pair in force').toBe(false);
    expect(v.read()?.client_id).toBe('client-b');
  });

  it('a disconnect clears the flag with the token', async () => {
    const v = makeVault();
    v.write(token('t1', { client_id: 'client-a' }));
    const { auth } = build(v, PAIR_B);
    expect(auth.foreignGrant).toBe(true);
    auth.disconnect();
    expect(auth.foreignGrant).toBe(false);
  });

  it('a stored client id that is empty is not known, so not foreign', () => {
    const v = makeVault();
    v.write(token('t1', { client_id: '' }));
    expect(build(v, PAIR_B).auth.foreignGrant).toBe(false);
  });

  it('a self-host reconfigure without a pair does not take the token either: not connected, still revocable', () => {
    const v = makeVault();
    v.write(token('t1', { expires_at: Date.now() + 3_600_000 }));
    const { auth, changes } = build(v, PAIR_A);
    auth.reconfigure({});
    expect(auth.isAuthenticated()).toBe(false);
    expect(auth.holdsGrant).toBe(false);
    expect(auth.isConfigured, 'the stored token keeps it revocable').toBe(true);
    expect(v.read()?.refresh_token).toBe('refresh-t1-xxxxxxxx');
    expect(changes).toEqual([]);
  });

  it('a control-plane token is never flagged', () => {
    brokered();
    const v = makeVault();
    v.write(token('t1', { client_id: 'client-a', refresh_handle: 'handle-1' }));
    expect(build(v, PAIR_B).auth.foreignGrant).toBe(false);
  });

  it('a reconfigure without a pair does not take a token without a handle: unauthenticated, vault unchanged, nothing announced', () => {
    brokered();
    const v = makeVault();
    v.write(token('t1', { expires_at: Date.now() + 3_600_000 }));
    const { auth, changes } = build(v, PAIR_A);
    auth.reconfigure({});
    expect(auth.isAuthenticated()).toBe(false);
    expect(v.read()?.refresh_token).toBe('refresh-t1-xxxxxxxx');
    expect(changes).toEqual([]);
  });
});

describe('a revoke and the consent it was asked for (P9)', () => {
  const live = (n: string, extra: Partial<Stored> = {}): Stored => token(n, { expires_at: Date.now() + 3_600_000, ...extra });
  const grant = (a: GoogleAuth, n: string): Promise<void> =>
    a.setTokens({ access_token: `access-${n}-xxxxxxxx`, refresh_token: `refresh-${n}-xxxxxxxx`, expires_at: Date.now() + 3_600_000, scopes: [READ] });

  it('a grant that lands while revoke() awaits Google stays, and only the old token is sent', async () => {
    const v = makeVault();
    v.write(live('t1'));
    const { auth, changes } = build(v, PAIR_A);
    const seq = auth.consentSeq;
    const open = deferred();
    answer(() => open.promise);
    const revoking = auth.revoke(seq);
    await settle();
    await grant(auth, 't2');
    open.resolve(json(200, {}));
    await expect(revoking).resolves.toEqual({ revokedAtGoogle: true });
    expect(presented(0).get('token')).toBe('refresh-t1-xxxxxxxx');
    expect(v.read()?.refresh_token).toBe('refresh-t2-xxxxxxxx');
    expect(auth.holdsGrant).toBe(true);
    expect(changes).toEqual(['grant']);
  });

  it('a grant that lands while revoke() awaits the control plane stays', async () => {
    brokered();
    const v = makeVault();
    v.write(live('t1', { refresh_token: '', refresh_handle: 'handle-1' }));
    const { auth, changes } = build(v, null);
    const seq = auth.consentSeq;
    const open = deferred();
    answer(() => open.promise);
    const revoking = auth.revoke(seq);
    await settle();
    await grant(auth, 't2');
    open.resolve(json(200, { revoked: true }));
    await expect(revoking).resolves.toEqual({ revokedAtGoogle: true });
    expect(JSON.parse(seen[0]!.body)).toMatchObject({ refresh_handle: 'handle-1' });
    expect(v.read()?.refresh_token).toBe('refresh-t2-xxxxxxxx');
    expect(changes).toEqual(['grant']);
  });

  it('a grant that lands before revoke() is called (during the Drive deletion) is not revoked, and nothing is sent', async () => {
    const v = makeVault();
    v.write(live('t1'));
    const { auth } = build(v, PAIR_A);
    const seq = auth.consentSeq;
    await grant(auth, 't2');
    await expect(auth.revoke(seq)).resolves.toEqual({ revokedAtGoogle: false });
    expect(seen).toEqual([]);
    expect(v.read()?.refresh_token).toBe('refresh-t2-xxxxxxxx');
  });

  it.each([
    ['the same scopes', READ],
    ['a changed scope set', `${READ} ${DRIVE}`],
  ])('the old consent rotated during the deletion, with %s: what is held is revoked and dropped', async (_name, scope) => {
    const v = makeVault();
    v.write(token('t1'));
    const { auth, changes } = build(v, PAIR_A);
    const seq = auth.consentSeq;
    answer(granted('access-rotated', { refresh_token: 'refresh-rotated-xxxxxxxx', scope }));
    await auth.getAccessToken();
    answer(json(200, {}));
    await expect(auth.revoke(seq)).resolves.toEqual({ revokedAtGoogle: true });
    expect(presented(1).get('token')).toBe('refresh-rotated-xxxxxxxx');
    expect(v.store.has(KEY)).toBe(false);
    expect(auth.holdsGrant).toBe(false);
    expect(changes.at(-1)).toBe('disconnect');
  });

  it('a reload with an unchanged vault, and a reload to an empty instance and back, still revoke', async () => {
    brokered();
    const v = makeVault();
    v.write(live('t1'));
    const { auth } = build(v, PAIR_A);
    const seq = auth.consentSeq;
    auth.reconfigure(PAIR_A);
    auth.reconfigure({});
    expect(auth.holdsGrant).toBe(false);
    auth.reconfigure(PAIR_A);
    answer(json(200, {}));
    await expect(auth.revoke(seq)).resolves.toEqual({ revokedAtGoogle: true });
    expect(v.store.has(KEY)).toBe(false);
  });

  it('after a restart into the empty state, the vault\'s token is still this consent\'s and is revoked', async () => {
    brokered();
    const v = makeVault();
    v.write(live('t1'));
    const { auth } = build(v, null);
    expect(auth.holdsGrant).toBe(false);
    answer(json(200, {}));
    await expect(auth.revoke(auth.consentSeq)).resolves.toEqual({ revokedAtGoogle: true });
    expect(presented(0).get('token')).toBe('refresh-t1-xxxxxxxx');
    expect(v.store.has(KEY)).toBe(false);
  });

  it('a grant whose vault write threw during the deletion: nothing is revoked', async () => {
    const v = makeVault();
    v.write(live('t1'));
    const { auth } = build(v, PAIR_A);
    const seq = auth.consentSeq;
    v.state.failSet = true;
    await expect(grant(auth, 't2')).rejects.toThrow('disk full');
    v.state.failSet = false;
    await expect(auth.revoke(seq)).resolves.toEqual({ revokedAtGoogle: false });
    expect(seen).toEqual([]);
    expect(v.read()?.refresh_token).toBe('refresh-t1-xxxxxxxx');
  });

  it('another writer\'s token in the vault at revoke time stays; the held token is revoked', async () => {
    const v = makeVault();
    v.write(live('t1'));
    const { auth } = build(v, PAIR_A);
    const seq = auth.consentSeq;
    v.write(live('other'));
    answer(json(200, {}));
    await expect(auth.revoke(seq)).resolves.toEqual({ revokedAtGoogle: true });
    expect(presented(0).get('token')).toBe('refresh-t1-xxxxxxxx');
    expect(auth.holdsGrant).toBe(false);
    expect(v.read()?.refresh_token).toBe('refresh-other-xxxxxxxx');
  });

  it('a rotation during revoke()\'s own await is the same consent: the rotated token is revoked too and dropped', async () => {
    const v = makeVault();
    v.write(token('t1'));
    const { auth, changes } = build(v, PAIR_A);
    const seq = auth.consentSeq;
    const first = deferred();
    answer(() => first.promise);
    const revoking = auth.revoke(seq);
    await settle();
    // A poll's refresh rotates the refresh token while the revoke waits for Google.
    answer(granted('access-rotated', { refresh_token: 'refresh-rotated-xxxxxxxx' }));
    await auth.getAccessToken();
    answer(json(200, {}));
    first.resolve(json(200, {}));
    await expect(revoking).resolves.toEqual({ revokedAtGoogle: true });
    expect(seen.map((r) => r.url.includes('revoke') ? new URLSearchParams(r.body).get('token') : 'refresh'))
      .toEqual(['refresh-t1-xxxxxxxx', 'refresh', 'refresh-rotated-xxxxxxxx']);
    expect(v.store.has(KEY)).toBe(false);
    expect(auth.holdsGrant).toBe(false);
    expect(changes.at(-1)).toBe('disconnect');
  });

  it('Google confirming the first pass counts, though the rotated token is refused after it', async () => {
    // A revoke of one token ends the whole grant: the rotated token is then refused as unknown.
    const v = makeVault();
    v.write(token('t1'));
    const { auth } = build(v, PAIR_A);
    const first = deferred();
    answer(() => first.promise);
    const revoking = auth.revoke(auth.consentSeq);
    await settle();
    answer(granted('access-rotated', { refresh_token: 'refresh-rotated-xxxxxxxx' }));
    await auth.getAccessToken();
    answer(json(400, { error: 'invalid_token' }));
    first.resolve(json(200, {}));
    await expect(revoking).resolves.toEqual({ revokedAtGoogle: true });
    expect(seen.filter((r) => r.url.includes('revoke'))).toHaveLength(2);
    expect(v.store.has(KEY)).toBe(false);
  });

  it('a second rotation during the extra pass ends the revoke: no third pass, dropped here, and Google is reported as not told', async () => {
    const v = makeVault();
    v.write(token('t1'));
    const { auth } = build(v, PAIR_A);
    const seq = auth.consentSeq;
    const first = deferred();
    const second = deferred();
    answer(() => first.promise);
    const revoking = auth.revoke(seq);
    await settle();
    answer(granted('access-r2', { refresh_token: 'refresh-r2-xxxxxxxx', expires_in: 1 }));
    await auth.getAccessToken();
    answer(() => second.promise);
    first.resolve(json(200, {}));
    await settle();
    await settle();
    answer(granted('access-r3', { refresh_token: 'refresh-r3-xxxxxxxx' }));
    await auth.getAccessToken();
    second.resolve(json(200, {}));
    await expect(revoking).resolves.toEqual({ revokedAtGoogle: false });
    expect(seen.filter((r) => r.url.includes('revoke'))).toHaveLength(2);
    expect(v.store.has(KEY)).toBe(false);
    expect(auth.holdsGrant).toBe(false);
  });

  it('a refresh does not move the sequence; a re-read of another token does', async () => {
    const v = makeVault();
    v.write(token('t1'));
    const { auth } = build(v, PAIR_A);
    const seq = auth.consentSeq;
    answer(granted('access-2', { refresh_token: 'refresh-rotated-xxxxxxxx' }));
    await auth.getAccessToken();
    auth.reconfigure(PAIR_A);
    expect(auth.consentSeq).toBe(seq);
    v.write(live('new'));
    auth.reconfigure(PAIR_A);
    expect(auth.consentSeq).toBe(seq + 1);
  });
});
