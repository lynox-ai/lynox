import { describe, it, expect, afterEach, beforeAll, afterAll, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { SecretVault } from './secret-vault.js';
import { MigrationExporter } from './migration-export.js';
import { MigrationImporter } from './migration-import.js';
import { generateEphemeralKeypair, serializePublicKey, deserializePublicKey, deriveTransferKey } from './migration-crypto.js';
import { GOOGLE_OAUTH_TOKENS_KEY } from '../integrations/google/vault-keys.js';
import { MailStateDb } from '../integrations/mail/state.js';
import { MailContext } from '../integrations/mail/context.js';
import { installPinnedFetchBridge, dnsLookupStub } from '../../tests/helpers/pinned-fetch-bridge.js';

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn(async () => dnsLookupStub()) },
}));

// The mail state is not migrated, so the owner's removal of the Google mailbox travels with the
// Google token it belongs to: the import sets the target's mark to the source's value. A bundle
// from an older source carries no value and leaves the target's mark as it is.

const VAULT_KEY = 'mailbox-mark-migration-test-key-2026';
const DBS = ['engine.db', 'history.db', 'datastore.db', 'agent-memory.db'] as const;
const TOKEN = JSON.stringify({ access_token: 'ya29.access', refresh_token: 'refresh-token-0000', expires_at: Date.now() + 3_600_000, scopes: ['https://www.googleapis.com/auth/gmail.readonly'] });

