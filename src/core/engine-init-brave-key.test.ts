import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { initSecrets } from './engine-init.js';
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
