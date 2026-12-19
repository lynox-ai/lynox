import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { initSecrets, runsOnManagedBraveKey, braveKeySource, braveSearchKey, resolveBraveKey } from './engine-init.js';
import type { OwnerBraveKey } from './engine-init.js';
import Database from 'better-sqlite3';
import { SecretVault } from './secret-vault.js';
import type { LynoxUserConfig } from '../types/index.js';

/** The search boot reads the Brave key from the environment; a key stored in the vault is synced there. */
describe('initSecrets — Brave Search key from the vault', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-brave-key-'));
    vi.stubEnv('LYNOX_DATA_DIR', dir);
    vi.stubEnv('LYNOX_VAULT_KEY', 'test-vault-key-for-brave-000000000');
    vi.stubEnv('BRAVE_SEARCH_API_KEY', '');
    vi.stubEnv('LYNOX_MANAGED_BRAVE_SEARCH_API_KEY', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function store(value: string): void {
    const vault = new SecretVault();
    vault.set('BRAVE_SEARCH_API_KEY', value);
    vault.close();
  }

  it('copies the vault key into the environment when the environment sets none', () => {
    store('BSA-vault-key');
    initSecrets({} as LynoxUserConfig);
    expect(process.env['BRAVE_SEARCH_API_KEY']).toBe('BSA-vault-key');
  });

  it('keeps the environment key when both are set', () => {
    store('BSA-vault-key');
    vi.stubEnv('BRAVE_SEARCH_API_KEY', 'BSA-env-key');
    initSecrets({} as LynoxUserConfig);
    expect(process.env['BRAVE_SEARCH_API_KEY']).toBe('BSA-env-key');
  });

  it('leaves the environment empty without a vault key', () => {
    initSecrets({} as LynoxUserConfig);
    expect(process.env['BRAVE_SEARCH_API_KEY']).toBe('');
  });
});

