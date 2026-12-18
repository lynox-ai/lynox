import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { initSecrets, runsOnManagedBraveKey, braveKeySource } from './engine-init.js';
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

  it('runs on the managed key when neither the environment nor the vault holds one', () => {
    initSecrets({} as LynoxUserConfig);
    expect(process.env['BRAVE_SEARCH_API_KEY']).toBe(MANAGED);
    expect(runsOnManagedBraveKey()).toBe(true);
    expect(braveKeySource()).toBe('managed');
  });

  it('does not stand in for an owner\'s key it cannot read: a vault that does not open', () => {
    // A directory where the vault file belongs: the vault cannot open, and the start goes on without it.
    mkdirSync(join(dir, 'vault.db'));
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const { vault } = initSecrets({} as LynoxUserConfig);
    expect(vault).toBeNull();
    expect(process.env['BRAVE_SEARCH_API_KEY']).toBe('');
    expect(runsOnManagedBraveKey()).toBe(false);
    expect(braveKeySource()).toBeNull();
    expect(write.mock.calls.map((c) => String(c[0]))).toContain('[lynox] the stored search key could not be read; web search runs without Brave\n');
  });

  it('does not stand in for an owner\'s key it cannot read: an entry that does not decrypt', () => {
    store('BSA-owner-own-key');
    const db = new Database(join(dir, 'vault.db'));
    db.prepare("UPDATE vault_secrets SET auth_tag = ? WHERE name = 'BRAVE_SEARCH_API_KEY'").run(Buffer.alloc(16));
    db.close();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    initSecrets({} as LynoxUserConfig);
    expect(process.env['BRAVE_SEARCH_API_KEY']).toBe('');
    expect(braveKeySource()).toBeNull();
  });

  it('never shadows the owner\'s own key in the vault', () => {
    store('BSA-owner-own-key');
    initSecrets({} as LynoxUserConfig);
    expect(process.env['BRAVE_SEARCH_API_KEY']).toBe('BSA-owner-own-key');
    expect(runsOnManagedBraveKey()).toBe(false);
    expect(braveKeySource()).toBe('vault');
  });

  it('never shadows an operator\'s key in the environment', () => {
    store('BSA-owner-own-key');
    vi.stubEnv('BRAVE_SEARCH_API_KEY', 'BSA-operator-env-key');
    initSecrets({} as LynoxUserConfig);
    expect(process.env['BRAVE_SEARCH_API_KEY']).toBe('BSA-operator-env-key');
    expect(runsOnManagedBraveKey()).toBe(false);
    expect(braveKeySource()).toBe('env');
  });

  it('lets the owner\'s key replace the managed key an earlier start in this process copied', () => {
    initSecrets({} as LynoxUserConfig);
    expect(process.env['BRAVE_SEARCH_API_KEY']).toBe(MANAGED);
    store('BSA-owner-own-key');
    initSecrets({} as LynoxUserConfig);
    expect(process.env['BRAVE_SEARCH_API_KEY']).toBe('BSA-owner-own-key');
  });

  it('masks the managed key in what goes to the model, even when the owner\'s key is in use', () => {
    store('BSA-owner-own-key');
    const { store: secrets } = initSecrets({} as LynoxUserConfig);
    expect(secrets?.maskSecrets(`token ${MANAGED} end`)).not.toContain(MANAGED);
  });

  it('does nothing without a managed key', () => {
    vi.stubEnv('LYNOX_MANAGED_BRAVE_SEARCH_API_KEY', '');
    initSecrets({} as LynoxUserConfig);
    expect(process.env['BRAVE_SEARCH_API_KEY']).toBe('');
    expect(runsOnManagedBraveKey()).toBe(false);
    expect(braveKeySource()).toBeNull();
  });
});
