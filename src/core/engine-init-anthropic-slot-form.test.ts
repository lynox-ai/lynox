import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { initSecrets } from './engine-init.js';
import { SecretVault, getVaultDbPath } from './secret-vault.js';
import { getLynoxDir, hasApiKey } from './config.js';
import { resolveProviderApiKey } from './llm/provider-keys.js';
import { ANTHROPIC_KEY_PREFIX } from './llm/anthropic-key-shape.js';
import type { LynoxUserConfig } from '../types/index.js';

/**
 * An older boot could store another provider's key under the Anthropic name in the vault. Such a
 * value is not sent to api.anthropic.com: it counts as missing there, it is not mirrored into the
 * config's `api_key`, and the instance does not report an Anthropic key. The vault entry itself
 * stays as it was. For a destination other than api.anthropic.com the form of the value does not
 * count. Placeholders only; no real key form beyond the shared prefix.
 */
describe('initSecrets — a value of another form under the Anthropic name is not sent to Anthropic', () => {
  const VAULT_KEY = 'vault-key-slot-form-00000000000000000000';
  const FOREIGN = 'placeholder-foreign-provider-key-0000000000';
  const ANTHROPIC_SHAPED = `${ANTHROPIC_KEY_PREFIX}${'A'.repeat(40)}`;
  const PROXY = 'https://llm-proxy.example.com';
  let dir: string;
  let stderr: string[];

  function seedVault(value: string): void {
    const v = new SecretVault({ path: getVaultDbPath(), masterKey: VAULT_KEY });
    try {
      v.set('ANTHROPIC_API_KEY', value);
    } finally {
      v.close();
    }
  }

  function vaultAnthropicKey(): string | null {
    const v = new SecretVault({ path: getVaultDbPath(), masterKey: VAULT_KEY });
    try {
      return v.get('ANTHROPIC_API_KEY');
    } finally {
      v.close();
    }
  }

  interface Booted {
    userConfig: LynoxUserConfig;
    /** The key a call on the Anthropic wire to `target` would be handed after this boot. */
    keyFor: (target: string | undefined) => string | undefined;
  }

  function boot(config: LynoxUserConfig): Booted {
    writeFileSync(join(getLynoxDir(), 'config.json'), JSON.stringify(config));
    const userConfig: LynoxUserConfig = { ...config };
    const result = initSecrets(userConfig);
    result.vault?.close();
    return {
      userConfig,
      keyFor: (target) => resolveProviderApiKey({ provider: 'anthropic', apiBaseURL: target, secretStore: result.store, userConfig }),
    };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-anthropic-slot-form-'));
    vi.stubEnv('LYNOX_DATA_DIR', dir);
    vi.stubEnv('LYNOX_VAULT_KEY', VAULT_KEY);
    vi.stubEnv('LYNOX_BILLING_TIER', '');
    vi.stubEnv('LYNOX_MANAGED_MODE', '');
    vi.stubEnv('LYNOX_LLM_PROVIDER', '');
    vi.stubEnv('LYNOX_API_BASE_URL', '');
    vi.stubEnv('ANTHROPIC_BASE_URL', '');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('MISTRAL_API_KEY', '');
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('GOOGLE_CLIENT_ID', '');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', '');
    stderr = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('on an OpenAI-compatible base keeps the entry stored and sends it to no Anthropic slot', () => {
    seedVault(FOREIGN);
    const { keyFor } = boot({ provider: 'openai', api_base_url: 'https://api.groq.com/openai/v1' });

    expect(keyFor(undefined)).toBeUndefined();
    expect(keyFor('https://api.anthropic.com')).toBeUndefined();
    expect(vaultAnthropicKey()).toBe(FOREIGN);
    expect(stderr.join('')).toContain('ANTHROPIC_API_KEY');
    expect(stderr.join('')).not.toContain(FOREIGN);
  });

  it('on an Anthropic base keeps the entry stored, does not mirror it, send it or report a key', () => {
    seedVault(FOREIGN);
    const { userConfig, keyFor } = boot({ provider: 'anthropic' });

    expect(userConfig.api_key).toBeUndefined();
    expect(keyFor(undefined)).toBeUndefined();
    expect(hasApiKey()).toBe(false);
    expect(vaultAnthropicKey()).toBe(FOREIGN);
    expect(stderr.join('')).not.toContain(FOREIGN);
  });

  it('CONTROL: an Anthropic key under the Anthropic name is mirrored, sent and reported', () => {
    seedVault(ANTHROPIC_SHAPED);
    const { userConfig, keyFor } = boot({ provider: 'anthropic' });

    expect(userConfig.api_key).toBe(ANTHROPIC_SHAPED);
    expect(keyFor(undefined)).toBe(ANTHROPIC_SHAPED);
    expect(hasApiKey()).toBe(true);
  });

  it('CONTROL: toward a proxy base URL the form does not count', () => {
    seedVault(FOREIGN);
    const { userConfig, keyFor } = boot({ provider: 'anthropic', api_base_url: PROXY });

    expect(userConfig.api_key).toBe(FOREIGN);
    expect(keyFor(PROXY)).toBe(FOREIGN);
  });

  it('CONTROL: a proxy named only by ANTHROPIC_BASE_URL also counts as the destination', () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', PROXY);
    seedVault(FOREIGN);
    const { keyFor } = boot({ provider: 'openai', api_base_url: 'https://api.groq.com/openai/v1' });

    expect(keyFor(undefined)).toBe(FOREIGN);
    expect(keyFor('https://api.anthropic.com')).toBeUndefined();
  });

  it('counts a base URL that does not parse as Anthropic, so the value is withheld', () => {
    const store = { resolve: (n: string) => (n === 'ANTHROPIC_API_KEY' ? FOREIGN : null) };
    expect(resolveProviderApiKey({ provider: 'anthropic', apiBaseURL: 'not a url', secretStore: store })).toBeUndefined();
    expect(stderr.join('')).not.toContain(FOREIGN);
  });
});
