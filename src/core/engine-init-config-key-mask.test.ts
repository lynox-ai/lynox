import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { initSecrets } from './engine-init.js';
import { SecretVault, getVaultDbPath } from './secret-vault.js';
import { getLynoxDir, loadConfig, reloadConfig } from './config.js';
import { ANTHROPIC_KEY_PREFIX, resetEngineAnthropicEnvCopyForTests } from './llm/anthropic-key-shape.js';
import { resetWithheldNoticeForTests } from './llm/provider-keys.js';
import type { SecretStore } from './secret-store.js';
import type { LynoxUserConfig } from '../types/index.js';

/**
 * On an Anthropic base whose Anthropic name is already filled, from the vault or the environment,
 * the move into the vault skips a different `api_key` in config.json, and the boot replaces
 * `userConfig.api_key` with the filled value before the secret store is built. The key the file
 * still holds is masked all the same. Boots go through `loadConfig` and `initSecrets`, as the
 * engine's does. Placeholders only; no real key form beyond the shared prefix.
 */
describe('initSecrets — the api_key config.json keeps is masked when another value fills the Anthropic name', () => {
  const VAULT_KEY = 'vault-key-config-mask-000000000000000000';
  const STORED = `${ANTHROPIC_KEY_PREFIX}${'S'.repeat(40)}`;
  const SKIPPED = 'placeholder-skipped-config-key-2222222222';
  let dir: string;

  function seedVault(value: string): void {
    const v = new SecretVault({ path: getVaultDbPath(), masterKey: VAULT_KEY });
    try {
      v.set('ANTHROPIC_API_KEY', value);
    } finally {
      v.close();
    }
  }

  function boot(config: LynoxUserConfig): { store: SecretStore | null; userConfig: LynoxUserConfig } {
    writeFileSync(join(getLynoxDir(), 'config.json'), JSON.stringify(config));
    reloadConfig();
    const userConfig = loadConfig();
    const result = initSecrets(userConfig);
    result.vault?.close();
    return { store: result.store, userConfig };
  }

  function fileApiKey(): unknown {
    return (JSON.parse(readFileSync(join(getLynoxDir(), 'config.json'), 'utf-8')) as Record<string, unknown>)['api_key'];
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-config-key-mask-boot-'));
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
    resetWithheldNoticeForTests();
    resetEngineAnthropicEnvCopyForTests();
    reloadConfig();
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('masks the file key when the vault holds another Anthropic key', () => {
    seedVault(STORED);
    const { store, userConfig } = boot({ provider: 'anthropic', api_key: SKIPPED });

    expect(fileApiKey()).toBe(SKIPPED);
    expect(userConfig.api_key).toBe(STORED);
    const out = store!.maskSecrets(`a ${SKIPPED} b ${STORED} c`);
    expect(out).not.toContain(SKIPPED);
    expect(out).not.toContain(STORED);
  });

  it('masks the file key when the environment holds another Anthropic key', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', STORED);
    const { store, userConfig } = boot({ provider: 'anthropic', api_key: SKIPPED });

    expect(userConfig.api_key).toBe(STORED);
    expect(store!.maskSecrets(`a ${SKIPPED} b`)).not.toContain(SKIPPED);
  });

  it('does not list the file key under any name', () => {
    seedVault(STORED);
    const { store } = boot({ provider: 'anthropic', api_key: SKIPPED });

    expect(store!.listAgentVisibleNames()).toEqual(['ANTHROPIC_API_KEY']);
    for (const name of store!.listNames()) expect(store!.getMasked(name)).not.toContain(SKIPPED.slice(-4));
    expect(store!.getMasked('ANTHROPIC_API_KEY')).not.toContain(SKIPPED.slice(-4));
  });

  it('masks the file key also when config.json fails the config schema', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', STORED);
    const { store, userConfig } = boot({ provider: 'not-a-provider', api_key: SKIPPED } as unknown as LynoxUserConfig);

    expect(fileApiKey()).toBe(SKIPPED);
    // The schema rejected the file: the engine runs without its fields.
    expect(userConfig.provider).toBeUndefined();
    expect(userConfig.api_key).toBe(STORED);
    expect(store!.maskSecrets(`a ${SKIPPED} b`)).not.toContain(SKIPPED);
  });

  it('CONTROL: a file value too short to be a key is not masked', () => {
    seedVault(STORED);
    const { store } = boot({ provider: 'anthropic', api_key: 'none' });

    expect(store!.maskSecrets('none of it')).toBe('none of it');
  });
});