describe('migration — the removal of the Google mailbox travels with the Google token', { timeout: 30_000 }, () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
  let restoreBridge: (() => void) | undefined;
  beforeAll(() => { restoreBridge = installPinnedFetchBridge(); });
  afterAll(() => { restoreBridge?.(); });

  function tmp(): string {
    const d = mkdtempSync(join(tmpdir(), 'lynox-mailbox-mark-'));
    dirs.push(d);
    return d;
  }

  function seed(dir: string, opts: { token: boolean; mark: boolean | null }): void {
    new EngineDb(join(dir, 'engine.db'), VAULT_KEY).close();
    for (const db of DBS) new Database(join(dir, db)).close();
    const vault = new SecretVault({ path: join(dir, 'vault.db'), masterKey: VAULT_KEY });
    try {
      vault.set('SOME_NOTE', 'kept');
      if (opts.token) vault.set(GOOGLE_OAUTH_TOKENS_KEY, TOKEN, 'any');
    } finally { vault.close(); }
    if (opts.mark !== null) {
      const state = new MailStateDb({ path: join(dir, 'mail-state.db') });
      try { state.setGoogleMailboxRemoved(opts.mark); } finally { state.close(); }
    }
  }

  function markOf(dir: string): boolean {
    if (!existsSync(join(dir, 'mail-state.db'))) return false;
    const state = new MailStateDb({ path: join(dir, 'mail-state.db') });
    try { return state.googleMailboxMark() === 'removed'; } finally { state.close(); }
  }

  /** Export `src`, import into `dst`; `edit` may rewrite the decoded secrets before the restore. */
  function migrate(src: string, dst: string, edit?: (secrets: Array<Record<string, unknown>>) => Array<Record<string, unknown>>): void {
    const importer = new MigrationImporter({ lynoxDir: dst, vaultKey: VAULT_KEY });
    const handshake = importer.startHandshake('c'.repeat(64));
    const keypair = generateEphemeralKeypair();
    const key = deriveTransferKey(keypair.privateKey, deserializePublicKey(handshake.serverPubKey), Buffer.from(handshake.challengeNonce, 'hex'));
    importer.completeHandshake(serializePublicKey(keypair.publicKey));
    const { manifest, chunks } = new MigrationExporter({ lynoxDir: src, vaultKey: VAULT_KEY }).export(key);
    importer.setManifest(manifest);
    for (const chunk of chunks) importer.receiveChunk(chunk);
    if (edit) {
      const meta = manifest.chunks.find((c) => c.name === 'vault_secrets')!;
      const received = (importer as unknown as { session: { receivedChunks: Map<number, Buffer> } }).session.receivedChunks;
      const buf = received.get(meta.seq)!;
      const json = JSON.stringify(edit(JSON.parse(buf.toString('utf-8').trim()) as Array<Record<string, unknown>>));
      expect(Buffer.byteLength(json), 'fixture: the rewritten secrets fit the chunk').toBeLessThanOrEqual(buf.length);
      buf.fill(0x20).write(json);
    }
    importer.restore();
  }

  it('the export carries the source\'s mark on the Google token only', () => {
    const src = tmp(); const dst = tmp();
    seed(src, { token: true, mark: true });
    seed(dst, { token: false, mark: null });
    let seen: Array<Record<string, unknown>> = [];
    migrate(src, dst, (secrets) => { seen = secrets; return secrets; });
    expect(seen.find((s) => s['name'] === GOOGLE_OAUTH_TOKENS_KEY)?.['googleMailboxRemoved']).toBe(true);
    expect(seen.find((s) => s['name'] === 'SOME_NOTE')).not.toHaveProperty('googleMailboxRemoved');
  });

  it('a source with the mark: the target holds it after the import, and its boot attaches nothing', async () => {
    const src = tmp(); const dst = tmp();
    seed(src, { token: true, mark: true });
    seed(dst, { token: false, mark: null });
    migrate(src, dst);
    expect(markOf(dst)).toBe(true);

    let tokenCalls = 0;
    const google = {
      isAuthenticated: () => true,
      hasScope: () => true,
      hasUserScope: () => true,
      getAccessToken: async () => { tokenCalls++; return 'ya29.access'; },
    };
    const state = new MailStateDb({ path: join(dst, 'mail-state.db') });
    const ctx = new MailContext(state, new SecretVault({ path: join(dst, 'vault.db'), masterKey: VAULT_KEY }), undefined, {}, google as never);
    try {
      await ctx.init();
      expect(state.listAccounts()).toEqual([]);
      expect(tokenCalls, 'the boot migration did not even look up the profile').toBe(0);
    } finally {
      await ctx.close();
      state.close();
    }
  });

  it('a source without the mark clears the target\'s mark', () => {
    const src = tmp(); const dst = tmp();
    seed(src, { token: true, mark: null });
    seed(dst, { token: true, mark: true });
    migrate(src, dst);
    expect(markOf(dst)).toBe(false);
  });

  // One import per test: a finished import holds the process's restore lock on its data dir.
  it.each([true, false])('a bundle from an older source, without the field, leaves the target\'s mark as it is (target mark %s)', (before) => {
    const src = tmp(); const dst = tmp();
    seed(src, { token: true, mark: !before });
    seed(dst, { token: true, mark: before });
    migrate(src, dst, (secrets) => secrets.map(({ googleMailboxRemoved: _dropped, ...rest }) => rest));
    expect(markOf(dst)).toBe(before);
  });

  it('a mark that is not a boolean is refused before anything is restored', () => {
    const src = tmp(); const dst = tmp();
    seed(src, { token: true, mark: true });
    seed(dst, { token: false, mark: null });
    expect(() => migrate(src, dst, (secrets) => secrets.filter((s) => s['name'] === GOOGLE_OAUTH_TOKENS_KEY).map((s) => ({ ...s, googleMailboxRemoved: 'yes' }))))
      .toThrow(/the secrets in the bundle is malformed/);
    expect(markOf(dst)).toBe(false);
    // Nothing of the bundle reached the target's vault: no Google token, and its own entry as it was.
    const vault = new SecretVault({ path: join(dst, 'vault.db'), masterKey: VAULT_KEY });
    try {
      expect(vault.get(GOOGLE_OAUTH_TOKENS_KEY)).toBeNull();
      expect(vault.get('SOME_NOTE')).toBe('kept');
    } finally { vault.close(); }
  });

  it('a source whose mail state cannot be read exports no mark, and the import leaves the target\'s mark as it is', () => {
    const src = tmp(); const dst = tmp();
    seed(src, { token: true, mark: null });
    writeFileSync(join(src, 'mail-state.db'), 'not a database, just bytes of the wrong kind');
    seed(dst, { token: false, mark: true });
    let seen: Array<Record<string, unknown>> = [];
    migrate(src, dst, (secrets) => { seen = secrets; return secrets; });
    expect(seen.find((s) => s['name'] === GOOGLE_OAUTH_TOKENS_KEY)).toBeDefined();
    expect(seen.find((s) => s['name'] === GOOGLE_OAUTH_TOKENS_KEY)).not.toHaveProperty('googleMailboxRemoved');
    expect(markOf(dst)).toBe(true);
  });

  // ── Import, then boot: the target's own Google row goes through the same attach door ──

  const OLD_ROW = {
    id: 'gmail-old-example.com', displayName: 'old@example.com', address: 'old@example.com', preset: 'gmail' as const,
    imap: { host: '', port: 0, secure: true }, smtp: { host: '', port: 0, secure: true },
    authType: 'oauth_google' as const, oauthProviderKey: GOOGLE_OAUTH_TOKENS_KEY, type: 'personal' as const,
  };

  /** Boot a mail context on `dir` whose Gmail profile answers `address`; `onProfile` runs before the answer. */
  async function bootOn(dir: string, address: string, onProfile?: (ctx: MailContext) => void): Promise<{ providers: string[]; rows: string[] }> {
    const realFetch = globalThis.fetch;
    let ctx: MailContext | undefined;
    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith('/profile')) {
        if (ctx) onProfile?.(ctx);
        return new Response(JSON.stringify({ emailAddress: address }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ messages: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;
    const google = { isAuthenticated: () => true, hasScope: () => true, hasUserScope: () => true, getAccessToken: async () => 'ya29.access' };
    const state = new MailStateDb({ path: join(dir, 'mail-state.db') });
    ctx = new MailContext(state, new SecretVault({ path: join(dir, 'vault.db'), masterKey: VAULT_KEY }), undefined, {}, google as never);
    try {
      await ctx.init();
      const c = ctx;
      return {
        providers: c.registry.list().filter((id) => c.registry.get(id)?.authType === 'oauth_google'),
        rows: state.listAccounts().filter((a) => a.authType === 'oauth_google').map((a) => a.id),
      };
    } finally {
      await ctx.close();
      state.close();
      globalThis.fetch = realFetch;
    }
  }

  it('import-then-boot: the target\'s own Google row is not attached once the import set the mark', async () => {
    const src = tmp(); const dst = tmp();
    seed(src, { token: true, mark: true });
    seed(dst, { token: false, mark: null });
    const state = new MailStateDb({ path: join(dst, 'mail-state.db') });
    try { state.upsertAccount(OLD_ROW); } finally { state.close(); }
    migrate(src, dst);
    const booted = await bootOn(dst, 'new@example.com');
    expect(booted.providers).toEqual([]);
  });

  it('import-then-boot: the target\'s own row of another address is replaced, and a grant during the lookup attaches nothing', async () => {
    const src = tmp(); const dst = tmp();
    seed(src, { token: true, mark: false });
    seed(dst, { token: false, mark: null });
    const state = new MailStateDb({ path: join(dst, 'mail-state.db') });
    try { state.upsertAccount(OLD_ROW); } finally { state.close(); }
    migrate(src, dst);
    // The control: without a grant, the row of the imported credential's address is attached, never the old one.
    const control = tmp();
    seed(control, { token: false, mark: null });
    const controlState = new MailStateDb({ path: join(control, 'mail-state.db') });
    try { controlState.upsertAccount(OLD_ROW); } finally { controlState.close(); }
    expect(await bootOn(control, 'new@example.com')).toEqual({ providers: ['gmail-new-example.com'], rows: ['gmail-new-example.com'] });
    // A grant while the boot looks up the profile: the generation moved, so nothing is attached,
    // and the row this boot inserted is gone again.
    const booted = await bootOn(dst, 'new@example.com', (ctx) => { ctx.detachGoogle(); });
    expect(booted.providers).toEqual([]);
    expect(booted.rows).toEqual([]);
  });
});
