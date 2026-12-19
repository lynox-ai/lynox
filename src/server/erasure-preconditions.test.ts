import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { RESTORE_LOCK_FILE, SYSTEM_PROCESS_FACTS, _resetRestoreLockForTests, _setRestoreLockFactsForTests, releaseRestoreLock, takeRestoreLock } from '../core/restore-lock.js';
import { handleRunBackfillMetadata, type InboxApiDeps } from '../integrations/inbox/api.js';
import { Engine, GoogleConnectionBusyError } from '../core/engine.js';
import { GoogleAuth } from '../integrations/google/google-auth.js';
import { scopeToDir } from '../core/scope-resolver.js';
import type { SecretVault } from '../core/secret-vault.js';
import type { BackfillMetadataReport } from '../integrations/inbox/backfill-metadata.js';

// A mail account is added through the real MailContext; only the wire is faked.
function makeFakeImapClient(): unknown {
  return {
    usable: true,
    connect: vi.fn().mockResolvedValue(undefined),
    logout: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
    on: vi.fn(),
    getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
    search: vi.fn().mockResolvedValue([]),
    fetch: vi.fn().mockImplementation(() => (async function* () {})()),
    fetchOne: vi.fn().mockResolvedValue(false),
    downloadMany: vi.fn().mockResolvedValue({}),
  };
}
vi.mock('imapflow', () => {
  function ImapFlow(): unknown { return makeFakeImapClient(); }
  return { ImapFlow, AuthenticationFailure: class extends Error {} };
});
// The claim's control-plane call, held open by the test so it can be overtaken by an erasure.
const cpFetchMock = vi.hoisted(() => vi.fn());
// Google's own endpoints, passed through unless a test answers them itself.
const googleFetchMock = vi.hoisted(() => vi.fn());
vi.mock('../core/connector-egress.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../core/connector-egress.js')>();
  googleFetchMock.mockImplementation(original.googleFetch);
  return { ...original, cpFetch: cpFetchMock, googleFetch: googleFetchMock };
});
vi.mock('nodemailer', () => ({
  default: { createTransport: vi.fn().mockImplementation(() => ({ sendMail: vi.fn(), close: vi.fn(), verify: vi.fn() })) },
}));

/**
 * `DELETE /api/data` refuses — 409 with a `code`, nothing erased — while something in this
 * process still holds user data and would write it back after the erasure, or hand it to
 * a model: a connected mail account, a Google grant or a sign-in in flight, the inbox
 * classifier at work, a backup. And the routes that would create such a writer refuse
 * while an erasure runs.
 *
 * Its own boot, because the inbox flag and a Google client pair change the conditions of
 * every other erasure test; `erasure-covers-export.test.ts` keeps the plain boot.
 */
