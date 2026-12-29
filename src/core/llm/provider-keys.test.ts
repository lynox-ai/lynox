// Pins the provider→slot map + resolveProviderApiKey priority order.
// Without these tests, a future engine refactor could silently revert to
// the pre-1.5.2 "always read ANTHROPIC_API_KEY" behaviour and re-introduce
// the Mistral-switch incident (2026-05-18: switched to Mistral,
// engine still talked to the Anthropic-keyed adapter).

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  VAULT_SLOT_BY_PROVIDER,
  PROVIDER_KEY_SLOTS,
  vaultSlotForProvider,
  resolveProviderApiKey,
  mayFallBackToStoredKey,
  enrichTierSetCreds,
  migrateLegacyEndpointKey,
  resetWithheldNoticeForTests,
} from './provider-keys.js';
import type { TierSet } from '../../types/config.js';
import { ANTHROPIC_KEY_PREFIX } from './anthropic-key-shape.js';

/** A placeholder in the form of an Anthropic key: only such a value is sent to api.anthropic.com. */
const VAULT_ANTHROPIC_KEY = `${ANTHROPIC_KEY_PREFIX}${'v'.repeat(24)}`;
const USER_ANTHROPIC_KEY = `${ANTHROPIC_KEY_PREFIX}${'u'.repeat(24)}`;
const LEGACY_ANTHROPIC_KEY = `${ANTHROPIC_KEY_PREFIX}${'l'.repeat(24)}`;
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SecretVault, VaultKeyMismatchError } from '../secret-vault.js';
import { SecretStore } from '../secret-store.js';

describe('VAULT_SLOT_BY_PROVIDER', () => {
  it('covers every known LLMProvider with a stable slot (or explicit null for vertex)', () => {
    expect(VAULT_SLOT_BY_PROVIDER.anthropic).toBe('ANTHROPIC_API_KEY');
    expect(VAULT_SLOT_BY_PROVIDER.openai).toBe('MISTRAL_API_KEY');
    expect(VAULT_SLOT_BY_PROVIDER.custom).toBe('CUSTOM_API_KEY');
    expect(VAULT_SLOT_BY_PROVIDER.vertex).toBe(null);
  });

  it('PROVIDER_KEY_SLOTS exposes the non-null slots as a Set for membership checks', () => {
    // Primary slots (one per provider that takes a key).
    expect(PROVIDER_KEY_SLOTS.has('ANTHROPIC_API_KEY')).toBe(true);
    expect(PROVIDER_KEY_SLOTS.has('MISTRAL_API_KEY')).toBe(true);
    expect(PROVIDER_KEY_SLOTS.has('CUSTOM_API_KEY')).toBe(true);
    // Secondary slot: OPENAI_API_KEY follows the OpenAI SDK env-var
    // convention so users who set that get picked up for openai-compat.
    expect(PROVIDER_KEY_SLOTS.has('OPENAI_API_KEY')).toBe(true);
    // Per-endpoint slots contributed by catalog presets. Derived from the
    // catalog, so a new preset's slot is recognised by the callers that gate on
    // this set (the settings API's key-write path) without a second edit here.
    expect(PROVIDER_KEY_SLOTS.has('GROQ_API_KEY')).toBe(true);
    expect(PROVIDER_KEY_SLOTS.has('TOGETHER_API_KEY')).toBe(true);
    expect(PROVIDER_KEY_SLOTS.has('FIREWORKS_API_KEY')).toBe(true);
    expect(PROVIDER_KEY_SLOTS.has('OLLAMA_API_KEY')).toBe(true);
    expect(PROVIDER_KEY_SLOTS.size).toBe(11);
  });
});

