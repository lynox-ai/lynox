import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { initSecrets } from './engine-init.js';
import { SecretVault, getVaultDbPath } from './secret-vault.js';
import { getLynoxDir } from './config.js';
import { resolveProviderApiKey } from './llm/provider-keys.js';
import { SecretStore } from './secret-store.js';
import { ANTHROPIC_KEY_PREFIX } from './llm/anthropic-key-shape.js';
import type { LynoxUserConfig } from '../types/index.js';
import { _resetVaultKeySource } from './vault-key-source.js';

/**
 * The boot move of config secrets into the vault stores `api_key` under the Anthropic key's
 * name. That holds only where `api_key` is the Anthropic key: an `anthropic` base or none. On an
 * OpenAI-compatible or a custom base it is that provider's key, and on a pool tier the pool key
 * in the environment is the only LLM key; there the field stays in config.json, the vault gets
 * no Anthropic key from it, and a call that asks for the Anthropic key gets none from the vault,
 * the secret store or the config.
 */
describe('initSecrets — a config key moves into the vault only under its own provider', () => {
  /** In the delivered key's form, so the pool-tier case boots as a managed instance does. */
  const VAULT_KEY = 'vaultkeyslot0000000000000000000000000000';
  /** A placeholder in the Anthropic key form: the CONTROL cases send it to api.anthropic.com. */
  const KEY = `${ANTHROPIC_KEY_PREFIX}${'k'.repeat(30)}`;
  let dir: string;

  const configPath = (): string => join(getLynoxDir(), 'config.json');

  interface Booted {
    userConfig: LynoxUserConfig;
    /** What a tier slot on the Anthropic wire would be handed after this boot. */
    anthropicKey: string | undefined;
  }

  /** `merged` is what loadConfig hands the engine; it defaults to config.json as written. */
  function boot(config: LynoxUserConfig, merged: LynoxUserConfig = config): Booted {
    writeFileSync(configPath(), JSON.stringify(config));
    const userConfig: LynoxUserConfig = { ...merged };
    const result = initSecrets(userConfig);
    try {
      const anthropicKey = resolveProviderApiKey({
        provider: 'anthropic', apiBaseURL: 'https://api.anthropic.com', secretStore: result.store, userConfig,
      });
      return { userConfig, anthropicKey };
    } finally {
      result.vault?.close();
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

  function configFile(): Record<string, unknown> {
    return JSON.parse(readFileSync(configPath(), 'utf-8')) as Record<string, unknown>;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-config-key-slot-'));
    vi.stubEnv('LYNOX_DATA_DIR', dir);
    vi.stubEnv('LYNOX_VAULT_KEY', VAULT_KEY);
    vi.stubEnv('LYNOX_VAULT_KEY_SOURCE', undefined);
    _resetVaultKeySource();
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
    _resetVaultKeySource();
    rmSync(dir, { recursive: true, force: true });
  });

  it('on an OpenAI-compatible base keeps the key in config.json, and an Anthropic slot gets nothing', () => {
    const config: LynoxUserConfig = { provider: 'openai', api_base_url: 'https://api.groq.com/openai/v1', api_key: KEY };
    const { userConfig, anthropicKey } = boot(config);
    expect(vaultAnthropicKey()).toBeNull();
    expect(configFile()['api_key']).toBe(KEY);
    expect(userConfig.api_key).toBe(KEY);
    expect(anthropicKey).toBeUndefined();
  });

  it('on a custom base keeps the proxy key in config.json, and an Anthropic slot gets nothing', () => {
    const config: LynoxUserConfig = { provider: 'custom', api_base_url: 'https://proxy.example.com', api_key: KEY };
    const { anthropicKey } = boot(config);
    expect(vaultAnthropicKey()).toBeNull();
    expect(configFile()['api_key']).toBe(KEY);
    expect(anthropicKey).toBeUndefined();
  });

  it('keeps a host endpoint key that loadConfig put into api_key out of the Anthropic name, and the file key in config.json', () => {
    // On a pinned endpoint loadConfig replaces api_key with the endpoint's own env key
    // (here MISTRAL_API_KEY); config.json still holds the user's key.
    const HOST_KEY = 'host-mistral-key';
    vi.stubEnv('MISTRAL_API_KEY', HOST_KEY);
    const config: LynoxUserConfig = { provider: 'openai', api_base_url: 'https://api.mistral.ai/v1', api_key: KEY };
    const { anthropicKey } = boot(config, { ...config, api_key: HOST_KEY });
    expect(vaultAnthropicKey()).toBeNull();
    expect(configFile()['api_key']).toBe(KEY);
    expect(anthropicKey).toBeUndefined();
  });

  it('on a vertex base keeps the key in config.json, and an Anthropic slot gets nothing', () => {
    const config: LynoxUserConfig = { provider: 'vertex', api_key: KEY };
    const { anthropicKey } = boot(config);
    expect(vaultAnthropicKey()).toBeNull();
    expect(configFile()['api_key']).toBe(KEY);
    expect(anthropicKey).toBeUndefined();
  });

  it('on a pool tier keeps the key in config.json and out of the Anthropic name', () => {
    vi.stubEnv('LYNOX_BILLING_TIER', 'managed');
    const config: LynoxUserConfig = { provider: 'anthropic', api_key: KEY };
    boot(config);
    expect(vaultAnthropicKey()).toBeNull();
    expect(configFile()['api_key']).toBe(KEY);
  });

  it('CONTROL: an Anthropic config still moves its key into the vault and out of config.json, and an Anthropic slot gets it', () => {
    const config: LynoxUserConfig = { provider: 'anthropic', api_key: KEY };
    const { userConfig, anthropicKey } = boot(config);
    expect(vaultAnthropicKey()).toBe(KEY);
    expect(configFile()['api_key']).toBeUndefined();
    expect(userConfig.api_key).toBe(KEY);
    expect(anthropicKey).toBe(KEY);
  });

  it('CONTROL: a config without a provider (the legacy Anthropic default) still moves its key, and an Anthropic slot gets it', () => {
    const config: LynoxUserConfig = { api_key: KEY };
    const { anthropicKey } = boot(config);
    expect(vaultAnthropicKey()).toBe(KEY);
    expect(configFile()['api_key']).toBeUndefined();
    expect(anthropicKey).toBe(KEY);
  });
});

/**
 * The secret store lists the config's `api_key` under the Anthropic name only on an Anthropic
 * base. On another base the value is not listed, shown or handed out under that name, but the
 * maskers still hide it and the detectors still find it.
 */
describe('SecretStore — the config key of another provider is masked, never listed as the Anthropic key', () => {
  const KEY = 'plain-config-key-for-masking';

  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('LYNOX_BILLING_TIER', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  for (const provider of ['openai', 'custom', 'vertex'] as const) {
    it(`on a ${provider} base does not list, show or hand out the key as the Anthropic key, even once consented to`, () => {
      const store = new SecretStore({ provider, api_key: KEY });
      store.recordConsent('ANTHROPIC_API_KEY');
      expect(store.listNames()).not.toContain('ANTHROPIC_API_KEY');
      expect(store.getMasked('ANTHROPIC_API_KEY')).toBeNull();
      expect(store.resolve('ANTHROPIC_API_KEY')).toBeNull();
    });

    it(`on a ${provider} base still masks and detects the key`, () => {
      const store = new SecretStore({ provider, api_key: KEY });
      expect(store.containsSecret(`before ${KEY} after`)).toBe(true);
      expect(store.maskSecrets(`before ${KEY} after`)).not.toContain(KEY);
    });
  }

  it('CONTROL: on an Anthropic base lists the key under the Anthropic name and masks it', () => {
    const store = new SecretStore({ provider: 'anthropic', api_key: KEY });
    store.recordConsent('ANTHROPIC_API_KEY');
    expect(store.listNames()).toContain('ANTHROPIC_API_KEY');
    expect(store.resolve('ANTHROPIC_API_KEY')).toBe(KEY);
    expect(store.containsSecret(`before ${KEY} after`)).toBe(true);
  });
});
