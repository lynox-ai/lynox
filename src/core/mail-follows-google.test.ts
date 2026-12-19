import { describe, it, expect, afterEach, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from './engine.js';
import { reloadConfig } from './config.js';
import { SecretVault } from './secret-vault.js';
import { GOOGLE_OAUTH_TOKENS_KEY } from '../integrations/google/vault-keys.js';
import type { GoogleTokenChange } from '../integrations/google/google-auth.js';
import type { LynoxConfig } from '../types/index.js';
import { installPinnedFetchBridge, dnsLookupStub } from '../../tests/helpers/pinned-fetch-bridge.js';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn(async () => dnsLookupStub()) },
}));

/**
 * The Google mailbox follows the engine's one Google credential at runtime: a claim, a first
 * consent, a reconnect as another account and a reload attach or detach it without a restart,
 * and the owner's removal of it sticks until a new consent. Real engines, booted on a temp data
 * dir; the Gmail profile is answered per access token, so the account a call used is visible.
 */
// Several engine boots per test: under a loaded box one took past the default 10 s.
describe('Engine — the Google mailbox follows the credential', { timeout: 30_000 }, () => {
  const READ = 'https://www.googleapis.com/auth/gmail.readonly';
  const SEND = 'https://www.googleapis.com/auth/gmail.send';
  const CAL = 'https://www.googleapis.com/auth/calendar.events';
  const dirs: string[] = [];
  const engines: Engine[] = [];
  const ENV_KEYS = ['LYNOX_DATA_DIR', 'LYNOX_VAULT_KEY', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET',
    'GOOGLE_SERVICE_ACCOUNT_KEY', 'LYNOX_MANAGED_INSTANCE_ID'] as const;
  const saved = new Map<string, string | undefined>();
  const realFetch = globalThis.fetch;
  /** Profile address per access token. */
  let addresses: Record<string, string>;
  /** Run when a profile lookup arrives, before it is answered. */
  let onProfile: (() => Promise<void> | void) | undefined;

  let restoreBridge: (() => void) | undefined;
  beforeAll(() => { restoreBridge = installPinnedFetchBridge(); });
  afterAll(() => { restoreBridge?.(); });

  beforeEach(() => {
    addresses = { 'ya29.access-a': 'a@example.com', 'ya29.access-b': 'b@example.com' };
    onProfile = undefined;
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init: RequestInit = {}) => {
      const token = (new Headers(init.headers).get('Authorization') ?? '').replace(/^Bearer /, '');
      if (String(url).endsWith('/gmail/v1/users/me/profile')) {
        await onProfile?.();
        const address = addresses[token];
        return address
          ? new Response(JSON.stringify({ emailAddress: address }), { status: 200, headers: { 'Content-Type': 'application/json' } })
          : new Response('unknown token', { status: 401 });
      }
      return new Response(JSON.stringify({ messages: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;
  });

  function setEnv(key: string, value: string | undefined): void {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }

  afterEach(async () => {
    for (const e of engines) {
      try { await e.getMailContext()?.close(); } catch { /* best effort */ }
      try { await e.shutdown(); } catch { /* best effort */ }
    }
    engines.length = 0;
    globalThis.fetch = realFetch;
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    saved.clear();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
    reloadConfig();
  }, 30_000);

  /** A token as a claim or a consent stores it, valid for an hour so nothing refreshes. */
  function token(account: 'a' | 'b', opts: { scopes?: string[]; handle?: boolean } = {}) {
    return {
      access_token: `ya29.access-${account}`,
      refresh_token: `refresh-token-${account}-0000`,
      expires_at: Date.now() + 60 * 60_000,
      scopes: opts.scopes ?? [READ, SEND],
      ...(opts.handle === false ? {} : { refresh_handle: `sealed-handle-${account}` }),
      email: `${account}@example.com`,
    };
  }

  function writeVaultToken(value: unknown): void {
    const vault = new SecretVault();
    vault.set(GOOGLE_OAUTH_TOKENS_KEY, JSON.stringify(value), 'any');
    vault.close();
  }

  async function boot(opts: { managed?: boolean; pair?: boolean; token?: unknown; dir?: string }): Promise<Engine> {
    const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'lynox-mailgoogle-'));
    if (!dirs.includes(dir)) dirs.push(dir);
    for (const k of ENV_KEYS) setEnv(k, undefined);
    setEnv('LYNOX_DATA_DIR', dir);
    setEnv('LYNOX_VAULT_KEY', 'test-vault-key-for-boot-0000000000');
    if (opts.managed) setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst-mail-follows');
    if (opts.pair) {
      setEnv('GOOGLE_CLIENT_ID', 'client-id.apps.googleusercontent.com');
      setEnv('GOOGLE_CLIENT_SECRET', 'client-secret-0000');
    }
    reloadConfig();
    if (opts.token !== undefined) writeVaultToken(opts.token);
    const engine = new Engine({} as LynoxConfig);
    engines.push(engine);
    await engine.init();
    return engine;
  }

  async function restart(engine: Engine, opts: { managed?: boolean; pair?: boolean }): Promise<Engine> {
    const dir = process.env['LYNOX_DATA_DIR']!;
    await engine.getMailContext()?.close();
    await engine.shutdown();
    engines.splice(engines.indexOf(engine), 1);
    return boot({ ...opts, dir });
  }

  function mail(engine: Engine) {
    const ctx = engine.getMailContext();
    if (!ctx) throw new Error('no mail context after boot: the probe broke, this is not a pass');
    return ctx;
  }
  const googleProviders = (engine: Engine) => {
    const ctx = mail(engine);
    return ctx.registry.list().filter(id => ctx.registry.get(id)?.authType === 'oauth_google');
  };
  const googleRows = (engine: Engine) => mail(engine).stateDb.listAccounts().filter(a => a.authType === 'oauth_google').map(a => a.id);
  /** Wait for whatever the hook or a reload queued: a sync queued after it runs after it. */
  const settled = async (engine: Engine) => { await vi.waitFor(() => { expect(mail(engine).googleSyncRunning).toBe(false); }); };
  const fireTokenChange = (engine: Engine, event: GoogleTokenChange) => {
    (engine as unknown as { _onGoogleTokenChange(e: GoogleTokenChange): void })._onGoogleTokenChange(event);
  };

  it('a grant to another account while the boot\'s mail init awaits the profile lookup: no provider for the old row, the new account attached', async () => {
    let once = true;
    onProfile = async () => {
      if (!once) return;
      once = false;
      // The engine under boot is the last one built; its mail context is already set.
      const engine = engines[engines.length - 1]!;
      expect(engine.getMailContext(), 'the context is reachable during its init').not.toBeNull();
      await engine.getGoogleAuth()!.setTokens(token('b'));
    };
    const engine = await boot({ managed: true, token: token('a') });
    expect(mail(engine).registry.get('gmail-a-example.com'), 'init attached nothing for the old account').toBeNull();
    await vi.waitFor(() => { expect(googleProviders(engine)).toEqual(['gmail-b-example.com']); });
    expect(googleRows(engine)).toEqual(['gmail-b-example.com']);
  });

  it('a brokered claim attaches the mailbox without a restart', async () => {
    const engine = await boot({ managed: true });
    expect(googleProviders(engine)).toEqual([]);
    const google = await engine.ensureGoogleAuth();
    await google!.setTokens(token('a'));
    await vi.waitFor(() => { expect(googleProviders(engine)).toEqual(['gmail-a-example.com']); });
    expect(googleRows(engine)).toEqual(['gmail-a-example.com']);
  });

  it('a first consent after a self-host boot attaches the mailbox without a restart', async () => {
    const engine = await boot({ pair: true });
    expect(googleProviders(engine)).toEqual([]);
    await engine.getGoogleAuth()!.setTokens(token('a', { handle: false }));
    await vi.waitFor(() => { expect(googleProviders(engine)).toEqual(['gmail-a-example.com']); });
  });

  it('connecting another account leaves no provider with the old id: brokered after a claim, and self-host', async () => {
    for (const opts of [{ managed: true }, { pair: true }]) {
      const engine = await boot(opts);
      const google = opts.managed ? await engine.ensureGoogleAuth() : engine.getGoogleAuth();
      await google!.setTokens(token('a', { handle: !!opts.managed }));
      await vi.waitFor(() => { expect(googleProviders(engine)).toEqual(['gmail-a-example.com']); });
      const providerA = mail(engine).registry.get('gmail-a-example.com')!;
      await google!.setTokens(token('b', { handle: !!opts.managed }));
      expect(mail(engine).registry.get('gmail-a-example.com'), 'detached synchronously by the grant').toBeNull();
      await vi.waitFor(() => { expect(googleProviders(engine)).toEqual(['gmail-b-example.com']); });
      expect(googleRows(engine)).toEqual(['gmail-b-example.com']);
      await expect(providerA.send({ to: [{ address: 'x@example.com' }], subject: 's', text: 't' })).rejects.toMatchObject({ code: 'connection_failed', message: expect.stringContaining('Provider closed') });
    }
  });

  it('after a reload the mailbox follows the reloaded credential: a brokered token stored after boot attaches', async () => {
    const engine = await boot({ managed: true });
    writeVaultToken(token('a'));
    expect(await engine.reloadGoogle()).toBe(true);
    await vi.waitFor(() => { expect(googleProviders(engine)).toEqual(['gmail-a-example.com']); });
  });

  it('a reload to a token with the Gmail scope attaches, and back to one without detaches', async () => {
    const engine = await boot({ pair: true, token: token('a', { scopes: [CAL], handle: false }) });
    expect(googleProviders(engine)).toEqual([]);
    writeVaultToken(token('a', { handle: false }));
    await engine.reloadGoogle();
    await vi.waitFor(() => { expect(googleProviders(engine)).toEqual(['gmail-a-example.com']); });
    writeVaultToken(token('a', { scopes: [CAL], handle: false }));
    await engine.reloadGoogle();
    await settled(engine);
    expect(googleProviders(engine)).toEqual([]);
  });

  it('a reload to another account replaces the mailbox, and a send through the old one is refused', async () => {
    const engine = await boot({ managed: true, token: token('a') });
    expect(googleProviders(engine)).toEqual(['gmail-a-example.com']);
    const providerA = mail(engine).registry.get('gmail-a-example.com')!;
    writeVaultToken(token('b'));
    const reloaded = engine.reloadGoogle();
    expect(mail(engine).registry.get('gmail-a-example.com'), 'detached synchronously by the reload').toBeNull();
    await reloaded;
    await vi.waitFor(() => { expect(googleProviders(engine)).toEqual(['gmail-b-example.com']); });
    expect(googleRows(engine)).toEqual(['gmail-b-example.com']);
    await expect(providerA.send({ to: [{ address: 'x@example.com' }], subject: 's', text: 't' })).rejects.toMatchObject({ code: 'connection_failed', message: expect.stringContaining('Provider closed') });
  });

  it('a refresh that gains or loses the Gmail scope attaches or detaches', async () => {
    const engine = await boot({ managed: true, token: token('a', { scopes: [CAL] }) });
    expect(googleProviders(engine)).toEqual([]);
    const google = engine.getGoogleAuth()!;
    // The instance re-reads the vault (no event, and `reconfigure` queues no sync), so it holds the
    // wider scope set as a scope-change refresh leaves it; then the refresh is announced.
    writeVaultToken(token('a'));
    google.reconfigure({ scopes: undefined, serviceAccountKeyPath: undefined });
    fireTokenChange(engine, { reason: 'refresh', tokenData: { scopes: [READ, SEND], expires_at: Date.now() + 3_600_000 } });
    await vi.waitFor(() => { expect(googleProviders(engine)).toEqual(['gmail-a-example.com']); });
    writeVaultToken(token('a', { scopes: [CAL] }));
    google.reconfigure({ scopes: undefined, serviceAccountKeyPath: undefined });
    fireTokenChange(engine, { reason: 'refresh', tokenData: { scopes: [CAL], expires_at: Date.now() + 3_600_000 } });
    await settled(engine);
    expect(googleProviders(engine)).toEqual([]);
  });

  it('the owner\'s removal sticks through a refresh, a reload and a restart; a new consent attaches again', async () => {
    let engine = await boot({ managed: true, token: token('a') });
    expect(googleProviders(engine)).toEqual(['gmail-a-example.com']);
    await mail(engine).removeAccount('gmail-a-example.com');
    expect(mail(engine).stateDb.googleMailboxMark()).toBe('removed');

    fireTokenChange(engine, { reason: 'refresh', tokenData: { scopes: [READ, SEND], expires_at: Date.now() + 3_600_000 } });
    await settled(engine);
    expect(googleProviders(engine), 'a refresh').toEqual([]);

    await engine.reloadGoogle();
    await settled(engine);
    expect(googleProviders(engine), 'a reload').toEqual([]);
    expect(googleRows(engine)).toEqual([]);

    engine = await restart(engine, { managed: true });
    expect(googleRows(engine), 'a restart').toEqual([]);
    expect(googleProviders(engine)).toEqual([]);
    expect(mail(engine).stateDb.googleMailboxMark()).toBe('removed');

    // A new consent clears the mark and attaches.
    await engine.getGoogleAuth()!.setTokens(token('a'));
    await vi.waitFor(() => { expect(googleProviders(engine)).toEqual(['gmail-a-example.com']); });
    expect(mail(engine).stateDb.googleMailboxMark()).toBe('kept');
  });

  it('a disconnect clears the mark', async () => {
    const engine = await boot({ managed: true, token: token('a') });
    await mail(engine).removeAccount('gmail-a-example.com');
    expect(mail(engine).stateDb.googleMailboxMark()).toBe('removed');
    engine.getGoogleAuth()!.disconnect();
    expect(mail(engine).stateDb.googleMailboxMark()).toBe('kept');
  });

  it('a vault token no credential took still counts as held: the removal is recorded and a restart with a pair attaches nothing', async () => {
    // Self-host without a client pair: the vault holds a token the engine builds no credential for.
    let engine = await boot({ token: token('a', { handle: false }) });
    expect(engine.getGoogleAuth()).toBeNull();
    mail(engine).stateDb.upsertAccount({
      id: 'gmail-a-example.com', displayName: 'a@example.com', address: 'a@example.com', preset: 'gmail',
      imap: { host: '', port: 0, secure: true }, smtp: { host: '', port: 0, secure: true },
      authType: 'oauth_google', oauthProviderKey: GOOGLE_OAUTH_TOKENS_KEY, type: 'personal',
    });
    await mail(engine).removeAccount('gmail-a-example.com');
    expect(mail(engine).stateDb.googleMailboxMark()).toBe('removed');
    engine = await restart(engine, { pair: true });
    expect(engine.getGoogleAuth()?.isAuthenticated(), 'the pair takes the token now').toBe(true);
    expect(googleRows(engine)).toEqual([]);
    expect(googleProviders(engine)).toEqual([]);
  });

  it('the boot clears the mark when the vault holds no Google token', async () => {
    let engine = await boot({ managed: true });
    mail(engine).stateDb.setGoogleMailboxRemoved(true);
    engine = await restart(engine, { managed: true });
    expect(mail(engine).stateDb.googleMailboxMark()).toBe('kept');
  });
});
