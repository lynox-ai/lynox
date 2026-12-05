import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { initSecrets } from './engine-init.js';
import { SecretVault, getVaultDbPath } from './secret-vault.js';
import { getLynoxDir } from './config.js';
import type { LynoxUserConfig } from '../types/index.js';

/**
 * The boot move of config secrets into the vault stores `api_key` under the Anthropic key's
 * name. That holds only where `api_key` is the Anthropic key. On an OpenAI-compatible provider
 * it is another vendor's key, and on a pool tier the pool key in the environment is the only
 * LLM key; in both the field stays in config.json, and the vault gets no Anthropic key from it.
 */
describe('initSecrets — a config key moves into the vault only under its own provider', () => {
  const VAULT_KEY = 'vault-key-slot-0000000000000000000000';
  const KEY = 'plain-config-key';
  let dir: string;

  const configPath = (): string => join(getLynoxDir(), 'config.json');

  function boot(config: LynoxUserConfig): LynoxUserConfig {
    writeFileSync(configPath(), JSON.stringify(config));
    const userConfig: LynoxUserConfig = { ...config };
    const result = initSecrets(userConfig);
    result.vault?.close();
    return userConfig;
  }

  function vaultAnthropicKey(): string | null {
    const v = new SecretVault({ path: getVaultDbPath(), masterKey: VAULT_KEY });
    try {
      return v.get('ANTHROPIC_API_KEY');
    } finally {
      v.close();
    }
  }

  function configFile(): Record<string, unknown> {
    return JSON.parse(readFileSync(configPath(), 'utf-8')) as Record<string, unknown>;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-config-key-slot-'));
    vi.stubEnv('LYNOX_DATA_DIR', dir);
    vi.stubEnv('LYNOX_VAULT_KEY', VAULT_KEY);
    vi.stubEnv('LYNOX_BILLING_TIER', '');
    vi.stubEnv('LYNOX_MANAGED_MODE', '');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('MISTRAL_API_KEY', '');
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('GOOGLE_CLIENT_ID', '');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the key of an OpenAI-compatible provider in config.json and out of the Anthropic name', () => {
    const config: LynoxUserConfig = { provider: 'openai', api_base_url: 'https://api.groq.com/openai/v1', api_key: KEY };
    const after = boot(config);
    expect(vaultAnthropicKey()).toBeNull();
    expect(configFile()['api_key']).toBe(KEY);
    expect(after.api_key).toBe(KEY);
  });

  it('keeps the key out of the Anthropic name on a second boot as well', () => {
    const config: LynoxUserConfig = { provider: 'openai', api_base_url: 'https://api.groq.com/openai/v1', api_key: KEY };
    boot(config);
    boot(config);
    expect(vaultAnthropicKey()).toBeNull();
    expect(configFile()['api_key']).toBe(KEY);
  });

  it('on a pool tier keeps the key in config.json and out of the vault', () => {
    vi.stubEnv('LYNOX_BILLING_TIER', 'managed');
    const config: LynoxUserConfig = { provider: 'anthropic', api_key: KEY };
    boot(config);
    expect(vaultAnthropicKey()).toBeNull();
    expect(configFile()['api_key']).toBe(KEY);
  });

  it('CONTROL: an Anthropic config still moves its key into the vault and out of config.json', () => {
    const config: LynoxUserConfig = { provider: 'anthropic', api_key: KEY };
    const after = boot(config);
    expect(vaultAnthropicKey()).toBe(KEY);
    expect(configFile()['api_key']).toBeUndefined();
    expect(after.api_key).toBe(KEY);
  });

  it('CONTROL: a config without a provider (the legacy Anthropic default) still moves its key', () => {
    const config: LynoxUserConfig = { api_key: KEY };
    boot(config);
    expect(vaultAnthropicKey()).toBe(KEY);
    expect(configFile()['api_key']).toBeUndefined();
  });
});
