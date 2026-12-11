import { describe, it, expect, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LynoxConfig } from '../types/index.js';
import { Engine } from './engine.js';
import { reloadConfig } from './config.js';
import { SecretVault, VaultKeyMismatchError, vaultKeyMismatchText } from './secret-vault.js';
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

  it('a lived-in instance with secrets and its stores beside the vault stops under a foreign key with the standard refusal, and its stores stay as they were', async () => {
    // The common wrong-key case: the vault holds secrets, and history.db and engine.db were
    // written under its key. The refusal must say what it always says: that the secrets cannot be
    // recovered without the key. It never says the vault holds no secrets.
    const d = prepare();
    vi.stubEnv('LYNOX_VAULT_KEY', KEY_A);
    _resetVaultKeySource();
    reloadConfig();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const lived = new Engine({} as LynoxConfig);
      await lived.init();
      await lived.shutdown();
      // Both stores run in WAL mode: a write on the refused boot would land in -wal, not in the
      // main file, so every file of each store is part of the snapshot, present or not.
      const files = ['history.db', 'engine.db'].flatMap(store => ['', '-wal', '-shm'].map(suffix => `${store}${suffix}`));
      const snapshot = (): Array<{ name: string; size: number | null; mtimeMs: number | null }> => files.map(name => {
        const path = join(d, name);
        if (!existsSync(path)) return { name, size: null, mtimeMs: null };
        const st = statSync(path);
        return { name, size: st.size, mtimeMs: st.mtimeMs };
      });
      const stores = snapshot();
      expect(stores.filter(f => f.name.endsWith('.db')).every(f => f.size !== null), 'the lived-in boot wrote both stores').toBe(true);
      vi.stubEnv('LYNOX_VAULT_KEY', KEY_B);
      _resetVaultKeySource();
      reloadConfig();
      let thrown: unknown;
      try { await new Engine({} as LynoxConfig).init(); } catch (err) { thrown = err; }
      expect(thrown).toBeInstanceOf(VaultKeyMismatchError);
      expect((thrown as Error).message).toBe(vaultKeyMismatchText(d));
      expect((thrown as Error).message).not.toContain('holds no secrets');
      expect(snapshot(), 'no file of either store was written or created').toEqual(stores);
    } finally {
      stderr.mockRestore();
    }
    const a = new SecretVault({ path: join(d, 'vault.db'), masterKey: KEY_A });
    try {
      expect(a.get('PROBE_A')).toBe('alpha');
    } finally {
      a.close();
    }
  }, 60_000);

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
});
