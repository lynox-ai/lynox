import { describe, it, expect, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { LynoxConfig } from '../types/index.js';
import { Engine } from './engine.js';
import { reloadConfig } from './config.js';
import { SecretVault, VaultKeyMismatchError } from './secret-vault.js';
import { _resetVaultKeySource } from './vault-key-source.js';

/**
 * A vault key that does not open the vault stops `Engine.init` before any other store opens:
 * no history.db or engine.db is created under it. `initSecrets` would refuse the key as well, but
 * only after both stores have opened and written their schema under the foreign key. Fixtures only.
 */
describe('Engine boot — a vault key that does not open the vault', () => {
  const KEY_A = 'vault-key-a-000000000000000000000000';
  const KEY_B = 'vault-key-b-111111111111111111111111';
  let dir: string | undefined;

  afterEach(() => {
    vi.unstubAllEnvs();
    _resetVaultKeySource();
    reloadConfig();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  const prepare = (): string => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-vault-refusal-'));
    vi.stubEnv('LYNOX_DATA_DIR', dir);
    vi.stubEnv('LYNOX_BILLING_TIER', '');
    vi.stubEnv('LYNOX_MANAGED_MODE', '');
    vi.stubEnv('LYNOX_VAULT_KEY_SOURCE', '');
    const v = new SecretVault({ path: join(dir, 'vault.db'), masterKey: KEY_A });
    v.set('PROBE_A', 'alpha');
    v.close();
    return dir;
  };

  it('stops before the stores open, so nothing is written under the foreign key', async () => {
    const d = prepare();
    vi.stubEnv('LYNOX_VAULT_KEY', KEY_B);
    _resetVaultKeySource();
    reloadConfig();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      await expect(new Engine({} as LynoxConfig).init()).rejects.toThrow(VaultKeyMismatchError);
    } finally {
      stderr.mockRestore();
    }
    expect(existsSync(join(d, 'history.db')), 'history.db was not opened').toBe(false);
    expect(existsSync(join(d, 'engine.db')), 'engine.db was not opened').toBe(false);
    // The vault is as it was: its entry opens under its own key, nothing was added under B.
    const a = new SecretVault({ path: join(d, 'vault.db'), masterKey: KEY_A });
    try {
      expect(a.list().map(e => e.name)).toEqual(['PROBE_A']);
      expect(a.get('PROBE_A')).toBe('alpha');
      expect(a.undecryptableCount()).toBe(0);
    } finally {
      a.close();
    }
  });

  it('stops before the stores open when the foreign key comes from vault.key, which the boot reads first', async () => {
    // A self-hosted key lives in <data>/vault.key, not in the environment: the check has to run
    // after the boot has read it, or it sees no key and lets both stores open under the foreign one.
    const d = prepare();
    vi.stubEnv('LYNOX_VAULT_KEY', '');
    writeFileSync(join(d, 'vault.key'), KEY_B + '\n', { mode: 0o600 });
    _resetVaultKeySource();
    reloadConfig();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      await expect(new Engine({} as LynoxConfig).init()).rejects.toThrow(VaultKeyMismatchError);
    } finally {
      stderr.mockRestore();
    }
    expect(existsSync(join(d, 'history.db')), 'history.db was not opened').toBe(false);
    expect(existsSync(join(d, 'engine.db')), 'engine.db was not opened').toBe(false);
  });

  it('CONTROL: under the vault\'s own key the same boot opens the stores', async () => {
    const d = prepare();
    vi.stubEnv('LYNOX_VAULT_KEY', KEY_A);
    _resetVaultKeySource();
    reloadConfig();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const engine = new Engine({} as LynoxConfig);
    try {
      await engine.init();
    } finally {
      stderr.mockRestore();
    }
    await engine.shutdown();
    expect(existsSync(join(d, 'history.db'))).toBe(true);
    expect(existsSync(join(d, 'engine.db'))).toBe(true);
  });

  /**
   * A fresh data directory whose only file is an empty vault created under KEY_A. With `imageLayer`
   * it also holds what the image ships under the data directory, as a named volume starts with it
   * (an empty `memory/`, see FIRST_START_ENTRIES).
   */
  const prepareEmpty = (imageLayer = false): string => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-vault-repin-'));
    vi.stubEnv('LYNOX_DATA_DIR', dir);
    vi.stubEnv('LYNOX_BILLING_TIER', '');
    vi.stubEnv('LYNOX_MANAGED_MODE', '');
    vi.stubEnv('LYNOX_VAULT_KEY_SOURCE', '');
    if (imageLayer) mkdirSync(join(dir, 'memory'));
    new SecretVault({ path: join(dir, 'vault.db'), masterKey: KEY_A }).close();
    return dir;
  };

  // The key a managed instance gets has the control plane's shape (48 random bytes, base64).
  const DELIVERED_KEY = randomBytes(48).toString('base64');
  const firstStarts: ReadonlyArray<{ name: string; key: string; imageLayer: boolean; env: Record<string, string> }> = [
    { name: 'self-hosted', key: KEY_B, imageLayer: false, env: {} },
    {
      name: 'managed, on a named volume that starts with the image layer, the key delivered in the environment as the control plane sets it',
      key: DELIVERED_KEY,
      imageLayer: true,
      env: {
        LYNOX_BILLING_TIER: 'managed', LYNOX_VAULT_KEY_SOURCE: 'env', LYNOX_MANAGED_INSTANCE_ID: 'inst-first-start',
        LYNOX_MANAGED_CONTROL_PLANE_URL: 'http://127.0.0.1:9', LYNOX_HTTP_SECRET: 'h'.repeat(64),
      },
    },
  ];

  it.each(firstStarts)('$name: a first start whose empty vault another key created goes on under the new key and pins the vault to it', async ({ key, imageLayer, env }) => {
    // The pin happens only when the directory holds nothing but first-start files when the check
    // runs (FIRST_START_ENTRIES). That this start goes on shows the engine wrote nothing else there
    // before the check, on this path; a store opened earlier would refuse the pin and stop it.
    const d = prepareEmpty(imageLayer);
    vi.stubEnv('LYNOX_VAULT_KEY', key);
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    _resetVaultKeySource();
    reloadConfig();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const engine = new Engine({} as LynoxConfig);
    try {
      await engine.init();
    } finally {
      stderr.mockRestore();
    }
    await engine.shutdown();
    expect(existsSync(join(d, 'engine.db'))).toBe(true);
    expect(() => new SecretVault({ path: join(d, 'vault.db'), masterKey: KEY_A }), 'pinned to the new key').toThrow(VaultKeyMismatchError);
    new SecretVault({ path: join(d, 'vault.db'), masterKey: key }).close();
  });

  it('a start whose empty vault another key created stops while engine.db is beside it, and adds no store', async () => {
    const d = prepareEmpty();
    writeFileSync(join(d, 'engine.db'), '');
    vi.stubEnv('LYNOX_VAULT_KEY', KEY_B);
    _resetVaultKeySource();
    reloadConfig();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      await expect(new Engine({} as LynoxConfig).init()).rejects.toThrow(VaultKeyMismatchError);
    } finally {
      stderr.mockRestore();
    }
    expect(existsSync(join(d, 'history.db')), 'history.db was not opened').toBe(false);
    expect(statSync(join(d, 'engine.db')).size, 'engine.db untouched').toBe(0);
    new SecretVault({ path: join(d, 'vault.db'), masterKey: KEY_A }).close();
  });
});