/** lynox's own key, emitted by the control plane on a managed instance: the last choice. */
describe('initSecrets — lynox\'s managed Brave key', () => {
  const MANAGED = 'BSA-managed-lynox-key-0001';
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-brave-managed-'));
    vi.stubEnv('LYNOX_DATA_DIR', dir);
    vi.stubEnv('LYNOX_VAULT_KEY', 'test-vault-key-for-brave-000000000');
    vi.stubEnv('BRAVE_SEARCH_API_KEY', '');
    vi.stubEnv('LYNOX_MANAGED_BRAVE_SEARCH_API_KEY', MANAGED);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function store(value: string): void {
    const vault = new SecretVault();
    vault.set('BRAVE_SEARCH_API_KEY', value);
    vault.close();
  }

  const env = (): string | undefined => process.env['BRAVE_SEARCH_API_KEY'] || undefined;

  it('runs on the managed key when neither the environment nor the vault holds one, without writing it to the environment', () => {
    initSecrets({} as LynoxUserConfig);
    expect(braveSearchKey()).toBe(MANAGED);
    expect(env()).toBeUndefined();
    expect(runsOnManagedBraveKey()).toBe(true);
    expect(braveKeySource()).toBe('managed');
  });

  it('does not stand in for an owner\'s key it cannot read: a vault that does not open', () => {
    // A directory where the vault file belongs: the vault cannot open, and the start goes on without it.
    mkdirSync(join(dir, 'vault.db'));
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { vault } = initSecrets({} as LynoxUserConfig);
    expect(vault).toBeNull();
    expect(braveSearchKey()).toBeUndefined();
    expect(runsOnManagedBraveKey()).toBe(false);
    expect(braveKeySource()).toBeNull();
    expect(write.mock.calls.map((c) => String(c[0]))).toContain('[lynox] the stored search key could not be read; web search runs without Brave\n');
  });

  function spoilOwnerKey(): void {
    const db = new Database(join(dir, 'vault.db'));
    db.prepare("UPDATE vault_secrets SET auth_tag = ? WHERE name = 'BRAVE_SEARCH_API_KEY'").run(Buffer.alloc(16));
    db.close();
  }

  it('does not stand in for an owner\'s key it cannot read: an entry that does not decrypt', () => {
    store('BSA-owner-own-key');
    spoilOwnerKey();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    initSecrets({} as LynoxUserConfig);
    expect(braveSearchKey()).toBeUndefined();
    expect(braveKeySource()).toBeNull();
  });

  it('never shadows the owner\'s own key in the vault', () => {
    store('BSA-owner-own-key');
    initSecrets({} as LynoxUserConfig);
    expect(braveSearchKey()).toBe('BSA-owner-own-key');
    expect(env()).toBe('BSA-owner-own-key');
    expect(runsOnManagedBraveKey()).toBe(false);
    expect(braveKeySource()).toBe('vault');
  });

  it('masks lynox\'s key in any text the store masks, also once the environment no longer holds it', () => {
    const { store: secrets } = initSecrets({} as LynoxUserConfig);
    expect(secrets).not.toBeNull();
    // The registry row masks the value while it is in the environment; the start holds it on its own as well.
    vi.stubEnv('LYNOX_MANAGED_BRAVE_SEARCH_API_KEY', '');
    const text = `token=${MANAGED}`;
    expect(secrets!.maskSecrets(text)).not.toContain(MANAGED);
    expect(secrets!.maskAll(text)).not.toContain(MANAGED);
    expect(secrets!.containsSecret(text)).toBe(true);
  });

  it('never shadows an operator\'s key in the environment, also over an owner\'s key it cannot read', () => {
    store('BSA-owner-own-key');
    vi.stubEnv('BRAVE_SEARCH_API_KEY', 'BSA-operator-env-key');
    initSecrets({} as LynoxUserConfig);
    expect(braveSearchKey()).toBe('BSA-operator-env-key');
    expect(braveKeySource()).toBe('env');
    spoilOwnerKey();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    initSecrets({} as LynoxUserConfig);
    expect(braveSearchKey()).toBe('BSA-operator-env-key');
    expect(env()).toBe('BSA-operator-env-key');
    expect(braveKeySource()).toBe('env');
  });

  describe('a second start in the same process decides afresh', () => {
    it('the owner\'s key replaces the managed key of an earlier start', () => {
      initSecrets({} as LynoxUserConfig);
      store('BSA-owner-own-key');
      initSecrets({} as LynoxUserConfig);
      expect(braveSearchKey()).toBe('BSA-owner-own-key');
      expect(braveKeySource()).toBe('vault');
    });

    it('an owner\'s key that no longer decrypts takes the managed key of an earlier start away', () => {
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      initSecrets({} as LynoxUserConfig);
      expect(braveKeySource()).toBe('managed');
      store('BSA-owner-own-key');
      spoilOwnerKey();
      initSecrets({} as LynoxUserConfig);
      expect(braveSearchKey()).toBeUndefined();
      expect(runsOnManagedBraveKey()).toBe(false);
      expect(braveKeySource()).toBeNull();
    });

    it('a vault that no longer opens takes the managed key of an earlier start away', () => {
      initSecrets({} as LynoxUserConfig);
      expect(braveKeySource()).toBe('managed');
      rmSync(join(dir, 'vault.db'), { force: true });
      mkdirSync(join(dir, 'vault.db'));
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      initSecrets({} as LynoxUserConfig);
      expect(braveSearchKey()).toBeUndefined();
      expect(braveKeySource()).toBeNull();
    });

    it('an owner\'s key copied by an earlier start is not read as an operator\'s once it is deleted', () => {
      store('BSA-owner-own-key');
      initSecrets({} as LynoxUserConfig);
      expect(env()).toBe('BSA-owner-own-key');
      const vault = new SecretVault();
      vault.delete('BRAVE_SEARCH_API_KEY');
      vault.close();
      initSecrets({} as LynoxUserConfig);
      expect(braveSearchKey()).toBe(MANAGED);
      expect(braveKeySource()).toBe('managed');
      expect(env()).toBeUndefined();
    });
  });

  it('masks the managed key in what goes to the model, even when the owner\'s key is in use', () => {
    store('BSA-owner-own-key');
    const { store: secrets } = initSecrets({} as LynoxUserConfig);
    expect(secrets?.maskSecrets(`token ${MANAGED} end`)).not.toContain(MANAGED);
  });

  it('does nothing without a managed key', () => {
    vi.stubEnv('LYNOX_MANAGED_BRAVE_SEARCH_API_KEY', '');
    initSecrets({} as LynoxUserConfig);
    expect(braveSearchKey()).toBeUndefined();
    expect(runsOnManagedBraveKey()).toBe(false);
    expect(braveKeySource()).toBeNull();
  });
});

describe('resolveBraveKey — which Brave key search runs on', () => {
  const owners: Array<[string, OwnerBraveKey]> = [
    ['owner ok', { state: 'ok', key: 'owner' }],
    ['owner missing', { state: 'missing' }],
    ['owner unreadable', { state: 'unreadable' }],
  ];
  const cases: Array<[string | undefined, OwnerBraveKey, string | undefined, string | null]> = [];
  for (const operator of ['operator', undefined]) {
    for (const [, owner] of owners) {
      for (const managed of ['managed', undefined]) {
        const expected = operator ?? (owner.state === 'ok' ? owner.key : owner.state === 'unreadable' ? null : managed ?? null);
        cases.push([operator, owner, managed, expected]);
      }
    }
  }
  it.each(cases)('operator %s, owner %o, managed %s → %s', (operatorEnv, owner, managed, expected) => {
    expect(resolveBraveKey({ operatorEnv, owner, managed })?.key ?? null).toBe(expected);
  });

  it('names the source of the key it picks', () => {
    expect(resolveBraveKey({ operatorEnv: 'k', owner: { state: 'ok', key: 'o' }, managed: 'm' })?.source).toBe('env');
    expect(resolveBraveKey({ operatorEnv: undefined, owner: { state: 'ok', key: 'o' }, managed: 'm' })?.source).toBe('vault');
    expect(resolveBraveKey({ operatorEnv: undefined, owner: { state: 'missing' }, managed: 'm' })?.source).toBe('managed');
  });
});