// The bug these pin: EVERY OpenAI-compatible vendor — Mistral, Groq, Together,
// Fireworks, a local Ollama — serialises to `provider: 'openai'`. Resolving the
// vault slot on the provider alone therefore hands whichever key sits in the
// shared openai slot to whatever endpoint happens to be configured. A user with
// a Mistral key who picks the Groq tile would bearer-token their Mistral key
// straight to Groq. Same class as the Anthropic legacy-fallback hazard this
// module already guards (see the comment on the `config.api_key` branch) — it
// just had no way to see the endpoint.
describe('resolveProviderApiKey — endpoint-bound slots (cross-provider leak)', () => {
  const GROQ = 'https://api.groq.com/openai/v1';
  const OLLAMA = 'http://localhost:11434/v1';
  const MISTRAL = 'https://api.mistral.ai/v1';

  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('MISTRAL_API_KEY', '');
    vi.stubEnv('CUSTOM_API_KEY', '');
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.stubEnv('GROQ_API_KEY', '');
    vi.stubEnv('OLLAMA_API_KEY', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('does NOT hand the Mistral key to a Groq endpoint', () => {
    vi.stubEnv('MISTRAL_API_KEY', 'mistral-secret');
    const key = resolveProviderApiKey({
      provider: 'openai',
      apiBaseURL: GROQ,
      secretStore: null,
    });
    expect(key).toBeUndefined();
  });

  it('does NOT fall back to the OPENAI_API_KEY alias for a Groq endpoint either', () => {
    // The same leak by another door: the SDK-alias fallback is scoped to the
    // provider-default slot and must not apply to an endpoint with its own.
    vi.stubEnv('OPENAI_API_KEY', 'openai-secret');
    const key = resolveProviderApiKey({
      provider: 'openai',
      apiBaseURL: GROQ,
      secretStore: null,
    });
    expect(key).toBeUndefined();
  });

  it('uses the Groq endpoint’s own slot when it is set', () => {
    vi.stubEnv('MISTRAL_API_KEY', 'mistral-secret');
    vi.stubEnv('GROQ_API_KEY', 'groq-secret');
    const key = resolveProviderApiKey({
      provider: 'openai',
      apiBaseURL: GROQ,
      secretStore: null,
    });
    expect(key).toBe('groq-secret');
  });

  it('never lends another vendor’s key to a loopback runtime', () => {
    // Sending a stored vendor key to localhost would put a live credential on the
    // wire in plaintext, over http, to whatever process holds that port.
    vi.stubEnv('MISTRAL_API_KEY', 'mistral-secret');
    expect(resolveProviderApiKey({ provider: 'openai', apiBaseURL: OLLAMA, secretStore: null }))
      .toBeUndefined();
  });

  it('does use the loopback runtime’s OWN key when one is configured', () => {
    // An authenticated local gateway (vLLM / LiteLLM with --api-key) must still
    // work. Its key lives in its own slot, so this cannot become a leak path.
    vi.stubEnv('MISTRAL_API_KEY', 'mistral-secret');
    vi.stubEnv('OLLAMA_API_KEY', 'local-secret');
    expect(resolveProviderApiKey({ provider: 'openai', apiBaseURL: OLLAMA, secretStore: null }))
      .toBe('local-secret');
  });

  it('still resolves the Mistral preset from the historic slot (back-compat)', () => {
    vi.stubEnv('MISTRAL_API_KEY', 'mistral-secret');
    expect(resolveProviderApiKey({ provider: 'openai', apiBaseURL: MISTRAL, secretStore: null }))
      .toBe('mistral-secret');
  });

  it('still resolves an unrecognised OpenAI-compatible host from the historic slot', () => {
    // The generic tile is where existing installs live — their key is in
    // MISTRAL_API_KEY and moving it would silently log them out.
    vi.stubEnv('MISTRAL_API_KEY', 'mistral-secret');
    expect(resolveProviderApiKey({
      provider: 'openai',
      apiBaseURL: 'https://some-proxy.example.com/v1',
      secretStore: null,
    })).toBe('mistral-secret');
  });

  it('is unchanged when no endpoint is supplied (legacy callers)', () => {
    vi.stubEnv('MISTRAL_API_KEY', 'mistral-secret');
    expect(resolveProviderApiKey({ provider: 'openai', secretStore: null }))
      .toBe('mistral-secret');
  });
});

describe('mayFallBackToStoredKey — vault fallback is endpoint-bound for untrusted base_url', () => {
  // Guards the /api/llm/test probe, whose base_url is untrusted request input.
  // resolveProviderApiKey falls through to the SHARED generic-tile slot (the
  // managed pool key) for any host it doesn't recognise — proven one describe
  // up ("still resolves an unrecognised OpenAI-compatible host from the historic
  // slot" → mistral-secret). Without this gate, an authenticated tenant could
  // POST {provider:'openai', base_url:'https://attacker.tld', api_key:''} and the
  // pool key would be bearer-tokened straight to attacker.tld.
  const GROQ = 'https://api.groq.com/openai/v1';
  const MISTRAL = 'https://api.mistral.ai/v1';

  it('REFUSES the fallback for an unrecognised (attacker-supplied) host', () => {
    // The core security property. resolveProviderApiKey WOULD hand back the pool
    // key here (see the describe above); the gate must stop it before that.
    expect(mayFallBackToStoredKey('openai', 'https://attacker.tld/v1')).toBe(false);
    expect(mayFallBackToStoredKey('openai', 'https://api.mistral.ai.attacker.com/v1')).toBe(false);
    expect(mayFallBackToStoredKey('custom', 'https://attacker.tld')).toBe(false);
  });

  it('REFUSES an attacker-registerable wildcard host (purpose-scoped, not the vetting allowlist)', () => {
    // isAllowlistedEndpoint (the BYOK sub-processor-vetting gate) vouches for
    // *.openai.azure.com — any account can register a <label>.openai.azure.com —
    // and .local/.lan names. Sending the SHARED pool key there is a credentialed
    // egress to a host the caller controls the DNS label of, so the fallback must
    // use the exact-host baseline (isGuardedBaselineHost), which rejects both.
    expect(mayFallBackToStoredKey('openai', 'https://attacker-label.openai.azure.com/v1')).toBe(false);
    expect(mayFallBackToStoredKey('openai', 'https://evil.local/v1')).toBe(false);
  });

  it('ALLOWS the fallback for the provider default (no base_url)', () => {
    // Anthropic/Vertex tile: the stored key genuinely belongs to the provider.
    expect(mayFallBackToStoredKey('anthropic', '')).toBe(true);
    expect(mayFallBackToStoredKey('openai', '')).toBe(true);
  });

  it('ALLOWS the fallback for a host that matches a preset', () => {
    // The stored key is pinned to this endpoint — no leak, and re-testing a saved
    // Groq/Mistral endpoint without re-typing the key must keep working.
    expect(mayFallBackToStoredKey('openai', GROQ)).toBe(true);
    expect(mayFallBackToStoredKey('openai', MISTRAL)).toBe(true);
  });
});

describe('migrateLegacyEndpointKey — one-shot carry-forward', () => {
  /** Minimal in-memory stand-in for the vault. */
  function fakeStore(initial: Record<string, string> = {}) {
    const data = { ...initial };
    return {
      data,
      resolve: (n: string): string | null => data[n] ?? null,
      set: (n: string, v: string): void => { data[n] = v; },
      hasVaultRow: (n: string): boolean => n in data,
    };
  }

  beforeEach(() => {
    vi.stubEnv('MISTRAL_API_KEY', '');
    vi.stubEnv('OPENAI_API_KEY', '');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('carries an existing key into a local runtime’s new slot', () => {
    // The regression it exists for: this user pointed the GENERIC tile at their
    // own vLLM and stored its key in the shared slot. Without the carry-forward
    // the key is simply not found — and silently, because a loopback endpoint is
    // not required to have one: readiness stays green while every request 401s.
    const store = fakeStore({ MISTRAL_API_KEY: 'my-vllm-key' });
    const moved = migrateLegacyEndpointKey({
      provider: 'openai',
      apiBaseURL: 'http://localhost:8000/v1',
      secretStore: store,
    });
    expect(moved).toBe('VLLM_API_KEY');
    expect(store.data['VLLM_API_KEY']).toBe('my-vllm-key');
  });

  it('runs exactly ONCE — a later switch must not carry a key across', () => {
    // This is the whole reason for the marker. A user who was on Mistral and then
    // selects Ollama has a Mistral key in the shared slot; carrying THAT across
    // would be the very leak this change closes. At resolve time the two cases are
    // indistinguishable — same endpoint, same empty slot, same legacy key — so
    // "was this the first boot after the upgrade?" has to be recorded, not inferred.
    const store = fakeStore({ MISTRAL_API_KEY: 'mistral-secret' });
    migrateLegacyEndpointKey({
      provider: 'openai',
      apiBaseURL: 'https://api.mistral.ai/v1',
      secretStore: store,
    });

    const second = migrateLegacyEndpointKey({
      provider: 'openai',
      apiBaseURL: 'http://localhost:11434/v1',   // user later picks Ollama
      secretStore: store,
    });
    expect(second).toBeNull();
    expect(store.data['OLLAMA_API_KEY']).toBeUndefined();
  });

  it('does not overwrite a key the endpoint already has', () => {
    const store = fakeStore({ MISTRAL_API_KEY: 'mistral-secret', GROQ_API_KEY: 'groq-own' });
    expect(migrateLegacyEndpointKey({
      provider: 'openai',
      apiBaseURL: 'https://api.groq.com/openai/v1',
      secretStore: store,
    })).toBeNull();
    expect(store.data['GROQ_API_KEY']).toBe('groq-own');
  });

  it('does nothing for an endpoint that still uses the shared slot', () => {
    const store = fakeStore({ MISTRAL_API_KEY: 'mistral-secret' });
    expect(migrateLegacyEndpointKey({
      provider: 'openai',
      apiBaseURL: 'https://some-proxy.example.com/v1',   // generic tile
      secretStore: store,
    })).toBeNull();
  });

  it('does nothing — and does not throw — on a vault-less store', () => {
    // A store that cannot persist (no LYNOX_VAULT_KEY, read-only ~/.lynox) would
    // throw from set(). Letting that throw escape nulls the entire secret store in
    // engine-init's try/catch. There is also nothing to migrate: the legacy keys
    // live in the very vault that is absent. Bail before any write.
    const setCalls: string[] = [];
    const vaultless = {
      resolve: (): string | null => null,
      set: (n: string): void => { setCalls.push(n); throw new Error('Cannot set secrets without a vault'); },
      canPersist: (): boolean => false,
      hasVaultRow: (): boolean => false,
    };
    expect(() => migrateLegacyEndpointKey({
      provider: 'openai',
      apiBaseURL: 'http://localhost:8000/v1',
      secretStore: vaultless,
    })).not.toThrow();
    expect(setCalls).toEqual([]);
  });

  it('never touches a custom (Anthropic-wire) endpoint', () => {
    // A custom-proxy user stores their key in CUSTOM_API_KEY, not the shared
    // Mistral slot — nothing to carry, and moving MISTRAL_API_KEY here would be
    // the wrong key entirely.
    const store = fakeStore({ MISTRAL_API_KEY: 'mistral-secret' });
    expect(migrateLegacyEndpointKey({
      provider: 'custom',
      apiBaseURL: 'https://my-litellm.example.com/v1',
      secretStore: store,
    })).toBeNull();
  });

  it('marks itself done even on a boot with NO endpoint configured', () => {
    // The trap: an Anthropic-only install has no `api_base_url`, so an early
    // return that skipped the marker would leave it unmarked forever. The first
    // time that user later selected Ollama, this migration would fire and carry
    // their old Mistral key into the Ollama slot — the exact leak the marker
    // exists to prevent. "First boot after the upgrade" is a property of the
    // INSTALL, not of what happens to be configured on it.
    const store = fakeStore({ MISTRAL_API_KEY: 'mistral-secret' });

    // Boot 1: plain Anthropic tenant, no endpoint.
    expect(migrateLegacyEndpointKey({
      provider: 'anthropic',
      apiBaseURL: undefined,
      secretStore: store,
    })).toBeNull();

    // Boot 2: the user has since switched to Ollama. Nothing may travel.
    expect(migrateLegacyEndpointKey({
      provider: 'openai',
      apiBaseURL: 'http://localhost:11434/v1',
      secretStore: store,
    })).toBeNull();
    expect(store.data['OLLAMA_API_KEY']).toBeUndefined();
  });

  it('counts a marker row that does not resolve as already run', () => {
    // A vault opened with another key: the row is there, its value does not decrypt.
    const setCalls: string[] = [];
    const foreignKey = {
      resolve: (): string | null => null,
      set: (n: string): void => { setCalls.push(n); },
      hasVaultRow: (n: string): boolean => n === 'LYNOX_LLM_ENDPOINT_SLOT_MIGRATION',
    };
    expect(migrateLegacyEndpointKey({
      provider: 'openai',
      apiBaseURL: 'http://localhost:8000/v1',
      secretStore: foreignKey,
    })).toBeNull();
    expect(setCalls).toEqual([]);
  });
});

describe('migrateLegacyEndpointKey — a real vault opened with a foreign key', () => {
  const MARKER = 'LYNOX_LLM_ENDPOINT_SLOT_MIGRATION';
  const keyA = randomBytes(32).toString('base64');
  const keyB = randomBytes(32).toString('base64');
  let dir: string;
  let dbPath: string;

  /** One engine boot: open the vault under `key`, build the store, run the migration. */
  function boot(key: string, apiBaseURL: string | undefined): string | null {
    const vault = new SecretVault({ path: dbPath, masterKey: key });
    try {
      return migrateLegacyEndpointKey({
        provider: apiBaseURL ? 'openai' : 'anthropic',
        apiBaseURL,
        secretStore: new SecretStore(undefined, vault),
      });
    } finally {
      vault.close();
    }
  }
  function readUnder(key: string, name: string): string | null {
    const vault = new SecretVault({ path: dbPath, masterKey: key });
    try { return vault.get(name); } finally { vault.close(); }
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-942-'));
    dbPath = join(dir, 'vault.db');
    vi.stubEnv('MISTRAL_API_KEY', '');
    vi.stubEnv('OPENAI_API_KEY', '');
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('leaves the marker written under the vault key alone, so the migration never runs twice', () => {
    const seed = new SecretVault({ path: dbPath, masterKey: keyA });
    seed.set('MISTRAL_API_KEY', 'mistral-secret');
    seed.close();
    expect(boot(keyA, undefined)).toBeNull();   // first boot: stamps under A
    const stamp = readUnder(keyA, MARKER);
    expect(stamp).not.toBeNull();

    // A wrong key does not open the vault at all (its key check), so nothing runs under it.
    expect(() => boot(keyB, 'http://localhost:11434/v1')).toThrow(VaultKeyMismatchError);
    expect(readUnder(keyA, MARKER)).toBe(stamp);

    // Back on the vault's key, after a switch to Ollama: the marker still reads,
    // so the Mistral key must not travel.
    expect(boot(keyA, 'http://localhost:11434/v1')).toBeNull();
    expect(readUnder(keyA, 'OLLAMA_API_KEY')).toBeNull();
  });

  it('a boot under a foreign key is refused before the migration and stamps nothing', () => {
    // The carry is only safe on the first boot, while `api_base_url` still names the
    // endpoint the key was used with. A foreign key no longer opens the vault, so its boot
    // never reaches the migration: the first boot under the vault's own key decides.
    const seed = new SecretVault({ path: dbPath, masterKey: keyA });
    seed.set('MISTRAL_API_KEY', 'mistral-secret');
    seed.close();

    expect(() => boot(keyB, 'https://api.mistral.ai/v1')).toThrow(VaultKeyMismatchError);
    expect(readUnder(keyA, MARKER)).toBeNull();
    expect(boot(keyA, 'https://api.mistral.ai/v1')).toBeNull();
    expect(readUnder(keyA, MARKER)).not.toBeNull();
    expect(boot(keyA, 'http://localhost:11434/v1')).toBeNull();   // switched to Ollama later
    expect(readUnder(keyA, 'OLLAMA_API_KEY')).toBeNull();
  });

  it('a refused boot under a foreign key does not cost the carry on the same endpoint', () => {
    // A vLLM user whose first boot had the wrong key is back on the vault's key with the
    // same endpoint. Before the key check the foreign boot stamped the marker and the key had
    // to be entered again; now that boot is refused, and the first real boot carries it.
    const seed = new SecretVault({ path: dbPath, masterKey: keyA });
    seed.set('MISTRAL_API_KEY', 'my-vllm-key');
    seed.close();

    expect(() => boot(keyB, 'http://localhost:8000/v1')).toThrow(VaultKeyMismatchError);
    boot(keyA, 'http://localhost:8000/v1');
    expect(readUnder(keyA, 'VLLM_API_KEY')).toBe('my-vllm-key');
  });

  it('takes only the vault row as the marker, not a value injected through the env', () => {
    // The marker says "this vault was migrated"; an env value says nothing about the vault.
    vi.stubEnv('LYNOX_SECRET_LYNOX_LLM_ENDPOINT_SLOT_MIGRATION', 'set-by-hand');
    const seed = new SecretVault({ path: dbPath, masterKey: keyA });
    seed.set('MISTRAL_API_KEY', 'my-vllm-key');
    seed.close();

    expect(boot(keyA, 'http://localhost:8000/v1')).toBe('VLLM_API_KEY');
    expect(readUnder(keyA, 'VLLM_API_KEY')).toBe('my-vllm-key');
  });

  it('reports no marker row on a store without a vault', () => {
    expect(new SecretStore(undefined, undefined).hasVaultRow(MARKER)).toBe(false);
  });
});

describe('vaultSlotForProvider', () => {
  it('returns the slot for each provider', () => {
    expect(vaultSlotForProvider('anthropic')).toBe('ANTHROPIC_API_KEY');
    expect(vaultSlotForProvider('openai')).toBe('MISTRAL_API_KEY');
    expect(vaultSlotForProvider('custom')).toBe('CUSTOM_API_KEY');
    expect(vaultSlotForProvider('vertex')).toBe(null);
  });

  it('returns null for undefined or null inputs', () => {
    expect(vaultSlotForProvider(undefined)).toBe(null);
    expect(vaultSlotForProvider(null)).toBe(null);
  });
});

describe('resolveProviderApiKey', () => {
  beforeEach(() => {
    // vi.stubEnv parity with the rest of the suite — also auto-restores on
    // unstubAllEnvs. Empty string clears the var.
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('MISTRAL_API_KEY', '');
    vi.stubEnv('CUSTOM_API_KEY', '');
    vi.stubEnv('OPENAI_API_KEY', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('returns undefined when provider has no slot (vertex)', () => {
    const result = resolveProviderApiKey({
      provider: 'vertex',
      secretStore: { resolve: () => 'should-not-be-returned' },
      userConfig: { api_key: 'should-not-be-returned' },
    });
    expect(result).toBeUndefined();
  });

  it('env wins over vault for the matching slot (openai → MISTRAL_API_KEY)', () => {
    process.env.MISTRAL_API_KEY = 'from-env';
    const result = resolveProviderApiKey({
      provider: 'openai',
      secretStore: { resolve: () => 'from-vault' },
    });
    expect(result).toBe('from-env');
  });

  it('vault wins over userConfig.api_key (legacy field) for anthropic', () => {
    const result = resolveProviderApiKey({
      provider: 'anthropic',
      secretStore: { resolve: (n) => (n === 'ANTHROPIC_API_KEY' ? VAULT_ANTHROPIC_KEY : null) },
      userConfig: { api_key: 'from-userconfig' },
    });
    expect(result).toBe(VAULT_ANTHROPIC_KEY);
  });

  it('falls back to userConfig.api_key ONLY for anthropic — openai never reads it', () => {
    const anthropicResult = resolveProviderApiKey({
      provider: 'anthropic',
      secretStore: { resolve: () => null },
      userConfig: { api_key: LEGACY_ANTHROPIC_KEY },
    });
    expect(anthropicResult).toBe(LEGACY_ANTHROPIC_KEY);

    const openaiResult = resolveProviderApiKey({
      provider: 'openai',
      secretStore: { resolve: () => null },
      userConfig: { api_key: 'stale-anthropic-key-do-not-use' },
    });
    expect(openaiResult).toBeUndefined();
  });

  it('reads the openai provider key from MISTRAL_API_KEY env, not ANTHROPIC_API_KEY', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-stale');
    vi.stubEnv('MISTRAL_API_KEY', 'sk-mistral-current');
    const result = resolveProviderApiKey({
      provider: 'openai',
      secretStore: null,
    });
    expect(result).toBe('sk-mistral-current');
  });

  it('falls back to OPENAI_API_KEY (secondary slot) when primary MISTRAL_API_KEY is empty', () => {
    // OpenAI SDK convention — users who set the standard env name expect it
    // to work for the openai provider without learning about the Mistral alias.
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai-secondary');
    const result = resolveProviderApiKey({
      provider: 'openai',
      secretStore: null,
    });
    expect(result).toBe('sk-openai-secondary');
  });

  it('primary MISTRAL_API_KEY wins over secondary OPENAI_API_KEY when both are set', () => {
    vi.stubEnv('MISTRAL_API_KEY', 'sk-mistral-primary');
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai-secondary');
    const result = resolveProviderApiKey({
      provider: 'openai',
      secretStore: null,
    });
    expect(result).toBe('sk-mistral-primary');
  });

  it('reads the custom provider key from CUSTOM_API_KEY slot', () => {
    vi.stubEnv('CUSTOM_API_KEY', 'sk-custom-key');
    const result = resolveProviderApiKey({
      provider: 'custom',
      secretStore: null,
    });
    expect(result).toBe('sk-custom-key');
  });

  it('returns undefined for openai when secretStore is null AND every env slot is empty', () => {
    // Explicit null-secretStore branch — the optional-chain in
    // resolveProviderApiKey should short-circuit, never throw.
    const result = resolveProviderApiKey({
      provider: 'openai',
      secretStore: null,
    });
    expect(result).toBeUndefined();
  });

  it('returns undefined when nothing matches (no env, no vault, no userConfig)', () => {
    const result = resolveProviderApiKey({
      provider: 'openai',
      secretStore: { resolve: () => null },
      userConfig: { api_key: undefined },
    });
    expect(result).toBeUndefined();
  });

  it('handles missing secretStore + missing userConfig gracefully', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-env-only');
    const result = resolveProviderApiKey({
      provider: 'anthropic',
      secretStore: null,
    });
    expect(result).toBe('sk-ant-env-only');
  });
});

describe('resolveProviderApiKey — a config without provider', () => {
  // A key saved from the empty chat goes only to the vault; config.json may name no provider.
  const vault = (value: string) => ({ resolve: (n: string) => (n === 'ANTHROPIC_API_KEY' ? value : null) });

  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('ANTHROPIC_BASE_URL', '');
    vi.stubEnv('LYNOX_BILLING_TIER', '');
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('finds the stored Anthropic key on the way to api.anthropic.com', () => {
    expect(resolveProviderApiKey({ provider: undefined, secretStore: vault(VAULT_ANTHROPIC_KEY), userConfig: {} }))
      .toBe(VAULT_ANTHROPIC_KEY);
    expect(resolveProviderApiKey({ provider: undefined, apiBaseURL: 'https://api.anthropic.com', secretStore: vault(VAULT_ANTHROPIC_KEY), userConfig: {} }))
      .toBe(VAULT_ANTHROPIC_KEY);
  });

  it('gives the stored key to no other base URL', () => {
    expect(resolveProviderApiKey({ provider: undefined, apiBaseURL: 'https://proxy.example.com/v1', secretStore: vault(VAULT_ANTHROPIC_KEY), userConfig: {} }))
      .toBeUndefined();
  });

  it.each([
    ['plain http', 'http://api.anthropic.com'],
    ['another port', 'https://api.anthropic.com:8443'],
    ['a user part', 'https://user@api.anthropic.com'],
    ['a longer host', 'https://api.anthropic.com.example.com'],
    ['a scheme and a one-word host', 'http:api'],
    ['a URL that does not parse', 'https://'],
  ])('gives the stored key to no base URL with %s', (_what, apiBaseURL) => {
    expect(resolveProviderApiKey({ provider: undefined, apiBaseURL, secretStore: vault(VAULT_ANTHROPIC_KEY), userConfig: {} }))
      .toBeUndefined();
  });

  it('CONTROL: the same host with a trailing dot and the default port is api.anthropic.com', () => {
    expect(resolveProviderApiKey({ provider: undefined, apiBaseURL: 'https://API.anthropic.com.:443/', secretStore: vault(VAULT_ANTHROPIC_KEY), userConfig: {} }))
      .toBe(VAULT_ANTHROPIC_KEY);
  });

  it('does not lend the legacy config.api_key', () => {
    expect(resolveProviderApiKey({ provider: undefined, secretStore: vault(''), userConfig: { api_key: LEGACY_ANTHROPIC_KEY } }))
      .toBeUndefined();
  });

  it('gives the stored key to no base URL set in the environment', () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://proxy.example.com/v1');
    expect(resolveProviderApiKey({ provider: undefined, secretStore: vault(VAULT_ANTHROPIC_KEY), userConfig: {} }))
      .toBeUndefined();
  });

  it('still withholds a stored value that is not an Anthropic key', () => {
    resetWithheldNoticeForTests();
    const notice = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(resolveProviderApiKey({ provider: undefined, secretStore: vault('not-an-anthropic-key-0123456789'), userConfig: {} }))
      .toBeUndefined();
    expect(notice).toHaveBeenCalledWith(expect.stringContaining('does not hold an Anthropic key'));
  });
});

describe('resolveProviderApiKey — legacy config.api_key is base-provider gated', () => {
  // The legacy `config.api_key` field has no schema guarantee that it holds an
  // Anthropic key. On a non-Anthropic-base tenant it may hold that provider's
  // key. A keyless cross-Anthropic hybrid slot asking for the anthropic key
  // must NEVER be handed that value — it would go to the Anthropic wire =
  // cross-provider credential leak. The fallback only fires when the tenant's
  // BASE provider is anthropic (undefined = legacy anthropic default).
  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('MISTRAL_API_KEY', '');
    vi.stubEnv('CUSTOM_API_KEY', '');
    vi.stubEnv('OPENAI_API_KEY', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('does NOT lend config.api_key to an anthropic slot when the base is openai (leak closed)', () => {
    const result = resolveProviderApiKey({
      provider: 'anthropic',
      secretStore: undefined,
      userConfig: { provider: 'openai', api_key: 'mistral-base-key' },
    });
    // Must be undefined — NOT the Mistral base key. Sending it to the Anthropic
    // endpoint would leak a non-Anthropic credential cross-provider.
    expect(result).toBeUndefined();
    expect(result).not.toBe('mistral-base-key');
  });

  it('does NOT lend config.api_key to an anthropic slot when the base is custom (leak closed)', () => {
    const result = resolveProviderApiKey({
      provider: 'anthropic',
      secretStore: undefined,
      userConfig: { provider: 'custom', api_key: 'custom-proxy-key' },
    });
    expect(result).toBeUndefined();
    expect(result).not.toBe('custom-proxy-key');
  });

  it('DOES lend config.api_key when the base provider is explicitly anthropic (legacy preserved)', () => {
    const result = resolveProviderApiKey({
      provider: 'anthropic',
      secretStore: null,
      userConfig: { provider: 'anthropic', api_key: LEGACY_ANTHROPIC_KEY },
    });
    expect(result).toBe(LEGACY_ANTHROPIC_KEY);
  });

  it('DOES lend config.api_key when userConfig.provider is undefined (legacy anthropic default preserved)', () => {
    // Historically config.json omitted `provider` for the Anthropic default,
    // so undefined must keep the legacy back-compat behaviour.
    const result = resolveProviderApiKey({
      provider: 'anthropic',
      secretStore: null,
      userConfig: { api_key: LEGACY_ANTHROPIC_KEY },
    });
    expect(result).toBe(LEGACY_ANTHROPIC_KEY);
  });

  it('env/vault still win over the legacy fallback on an anthropic-base tenant', () => {
    const savedEnv = process.env.ANTHROPIC_API_KEY;
    try {
      process.env.ANTHROPIC_API_KEY = 'sk-ant-from-env-wins';
      const result = resolveProviderApiKey({
        provider: 'anthropic',
        secretStore: { resolve: (n) => (n === 'ANTHROPIC_API_KEY' ? 'sk-ant-from-vault' : null) },
        userConfig: { provider: 'anthropic', api_key: 'sk-ant-legacy-should-lose' },
      });
      expect(result).toBe('sk-ant-from-env-wins');
    } finally {
      if (savedEnv === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = savedEnv;
    }
  });

  it('vault wins over the legacy fallback even with a non-anthropic base (no leak into vault path)', () => {
    // Vault ANTHROPIC_API_KEY is a genuine anthropic key regardless of base, so
    // it is correctly returned; the base-gate only guards the config.api_key leg.
    const result = resolveProviderApiKey({
      provider: 'anthropic',
      secretStore: { resolve: (n) => (n === 'ANTHROPIC_API_KEY' ? VAULT_ANTHROPIC_KEY : null) },
      userConfig: { provider: 'openai', api_key: 'mistral-base-key' },
    });
    expect(result).toBe(VAULT_ANTHROPIC_KEY);
  });

  it('non-anthropic providers never read config.api_key regardless of base (unchanged)', () => {
    // A base-openai tenant asking for its openai key: config.api_key is not a
    // fallback for openai at all — must resolve to undefined when no vault/env.
    const result = resolveProviderApiKey({
      provider: 'openai',
      secretStore: { resolve: () => null },
      userConfig: { provider: 'openai', api_key: 'some-key' },
    });
    expect(result).toBeUndefined();
  });
});

// A hybrid tier slot is the sharpest form of the leak: every slot may name its
// OWN endpoint, and they are all `provider: 'openai'`. If the injection resolves
// the key on the provider, a Groq slot under a Mistral base receives the Mistral
// key. This went unnoticed once already — the orchestrator's resolveKey closure
// was declared `(provider)` and silently swallowed the endpoint argument (TS
// permits lower arity), so it kept resolving against the BASE url. Pin that the
// endpoint actually reaches the resolver.
describe('enrichTierSetCreds — the endpoint reaches the key resolver', () => {
  it('passes each slot’s OWN endpoint, not the base one', () => {
    const seen: Array<{ provider: string; apiBaseURL?: string }> = [];
    const tierSet: TierSet = {
      fast: { provider: 'openai', model_id: 'llama-3.3-70b', api_base_url: 'https://api.groq.com/openai/v1' },
    };
    enrichTierSetCreds(tierSet, 'anthropic', (provider, apiBaseURL) => {
      seen.push({ provider, ...(apiBaseURL !== undefined ? { apiBaseURL } : {}) });
      return undefined;
    });
    expect(seen).toEqual([{ provider: 'openai', apiBaseURL: 'https://api.groq.com/openai/v1' }]);
  });

  it('a Groq slot under a Mistral base is NOT handed the Mistral key', () => {
    // End-to-end through the real resolver — the assertion that would have caught
    // the orchestrator regression.
    vi.stubEnv('MISTRAL_API_KEY', 'mistral-secret');
    vi.stubEnv('GROQ_API_KEY', '');
    const tierSet: TierSet = {
      fast: { provider: 'openai', model_id: 'llama-3.3-70b', api_base_url: 'https://api.groq.com/openai/v1' },
    };
    const out = enrichTierSetCreds(tierSet, 'anthropic', (provider, apiBaseURL) =>
      resolveProviderApiKey({ provider, apiBaseURL, secretStore: null }));
    expect(out.fast?.api_key).toBeUndefined();
    vi.unstubAllEnvs();
  });
});

describe('enrichTierSetCreds (hybrid per-slot vault-key injection)', () => {
  // resolveKey stub: a fixed provider→key table so the helper stays pure +
  // table-testable without a real SecretStore.
  const keyFor: Record<string, string | undefined> = {
    anthropic: 'sk-ant-xxx',
    openai: 'sk-mistral-xxx',
  };
  const resolveKey = (p: string): string | undefined => keyFor[p];

  it('injects the target provider key into a CROSS-provider slot (no key in config.json)', () => {
    const tierSet: TierSet = {
      fast: { provider: 'openai', model_id: 'ministral-8b-2512', api_base_url: 'https://api.mistral.ai/v1' },
    };
    const out = enrichTierSetCreds(tierSet, 'anthropic', resolveKey);
    // base=anthropic, slot=openai → cross-provider → key injected in-memory.
    expect(out.fast).toEqual({
      provider: 'openai',
      model_id: 'ministral-8b-2512',
      api_base_url: 'https://api.mistral.ai/v1',
      api_key: 'sk-mistral-xxx',
    });
    // The INPUT slot is never mutated (config-on-disk stays key-less).
    expect(tierSet.fast).not.toHaveProperty('api_key');
  });

  it('leaves a SAME-provider slot untouched so the ambient client (+ its key) is reused', () => {
    const tierSet: TierSet = {
      balanced: { provider: 'anthropic', model_id: 'claude-sonnet-4-6' },
    };
    const out = enrichTierSetCreds(tierSet, 'anthropic', resolveKey);
    expect(out.balanced).toEqual({ provider: 'anthropic', model_id: 'claude-sonnet-4-6' });
    expect(out.balanced).not.toHaveProperty('api_key');
  });

  it('keeps an explicit api_key as-is (power-user / managed transform)', () => {
    const tierSet: TierSet = {
      deep: { provider: 'openai', model_id: 'mistral-large-2512', api_key: 'sk-explicit' },
    };
    const out = enrichTierSetCreds(tierSet, 'anthropic', resolveKey);
    expect(out.deep?.api_key).toBe('sk-explicit');
  });

  it('leaves a cross-provider slot key-less when nothing resolves (adapter surfaces 401 at request time)', () => {
    const tierSet: TierSet = {
      fast: { provider: 'custom', model_id: 'whatever', api_base_url: 'https://proxy.example' },
    };
    const out = enrichTierSetCreds(tierSet, 'anthropic', resolveKey); // no 'custom' in keyFor
    expect(out.fast).not.toHaveProperty('api_key');
    expect(out.fast?.model_id).toBe('whatever');
  });

  it('handles a full mixed tier_set + skips unset tiers', () => {
    const tierSet: TierSet = {
      fast: { provider: 'openai', model_id: 'ministral-3b-2512', api_base_url: 'https://api.mistral.ai/v1' },
      deep: { provider: 'anthropic', model_id: 'claude-opus-4-6' },
    };
    const out = enrichTierSetCreds(tierSet, 'anthropic', resolveKey);
    expect(out.fast?.api_key).toBe('sk-mistral-xxx');   // cross → injected
    expect(out.deep).not.toHaveProperty('api_key');     // same → untouched
    expect(out.balanced).toBeUndefined();               // unset → skipped
  });
});

// On a pool tier the control plane supplies the LLM key. A key the user stored in
// the vault must not stand in for it: before, a missing pool key let the user's own
// key run silently in its place, counted as pool usage. Managed BYOK (`hosted`) and
// self-host keep env > vault, because there the user supplies the key.
describe('resolveProviderApiKey — on a pool tier only the pool key counts', () => {
  const vault = (entries: Record<string, string>) => ({ resolve: (n: string) => entries[n] ?? null });
  const USER_KEYS = vault({ ANTHROPIC_API_KEY: USER_ANTHROPIC_KEY, MISTRAL_API_KEY: 'user-mistral', OPENAI_API_KEY: 'user-openai' });

  beforeEach(() => {
    vi.stubEnv('LYNOX_BILLING_TIER', '');
    vi.stubEnv('LYNOX_MANAGED_MODE', '');
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('MISTRAL_API_KEY', '');
    vi.stubEnv('OPENAI_API_KEY', '');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each(['managed', 'managed_pro', 'managed_max'])('%s without the pool key sends nothing, though the vault holds one', (tier) => {
    vi.stubEnv('LYNOX_BILLING_TIER', tier);
    expect(resolveProviderApiKey({ provider: 'anthropic', secretStore: USER_KEYS })).toBeUndefined();
    expect(resolveProviderApiKey({ provider: 'openai', apiBaseURL: 'https://api.mistral.ai/v1', secretStore: USER_KEYS })).toBeUndefined();
  });

  it('a pool tier named by the legacy alias is a pool tier too', () => {
    vi.stubEnv('LYNOX_MANAGED_MODE', 'eu');
    expect(resolveProviderApiKey({ provider: 'anthropic', secretStore: USER_KEYS })).toBeUndefined();
  });

  it('a pool tier takes the pool key from the environment over the vault', () => {
    vi.stubEnv('LYNOX_BILLING_TIER', 'managed');
    vi.stubEnv('MISTRAL_API_KEY', 'pool-mistral');
    expect(resolveProviderApiKey({ provider: 'openai', apiBaseURL: 'https://api.mistral.ai/v1', secretStore: USER_KEYS })).toBe('pool-mistral');
  });

  it('a pool tier does not take the SDK alias from the vault either', () => {
    vi.stubEnv('LYNOX_BILLING_TIER', 'managed');
    expect(resolveProviderApiKey({ provider: 'openai', secretStore: vault({ OPENAI_API_KEY: 'user-openai' }) })).toBeUndefined();
  });

  it('a pool tier refuses the legacy config key when the pool key is missing', () => {
    vi.stubEnv('LYNOX_BILLING_TIER', 'managed');
    expect(resolveProviderApiKey({ provider: 'anthropic', secretStore: null, userConfig: { api_key: LEGACY_ANTHROPIC_KEY } })).toBeUndefined();
  });

  it('managed BYOK (hosted) still uses the key the user stored', () => {
    vi.stubEnv('LYNOX_BILLING_TIER', 'hosted');
    expect(resolveProviderApiKey({ provider: 'anthropic', secretStore: USER_KEYS })).toBe(USER_ANTHROPIC_KEY);
    expect(resolveProviderApiKey({ provider: 'openai', apiBaseURL: 'https://api.mistral.ai/v1', secretStore: USER_KEYS })).toBe('user-mistral');
  });

  it('self-host still uses the vault, then the legacy config key', () => {
    expect(resolveProviderApiKey({ provider: 'openai', apiBaseURL: 'https://api.mistral.ai/v1', secretStore: USER_KEYS })).toBe('user-mistral');
    expect(resolveProviderApiKey({ provider: 'anthropic', secretStore: null, userConfig: { api_key: LEGACY_ANTHROPIC_KEY } })).toBe(LEGACY_ANTHROPIC_KEY);
  });
});
