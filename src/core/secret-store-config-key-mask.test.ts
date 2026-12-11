import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

vi.mock('./observability.js', () => ({
  channels: {
    secretAccess: { publish: vi.fn() },
  },
}));

import { SecretStore } from './secret-store.js';
import { SecretVault } from './secret-vault.js';

/**
 * On an Anthropic base the config's `api_key` is listed under the Anthropic name. When that name
 * is already filled (from the vault or the environment) with another value, the move into the
 * vault skips the config key and it stays in config.json. The store still masks it, and it is
 * not listed under any name. A value too short to be a key is not masked. Placeholders only.
 */
describe('SecretStore — a config key the Anthropic name already holds another value for is still masked', () => {
  const VAULT_KEY = 'vault-config-key-mask-test-0000000000';
  const STORED = 'placeholder-stored-anthropic-value-0000';
  const SKIPPED = 'placeholder-skipped-config-value-1111';
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-config-key-mask-'));
    vi.stubEnv('ANTHROPIC_API_KEY', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  function vaultWith(value: string): SecretVault {
    const vault = new SecretVault({ path: join(dir, 'vault.db'), masterKey: VAULT_KEY });
    vault.set('ANTHROPIC_API_KEY', value);
    return vault;
  }

  it('masks both the stored value and the skipped config value', () => {
    const vault = vaultWith(STORED);
    try {
      const store = new SecretStore({ provider: 'anthropic', api_key: SKIPPED }, vault);
      const out = store.maskSecrets(`a ${STORED} b ${SKIPPED} c`);
      expect(out).not.toContain(STORED);
      expect(out).not.toContain(SKIPPED);
      expect(store.containsSecret(`x ${SKIPPED} y`)).toBe(true);
    } finally {
      vault.close();
    }
  });

  it('keeps the stored value under the Anthropic name and lists nothing new', () => {
    const vault = vaultWith(STORED);
    try {
      const store = new SecretStore({ provider: 'anthropic', api_key: SKIPPED }, vault);
      expect(store.listAgentVisibleNames()).toEqual(['ANTHROPIC_API_KEY']);
      expect(store.getMasked('ANTHROPIC_API_KEY')).toBe(new SecretStore(undefined, vault).getMasked('ANTHROPIC_API_KEY'));
      expect(store.getMasked('ANTHROPIC_API_KEY')).not.toBe(new SecretStore({ provider: 'anthropic', api_key: SKIPPED }).getMasked('ANTHROPIC_API_KEY'));
    } finally {
      vault.close();
    }
  });

  it('masks the config value when the environment holds another Anthropic key', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', STORED);
    const store = new SecretStore({ provider: 'anthropic', api_key: SKIPPED });
    expect(store.maskSecrets(`a ${SKIPPED} b`)).not.toContain(SKIPPED);
  });

  it('does not mask a config value too short to be a key', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', STORED);
    const store = new SecretStore({ provider: 'anthropic', api_key: 'none' });
    expect(store.maskSecrets('none of it')).toBe('none of it');
  });

  it('CONTROL: without a stored value the config key is listed under the Anthropic name, as before', () => {
    const store = new SecretStore({ provider: 'anthropic', api_key: SKIPPED });
    expect(store.listAgentVisibleNames()).toContain('ANTHROPIC_API_KEY');
    expect(store.maskSecrets(`a ${SKIPPED} b`)).not.toContain(SKIPPED);
  });
});