describe('Art. 17 erasure refuses while a writer is live (real engine)', () => {
  // Built at RUNTIME: a key-shaped literal in a fixture is what the commit-time secret
  // scan looks for, and this repo is public.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  let api: LynoxHTTPApi;
  let baseUrl: string;
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  const ENV = [
    'LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER',
    'LYNOX_MANAGED_MODE', 'LYNOX_FEATURE_UNIFIED_INBOX', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'LYNOX_NETWORK_POLICY',
  ];

  const engineOf = (): Engine => (api as unknown as { engine: Engine }).engine;
  const vaultOf = (): SecretVault => {
    const v = (api as unknown as { engine: { secretVault: SecretVault | null } }).engine.secretVault;
    if (v === null) throw new Error('fixture: the engine opened no vault');
    return v;
  };
  const internals = (): { erasureInProgress: boolean; erasureGeneration: number } =>
    api as unknown as { erasureInProgress: boolean; erasureGeneration: number };
  const google = (): NonNullable<ReturnType<Engine['getGoogleAuth']>> => {
    const g = engineOf().getGoogleAuth();
    if (g === null) throw new Error('fixture: no Google auth — the client pair did not reach the engine');
    return g;
  };
  const mail = (): NonNullable<ReturnType<Engine['getMailContext']>> => {
    const m = engineOf().getMailContext();
    if (m === null) throw new Error('fixture: no mail context');
    return m;
  };

  const auth = { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' };
  async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${baseUrl}${path}`, { method, headers: auth, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { parsed = { text }; }
    return { status: res.status, body: parsed };
  }
  const erase = (): ReturnType<typeof call> => call('DELETE', '/api/data', { confirm: 'DELETE_ALL_DATA' });

  // What "nothing was erased" is measured against: the FIRST destructive step (flat-file
  // memory), a vault row, the flag and the erasure counter. The marker sits in the scope
  // that step empties — the memory's CURRENT scope, which is a context, not `global`; a
  // marker anywhere else survives that step and proves nothing about its position.
  const MARK_DIR = (): string => {
    const m = engineOf().getMemory();
    if (m === null) throw new Error('fixture: no flat-file memory');
    return join(dir, 'memory', scopeToDir(m.currentScope()));
  };
  const MARK_PATH = (): string => join(MARK_DIR(), 'knowledge.txt');
  let memMark = '';
  function seedNothingErased(): number {
    memMark = `ZZMARK-${randomBytes(4).toString('hex')}`;
    mkdirSync(MARK_DIR(), { recursive: true });
    writeFileSync(MARK_PATH(), memMark);
    vaultOf().set('ZZ_SEED', memMark);
    return internals().erasureGeneration;
  }
  function expectNothingErased(genBefore: number): void {
    expect(readFileSync(MARK_PATH(), 'utf8')).toBe(memMark);
    expect(vaultOf().get('ZZ_SEED')).toBe(memMark);
    expect(internals().erasureInProgress).toBe(false);
    expect(internals().erasureGeneration).toBe(genBefore);
  }
  async function expectRefused(code: string): Promise<string> {
    const gen = seedNothingErased();
    const res = await erase();
    expect(res.status).toBe(409);
    expect(res.body['code']).toBe(code);
    expect(String(res.body['error'])).toContain('Nothing was erased.');
    expectNothingErased(gen);
    return String(res.body['error']);
  }

  const ACCOUNT = { id: 'zz-acc', displayName: 'ZZ', address: 'zz@example.org', type: 'personal' };
  const tokens = (): Parameters<ReturnType<typeof google>['setTokens']>[0] => ({
    access_token: `a-${randomBytes(8).toString('hex')}`,
    refresh_token: `r-${randomBytes(8).toString('hex')}`,
    expires_at: Date.now() + 3_600_000,
    scopes: ['https://www.googleapis.com/auth/drive.file'],
  });

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-erasure-pre-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    process.env['LYNOX_FEATURE_UNIFIED_INBOX'] = '1';
    process.env['GOOGLE_CLIENT_ID'] = `${randomBytes(6).toString('hex')}.apps.example`;
    process.env['GOOGLE_CLIENT_SECRET'] = `s-${randomBytes(12).toString('hex')}`;
    // Nothing leaves the box: `revoke` is refused by the policy and drops the grant locally.
    process.env['LYNOX_NETWORK_POLICY'] = 'deny-all';
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_MANAGED_MODE'];
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as { server: Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('no port');
    baseUrl = `http://127.0.0.1:${String(addr.port)}`;
  }, 120_000);

  afterAll(async () => {
    try {
      await api?.shutdown();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      reloadConfig();
    }
  });

  it('refuses while a mail account is connected, and the account route refuses while an erasure runs', async () => {
    // While the flag is up, the add route refuses after its connection test — the last
    // await before the write — so nothing reaches the registry or the vault.
    internals().erasureInProgress = true;
    try {
      const skip = await call('POST', '/api/mail/accounts', { ...accountBody(), skipTest: true });
      expect(skip.status).toBe(409);
      expect(skip.body['code']).toBe('erasure_in_progress');
    } finally {
      internals().erasureInProgress = false;
    }
    // An erasure that starts DURING the connection test: the check has to sit after it.
    const ctx = mail();
    const realTest = ctx.testAccount.bind(ctx);
    ctx.testAccount = async () => {
      internals().erasureInProgress = true;
      return { ok: true } as Awaited<ReturnType<typeof realTest>>;
    };
    try {
      const during = await call('POST', '/api/mail/accounts', accountBody());
      expect(during.status).toBe(409);
      expect(during.body['code']).toBe('erasure_in_progress');
    } finally {
      ctx.testAccount = realTest;
      internals().erasureInProgress = false;
    }
    expect(ctx.registry.list()).toEqual([]);

    const added = await call('POST', '/api/mail/accounts', { ...accountBody(), skipTest: true });
    expect(added.status).toBe(200);
    expect(ctx.registry.list()).toEqual([ACCOUNT.id]);
    await expectRefused('mail_accounts_registered');

    expect((await call('DELETE', `/api/mail/accounts/${ACCOUNT.id}`)).status).toBe(200);
    expect(ctx.registry.list()).toEqual([]);
  }, 60_000);

  it('refuses while Google is connected or a sign-in is pending, and the Google routes refuse while an erasure runs', async () => {
    internals().erasureInProgress = true;
    try {
      const start = await call('POST', '/api/google/auth', {});
      expect(start.status).toBe(409);
      expect(start.body['code']).toBe('erasure_in_progress');
      // No state cookie and no code: refused for the erasure, not for the missing cookie.
      const cb = await fetch(`${baseUrl}/api/google/callback?code=x&state=y`, { headers: { Authorization: `Bearer ${SECRET}` } });
      expect(cb.status).toBe(409);
    } finally {
      internals().erasureInProgress = false;
    }

    // A device flow whose start returns while an erasure has begun: the poll that would
    // write the grant is never started.
    const waitForAuth = vi.fn(async () => {});
    const startSpy = vi.spyOn(google(), 'startDeviceFlow').mockImplementation(async () => {
      internals().erasureInProgress = true;
      return { verificationUrl: 'https://example.test/d', userCode: 'uc', waitForAuth };
    });
    try {
      const late = await call('POST', '/api/google/auth', {});
      expect(late.status).toBe(409);
      expect(late.body['code']).toBe('erasure_in_progress');
      expect(waitForAuth).not.toHaveBeenCalled();
    } finally {
      startSpy.mockRestore();
      internals().erasureInProgress = false;
    }

    // A managed claim still out at the control plane is a pending grant, and when its
    // answer arrives during an erasure the tokens are not written.
    const MANAGED = ['LYNOX_MANAGED_CONTROL_PLANE_URL', 'LYNOX_MANAGED_INSTANCE_ID'] as const;
    for (const k of MANAGED) saved[k] ??= process.env[k];
    process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'] = 'https://cp.example.test';
    process.env['LYNOX_MANAGED_INSTANCE_ID'] = 'zz-inst';
    let answer!: (r: Response) => void;
    cpFetchMock.mockImplementationOnce(() => new Promise<Response>((r) => { answer = r; }));
    try {
      const claim = call('POST', '/api/google/claim-managed', { claim_nonce: 'zz' });
      while (cpFetchMock.mock.calls.length === 0) await new Promise((r) => setTimeout(r, 10));
      expect(google().grantPending).toBe(true);
      internals().erasureInProgress = true;
      answer(new Response(JSON.stringify(tokens()), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      const res = await claim;
      expect(res.status).toBe(409);
      expect(res.body['code']).toBe('erasure_in_progress');
      // The control plane answered, so its nonce is spent: the page must not park it again.
      expect(res.body['claim_kept']).toBeUndefined();
      expect(google().isAuthenticated()).toBe(false);
      expect(google().grantPending).toBe(false);
    } finally {
      internals().erasureInProgress = false;
      for (const k of MANAGED) delete process.env[k];
    }

    // A claim that arrives while an erasure runs never reaches the control plane.
    process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'] = 'https://cp.example.test';
    process.env['LYNOX_MANAGED_INSTANCE_ID'] = 'zz-inst';
    const callsBefore = cpFetchMock.mock.calls.length;
    internals().erasureInProgress = true;
    try {
      const early = await call('POST', '/api/google/claim-managed', { claim_nonce: 'zz' });
      expect(early.status).toBe(409);
      expect(early.body['code']).toBe('erasure_in_progress');
      expect(cpFetchMock.mock.calls.length).toBe(callsBefore);
      // Never sent, so the nonce is unspent there and the page may park it again.
      expect(early.body['claim_kept']).toBe(true);
    } finally {
      internals().erasureInProgress = false;
      for (const k of MANAGED) delete process.env[k];
    }

    // The mail context reads the engine's credential through a resolver, so it holds no copy of
    // its own; the erasure still asks it, and a grant another credential holds there refuses.
    const ctx = mail();
    const store = new Map<string, string>();
    const older = new GoogleAuth({
      clientId: 'older', clientSecret: 's',
      vault: { get: (k: string) => store.get(k) ?? null, set: (k: string, v: string) => { store.set(k, v); }, delete: (k: string) => store.delete(k) } as unknown as SecretVault,
    });
    await older.setTokens(tokens());
    Object.defineProperty(ctx, 'googleAuth', { value: older, configurable: true });
    try {
      await expectRefused('google_connected');
    } finally {
      delete (ctx as unknown as { googleAuth?: unknown }).googleAuth;
    }

    let release!: () => void;
    const pending = google().whileGranting(() => new Promise<void>((r) => { release = r; }));
    try {
      await expectRefused('google_grant_pending');
    } finally {
      release();
      await pending;
    }

    await google().setTokens(tokens());
    expect(google().isAuthenticated()).toBe(true);
    // The instruction names the body that also removes the Drive backups: the
    // route leaves them alone without it, and an API user following this text
    // would otherwise erase here and keep copies there.
    expect(await expectRefused('google_connected')).toContain('{"delete_drive_backups": true}');
    expect((await call('POST', '/api/google/revoke')).status).toBe(200);
    expect(google().isAuthenticated()).toBe(false);

    // A token in the vault that the credential did not take (a pair removed, no handle) is a live
    // grant at Google all the same: the erasure waits until a revoke removes it.
    vaultOf().set('GOOGLE_OAUTH_TOKENS', JSON.stringify({ ...tokens(), refresh_token: 'refresh-not-taken-xxxxxxxx' }));
    expect(google().holdsGrant).toBe(false);
    try {
      await expectRefused('google_connected');
    } finally {
      vaultOf().delete('GOOGLE_OAUTH_TOKENS');
    }
  }, 60_000);

  it('a token no credential took after a restart without a pair blocks the erasure, the revoke reaches Google on a credential without the service account, and leaves no credential behind', async () => {
    // As after a restart without a client pair: the boot built no credential, so neither the
    // engine nor the mail context holds one, and the vault still holds the grant's token.
    const engine = engineOf() as unknown as { _googleAuth: GoogleAuth | null; _googleAuthHeld: boolean };
    const saved = { instance: engine._googleAuth, held: engine._googleAuthHeld };
    engine._googleAuth = null;
    engine._googleAuthHeld = false;
    const refreshToken = 'refresh-after-restart-xxxxxxxx';
    vaultOf().set('GOOGLE_OAUTH_TOKENS', JSON.stringify({ ...tokens(), refresh_token: refreshToken }));
    googleFetchMock.mockClear();
    googleFetchMock.mockImplementationOnce(async () => new Response('{}', { status: 200 }));
    // A service account configured in the env, which the revoke's credential must not carry: a
    // disconnect must never leave the agent's Google tools with a credential they lacked.
    vi.stubEnv('GOOGLE_SERVICE_ACCOUNT_KEY', '/nonexistent/service-account.json');
    type Create = (pair: unknown, opts?: unknown) => Promise<GoogleAuth>;
    const creator = engineOf() as unknown as { _createGoogleAuth: Create };
    const original: Create = creator._createGoogleAuth.bind(creator);
    const built: GoogleAuth[] = [];
    const spy = vi.spyOn(creator, '_createGoogleAuth').mockImplementation(async (pair, opts) => {
      const auth = await original(pair, opts);
      built.push(auth);
      return auth;
    });
    try {
      expect(engineOf().getGoogleAuth(), 'fixture: no credential holds it').toBeNull();
      await expectRefused('google_connected');

      const revoked = await call('POST', '/api/google/revoke');
      expect(revoked.status).toBe(200);
      expect(revoked.body['revoked_at_google']).toBe(true);
      const [url, init] = googleFetchMock.mock.calls[0] as [string, { body: URLSearchParams }];
      expect(url).toBe('https://oauth2.googleapis.com/revoke');
      expect(init.body.get('token')).toBe(refreshToken);
      expect(vaultOf().has('GOOGLE_OAUTH_TOKENS')).toBe(false);
      // The revoke's credential holds nothing of its own (the token was not one it may take), and
      // it must not fall back to the service account for what the route still asks of it.
      expect(built, 'one credential, built for the revoke').toHaveLength(1);
      expect(built[0]!.usesServiceAccount()).toBe(false);
      // The revoke's credential was never installed: no slot field changed, nothing to resolve.
      expect(engine._googleAuth).toBeNull();
      expect(engine._googleAuthHeld).toBe(false);
      expect(engineOf().getGoogleAuth()).toBeNull();
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
      vaultOf().delete('GOOGLE_OAUTH_TOKENS');
      engine._googleAuth = saved.instance;
      engine._googleAuthHeld = saved.held;
    }
  }, 60_000);

  describe('a revoke of a token no credential took holds every creation back', () => {
    type Slots = { _googleAuth: GoogleAuth | null; _googleAuthHeld: boolean };
    // As after a restart without a client pair: the boot built no credential, so neither the
    // engine nor the mail context holds one, and the vault still holds the grant's token. The
    // client pair is in the env again, so a reload now builds a credential that would take it.
    async function withUntakenToken(
      body: (revokeAnswer: { release: () => void }) => Promise<void>,
      extra: Record<string, string> = {},
    ): Promise<void> {
      const engine = engineOf() as unknown as Slots;
      const saved = { instance: engine._googleAuth, held: engine._googleAuthHeld };
      engine._googleAuth = null;
      engine._googleAuthHeld = false;
      vaultOf().set('GOOGLE_OAUTH_TOKENS', JSON.stringify({ ...tokens(), refresh_token: 'refresh-held-back-xxxxxxxx', ...extra }));
      let release!: () => void;
      const answered = new Promise<Response>((resolve) => { release = () => { resolve(new Response('{}', { status: 200 })); }; });
      googleFetchMock.mockClear();
      googleFetchMock.mockImplementationOnce(async () => answered);
      try {
        await body({ release });
      } finally {
        release();
        vaultOf().delete('GOOGLE_OAUTH_TOKENS');
        engine._googleAuth = saved.instance;
        engine._googleAuthHeld = saved.held;
      }
    }
    const revokeInFlight = async (): Promise<void> => {
      for (let i = 0; i < 200 && googleFetchMock.mock.calls.length === 0; i++) await new Promise((r) => setImmediate(r));
      expect(googleFetchMock, 'fixture: the revoke is waiting for Google').toHaveBeenCalledTimes(1);
    };

    it('a reload during the revoke builds only after it, and its credential never holds the revoked token', async () => {
      await withUntakenToken(async ({ release }) => {
        const engine = engineOf() as unknown as Slots;
        const revoking = call('POST', '/api/google/revoke');
        await revokeInFlight();
        let reloaded = false;
        const reloading = engineOf().reloadGoogle().then((ok) => { reloaded = true; return ok; });
        for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
        expect(reloaded, 'the reload waits for the revoke').toBe(false);
        expect(engine._googleAuth, 'and builds nothing meanwhile').toBeNull();

        release();
        expect((await revoking).body['revoked_at_google']).toBe(true);
        await reloading;
        const built = engine._googleAuth;
        expect(built, 'the reload built after the revoke').not.toBeNull();
        expect(built!.holdsGrant, 'without the revoked token').toBe(false);
        expect(built!.isAuthenticated()).toBe(false);
        expect(vaultOf().has('GOOGLE_OAUTH_TOKENS')).toBe(false);
      });
    }, 60_000);

    it('the claim path waits for the revoke too, and gets a credential without the revoked token', async () => {
      // A token with the control plane's refresh handle: a credential the claim built without a
      // pair would take it, so only the wait keeps it out of the claim's credential.
      process.env['LYNOX_MANAGED_INSTANCE_ID'] = 'inst_revoke_wait';
      try {
        await withUntakenToken(async ({ release }) => {
          const engine = engineOf() as unknown as Slots;
          const revoking = call('POST', '/api/google/revoke');
          await revokeInFlight();
          let claimed = false;
          const claiming = engineOf().ensureGoogleAuth().then((g) => { claimed = true; return g; });
          for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
          expect(claimed, 'the claim waits for the revoke').toBe(false);
          expect(engine._googleAuth, 'and builds nothing meanwhile').toBeNull();

          release();
          expect((await revoking).status).toBe(200);
          const google = await claiming;
          expect(google, 'the claim gets a credential after the revoke').not.toBeNull();
          expect(google!.holdsGrant, 'without the revoked token').toBe(false);
          expect(vaultOf().has('GOOGLE_OAUTH_TOKENS')).toBe(false);
        }, { refresh_handle: 'handle-held-back-xxxxxxxx' });
      } finally {
        delete process.env['LYNOX_MANAGED_INSTANCE_ID'];
      }
    }, 60_000);

    it('a revoke that starts while a credential is being built waits for it and revokes on that credential', async () => {
      await withUntakenToken(async ({ release }) => {
        type Create = (pair: unknown, opts?: unknown) => Promise<GoogleAuth>;
        const engine = engineOf() as unknown as Slots & { _createGoogleAuth: Create };
        const original: Create = engine._createGoogleAuth.bind(engine);
        let open!: () => void;
        const gate = new Promise<void>((resolve) => { open = resolve; });
        let builds = 0;
        const spy = vi.spyOn(engine, '_createGoogleAuth').mockImplementation(async (pair, opts) => {
          builds += 1;
          if (builds === 1) await gate;
          return original(pair, opts);
        });
        // A pass-through, so the test knows the revoke reached the engine before it looks for a wait.
        const entered = vi.spyOn(engineOf(), 'withGoogleAuthToRevoke');
        try {
          const reloading = engineOf().reloadGoogle();
          for (let i = 0; i < 200 && builds === 0; i++) await new Promise((r) => setImmediate(r));
          expect(builds, 'fixture: the reload is building').toBe(1);
          const revoking = call('POST', '/api/google/revoke');
          for (let i = 0; i < 200 && entered.mock.calls.length === 0; i++) await new Promise((r) => setImmediate(r));
          expect(entered, 'fixture: the revoke reached the engine').toHaveBeenCalledTimes(1);
          for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
          expect(googleFetchMock, 'the revoke waits for the creation').not.toHaveBeenCalled();

          open();
          await reloading;
          const built = engine._googleAuth;
          expect(built?.holdsGrant, 'fixture: the creation took the stored token').toBe(true);
          await revokeInFlight();
          release();
          expect((await revoking).body['revoked_at_google']).toBe(true);
          expect(builds, 'the revoke used that credential and built none of its own').toBe(1);
          expect(built!.holdsGrant).toBe(false);
          expect(vaultOf().has('GOOGLE_OAUTH_TOKENS')).toBe(false);
        } finally {
          // Never leave the creation pending: every later creation in this file would wait on it.
          open();
          entered.mockRestore();
          spy.mockRestore();
        }
      });
    }, 60_000);

    it('a revoke on its own credential still removes the Google connection row', async () => {
      // The revoke's credential has no hooks, so the engine announces the disconnect itself: it is
      // the only thing on this path that removes the row the earlier credential wrote.
      const internals = engineOf() as unknown as {
        _connectionStore: { get: (id: string) => { kind: string } | undefined } | null;
        _onGoogleTokenChange: (event: { reason: 'grant'; tokenData: { scopes: string[]; expires_at: number } }) => void;
      };
      const store = internals._connectionStore;
      if (store === null) throw new Error('fixture: the engine opened no connection store');
      await withUntakenToken(async ({ release }) => {
        internals._onGoogleTokenChange({ reason: 'grant', tokenData: { scopes: [], expires_at: Date.now() + 3_600_000 } });
        expect(store.get('google')?.kind, 'fixture: the row an earlier credential wrote').toBe('google');
        const revoking = call('POST', '/api/google/revoke');
        await revokeInFlight();
        release();
        expect((await revoking).status).toBe(200);
        expect(store.get('google')).toBeUndefined();
      });
    }, 60_000);

    it('a creation that waits too long fails with a sentence to retry, and builds nothing beside the revoke', async () => {
      const wait = Engine.GOOGLE_REVOKE_WAIT_MS;
      Engine.GOOGLE_REVOKE_WAIT_MS = 50;
      try {
        await withUntakenToken(async ({ release }) => {
          const engine = engineOf() as unknown as Slots;
          const revoking = call('POST', '/api/google/revoke');
          await revokeInFlight();
          await expect(engineOf().reloadGoogle()).rejects.toBeInstanceOf(GoogleConnectionBusyError);
          const answer = await call('POST', '/api/google/reload');
          expect(answer.status).toBe(503);
          expect(String(answer.body['error'])).toContain('Try again in a moment');
          expect(engine._googleAuth, 'nothing was built beside the revoke').toBeNull();
          release();
          expect((await revoking).status).toBe(200);
        });
      } finally {
        Engine.GOOGLE_REVOKE_WAIT_MS = wait;
      }
    }, 60_000);
  });

  it('refuses with mail_google_sync_running while a sync of the Google mailbox is queued, and nothing is erased', async () => {
    const ctx = mail();
    const chain = ctx as unknown as { _googleChain: Promise<void> };
    // A step ahead of it on the chain holds the sync queued, as a running sync's profile lookup does.
    let release!: () => void;
    const ahead = chain._googleChain.then(() => new Promise<void>((r) => { release = r; }));
    chain._googleChain = ahead;
    const sync = ctx.syncGoogle();
    try {
      expect(ctx.googleSyncRunning).toBe(true);
      const error = await expectRefused('mail_google_sync_running');
      expect(error).toContain('Google mailbox');
    } finally {
      await vi.waitFor(() => { expect(release).toBeDefined(); });
      release();
      await sync;
    }
    expect(ctx.googleSyncRunning).toBe(false);
  }, 60_000);

  it('refuses while the inbox classifies, reads in an account, or backfills', async () => {
    const rt = engineOf().getInboxRuntime();
    if (rt === null) throw new Error('fixture: the inbox runtime did not boot under LYNOX_FEATURE_UNIFIED_INBOX=1');

    const realQueue = rt.queue;
    rt.queue = { depth: 1 } as unknown as typeof rt.queue;
    try {
      await expectRefused('inbox_queue_busy');
    } finally {
      rt.queue = realQueue;
    }

    // A provider switch rebuilding the runtime re-classifies on the way.
    const eng = engineOf() as unknown as { _inboxRebootstrapInflight: Promise<void> | null };
    eng._inboxRebootstrapInflight = new Promise<void>(() => {});
    try {
      await expectRefused('inbox_queue_busy');
    } finally {
      eng._inboxRebootstrapInflight = null;
    }

    rt.coldStartTracker.start('zz-cold');
    try {
      await expectRefused('inbox_cold_start_running');
    } finally {
      rt.coldStartTracker.fail('zz-cold', 'fixture');
    }

    let finish!: () => void;
    const deps = {
      providerResolver: () => ({}),
      backfillMetadataRunner: () => new Promise<BackfillMetadataReport>((r) => { finish = () => { r({} as BackfillMetadataReport); }; }),
    } as unknown as InboxApiDeps;
    const backfill = handleRunBackfillMetadata(deps, { accountId: 'zz' });
    try {
      await expectRefused('inbox_backfill_running');
    } finally {
      finish();
      await backfill;
    }
  }, 60_000);

  it('refuses while an API connection completes its sign-in, and that callback refuses during an erasure', async () => {
    const counter = api as unknown as { profileGrantsPending: number };
    counter.profileGrantsPending++;
    try {
      await expectRefused('api_grant_pending');
    } finally {
      counter.profileGrantsPending--;
    }

    // The callback counts itself for the whole request: observed from inside it.
    let seen: number | undefined;
    const spy = vi.spyOn(LynoxHTTPApi as unknown as { _readProfileOAuthCookie: () => string | null }, '_readProfileOAuthCookie')
      .mockImplementation(() => { seen = counter.profileGrantsPending; return null; });
    try {
      await fetch(`${baseUrl}/api/oauth/callback?code=x&state=y`, { headers: { Authorization: `Bearer ${SECRET}` } });
      expect(seen).toBe(1);
      expect(counter.profileGrantsPending).toBe(0);
    } finally {
      spy.mockRestore();
    }

    internals().erasureInProgress = true;
    try {
      const during = await fetch(`${baseUrl}/api/oauth/callback?code=x&state=y`, { headers: { Authorization: `Bearer ${SECRET}` } });
      expect(during.status).toBe(409);
    } finally {
      internals().erasureInProgress = false;
    }
  }, 60_000);

  it('refuses a backup or a restore requested while an erasure runs', async () => {
    const bm = engineOf().getBackupManager();
    if (bm === null) throw new Error('fixture: no backup manager');
    const made = await bm.createBackup();
    expect(made.success).toBe(true);
    const id = made.path.split('/').pop()!;
    const countBefore = bm.listBackups().length;
    internals().erasureInProgress = true;
    try {
      const backup = await call('POST', '/api/backups');
      expect(backup.status).toBe(409);
      expect(backup.body['code']).toBe('erasure_in_progress');
      expect(bm.listBackups().length).toBe(countBefore);
      const restore = await call('POST', `/api/backups/${id}/restore`);
      expect(restore.status).toBe(409);
      expect(restore.body['code']).toBe('erasure_in_progress');
    } finally {
      internals().erasureInProgress = false;
    }
  }, 60_000);

  it('answers a restore refused for want of a proof of origin with 409, and passes only a literal true on', async () => {
    const bm = engineOf().getBackupManager();
    if (bm === null) throw new Error('fixture: no backup manager');
    const made = await bm.createBackup();
    const id = made.path.split('/').pop()!;
    const seen: unknown[] = [];
    // Stubbed: a real successful restore ends the process to restart on the restored data.
    const spy = vi.spyOn(bm, 'restoreBackup').mockImplementation(async (_path, options) => {
      seen.push(options?.allowUnverified);
      return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: 0, code: 'unverified_backup', provenance: 'none', error: 'no proof of origin' };
    });
    try {
      const plain = await call('POST', `/api/backups/${id}/restore`);
      expect(plain.status).toBe(409);
      expect(plain.body['code']).toBe('unverified_backup');
      await call('POST', `/api/backups/${id}/restore`, { allow_unverified: 'true' });
      await call('POST', `/api/backups/${id}/restore`, { allow_unverified: true });
      expect(seen).toEqual([false, false, true]);
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  it('answers a restore that left entries out with them and the backup folder they stay in', async () => {
    const bm = engineOf().getBackupManager();
    if (bm === null) throw new Error('fixture: no backup manager');
    const made = await bm.createBackup();
    const id = made.path.split('/').pop()!;
    const spy = vi.spyOn(bm, 'restoreBackup').mockResolvedValue({ success: true, pre_restore_backup_path: '', files_restored: 3, duration_ms: 0, skipped: ['memory/old.md'] });
    // A successful restore restarts the process; here the exit is held.
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      const res = await call('POST', `/api/backups/${id}/restore`);
      expect(res.status).toBe(200);
      expect(res.body['skipped']).toEqual(['memory/old.md']);
      expect(res.body['backup_path']).toBe(bm.getBackupPath(id));
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      exit.mockRestore();
      spy.mockRestore();
    }
  }, 60_000);

  it('refuses while a backup runs', async () => {
    const bm = engineOf().getBackupManager();
    if (bm === null) throw new Error('fixture: no backup manager');
    const counter = bm as unknown as { _running: number };
    counter._running++;
    try {
      await expectRefused('backup_running');
    } finally {
      counter._running--;
    }
  }, 60_000);

  it('refuses while the restore lock is held, as after a successful restore before its exit', async () => {
    expect(takeRestoreLock('restore', dir)).toBeNull();
    try {
      await expectRefused('backup_running');
    } finally {
      releaseRestoreLock('restore');
    }
    expect(takeRestoreLock('import', dir)).toBeNull();
    try {
      await expectRefused('backup_running');
    } finally {
      releaseRestoreLock('import');
    }
  }, 60_000);

  it('refuses while another process on this data dir holds the restore lock file, and not once its holder is gone', async () => {
    const lockFile = join(dir, RESTORE_LOCK_FILE);
    writeFileSync(lockFile, JSON.stringify({
      who: 'restore', identity: SYSTEM_PROCESS_FACTS.identity(), bootId: 'boot-a', pid: 4242, startTicks: '1000', token: 'another-process', at: Date.now(),
    }));
    try {
      _setRestoreLockFactsForTests({ identity: () => SYSTEM_PROCESS_FACTS.identity(), bootId: () => 'boot-a', alive: () => true, startTicks: () => '1000' });
      await expectRefused('backup_running');
      _setRestoreLockFactsForTests({ identity: () => SYSTEM_PROCESS_FACTS.identity(), bootId: () => 'boot-a', alive: () => false, startTicks: () => null });
      const blockedBy = (api as unknown as { erasureBlockedBy: (e: Engine, b: () => boolean) => { code: string } | null }).erasureBlockedBy(engineOf(), () => false);
      expect(blockedBy?.code).not.toBe('backup_running');
      // Read only: the check removed nothing.
      expect(existsSync(lockFile)).toBe(true);
    } finally {
      _resetRestoreLockForTests();
      rmSync(lockFile, { force: true });
    }
  }, 60_000);

  it('refuses with its own code, naming the lock file, while a holder it cannot check holds the restore lock file', async () => {
    const lockFile = join(dir, RESTORE_LOCK_FILE);
    writeFileSync(lockFile, JSON.stringify({
      who: 'restore', identity: 'host:elsewhere', bootId: 'boot-a', pid: 4242, startTicks: '1000', token: 'another-process', at: Date.now(),
    }));
    try {
      const error = await expectRefused('restore_lock_unchecked');
      expect(error).toContain(`remove the file ${RESTORE_LOCK_FILE} in the data directory, then erase.`);
      expect(error).not.toContain('Wait until');
      // Read only: the check removed nothing.
      expect(existsSync(lockFile)).toBe(true);
    } finally {
      rmSync(lockFile, { force: true });
    }
  }, 60_000);

  it.skipIf(process.getuid?.() === 0)('refuses with the same code, naming the lock file, while the restore lock file cannot be read', async () => {
    const lockFile = join(dir, RESTORE_LOCK_FILE);
    writeFileSync(lockFile, JSON.stringify({
      who: 'restore', identity: SYSTEM_PROCESS_FACTS.identity(), bootId: 'boot-a', pid: 4242, startTicks: '1000', token: 'another-process', at: Date.now(),
    }));
    chmodSync(lockFile, 0o000);
    try {
      const error = await expectRefused('restore_lock_unchecked');
      expect(error).toContain(`remove the file ${RESTORE_LOCK_FILE} in the data directory, then erase.`);
    } finally {
      chmodSync(lockFile, 0o600);
      rmSync(lockFile, { force: true });
    }
  }, 60_000);

  it('erases once every writer is disconnected', async () => {
    expect(mail().registry.list()).toEqual([]);
    expect(google().isAuthenticated()).toBe(false);
    expect(mail().googleAuth?.isAuthenticated() ?? false).toBe(false);
    expect(vaultOf().has('GOOGLE_OAUTH_TOKENS')).toBe(false);

    // A service account counts as authenticated and holds no user grant; it writes nothing
    // to the vault and cannot be disconnected, so it must not refuse the erasure.
    const sa = vi.spyOn(google(), 'isAuthenticated').mockReturnValue(true);
    seedNothingErased();
    const res = await erase();
    sa.mockRestore();
    expect(res.body['failed'] ?? []).toEqual([]);
    expect(res.status).toBe(200);
    expect(res.body['message']).toBe('All user data has been permanently deleted');
    expect(existsSync(MARK_PATH())).toBe(false);
    expect(vaultOf().get('ZZ_SEED')).toBeNull();
  }, 60_000);

  function accountBody(): Record<string, unknown> {
    return {
      id: ACCOUNT.id, displayName: ACCOUNT.displayName, address: ACCOUNT.address, preset: 'fastmail', type: ACCOUNT.type,
      credentials: { user: ACCOUNT.address, pass: `p-${randomBytes(6).toString('hex')}` },
    };
  }
});
