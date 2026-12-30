import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setDataDir, reloadConfig, loadConfig } from './config.js';
import {
  resetProviderOffList, readProviderResetNotice, clearProviderResetNotice,
  recordProviderSwitchConsent, clearProviderSwitchConsent, providerSwitchConsented, providerSwitchHeld,
} from './exchange-provider-reset.js';
import { refusedProviderClass } from './contained-providers.js';

// No preset the engine ships pins Mistral today; a test one stands for the next that would.
vi.mock('./tier-presets.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./tier-presets.js')>();
  return {
    ...real,
    expandTierPreset: (name: string) => name === 'test-mistral-deep'
      ? { routing_mode: 'hybrid' as const, tier_set: { deep: { provider: 'mistral', model_id: 'mistral-large-2512' } } }
      : real.expandTierPreset(name),
  };
});

// An instance that picked Mistral in Settings gets the Shopify exchange. Left alone, no model call
// goes out and the page asks a managed customer for an Anthropic key of their own. The engine puts
// the pick back on Anthropic at boot once the owner has decided on the switch, and keeps a notice of
// it for the line the page shows. Most blocks below are about that move, so the setup stamps the
// owner's decision; the block "held until the owner decides" takes it away again.

const MISTRAL = { provider: 'openai', api_base_url: 'https://api.eu.mistral.ai/v1', openai_model_id: 'mistral-large-2512' };
const POOL_KEY = 'sk-ant-pool-test';

let dir: string;

function writeConfig(cfg: Record<string, unknown>): void {
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg));
}
function readConfig(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, 'config.json'), 'utf-8')) as Record<string, unknown>;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-provider-reset-'));
  setDataDir(dir);
  reloadConfig();
  vi.stubEnv('LYNOX_SHOPIFY_EXCHANGE', '1');
  vi.stubEnv('LYNOX_BILLING_TIER', 'managed');
  vi.stubEnv('ANTHROPIC_API_KEY', POOL_KEY);
  vi.stubEnv('MISTRAL_API_KEY', '');
  recordProviderSwitchConsent('owner');
});
afterEach(() => {
  vi.unstubAllEnvs();
  setDataDir(null);
  reloadConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('a Mistral pick on an instance that gets the Shopify exchange', () => {
  it('goes back to Anthropic, keeps the rest of the config and records the notice', () => {
    writeConfig({ ...MISTRAL, default_tier: 'fast', api_key: 'mistral-key-staged', llm_mode: 'eu-sovereign' });
    const notice = resetProviderOffList(new Date('2026-11-13T12:00:00Z'));

    expect(notice).toEqual({ from: 'Mistral', at: '2026-11-13T12:00:00.000Z' });
    expect(readConfig()).toEqual({ provider: 'anthropic', default_tier: 'fast' });
    expect(readProviderResetNotice()).toEqual(notice);
  });

  it('then runs on Anthropic with the pool key, which the provider list lets through', () => {
    writeConfig(MISTRAL);
    resetProviderOffList();
    reloadConfig();
    const cfg = loadConfig();

    expect(cfg.provider).toBe('anthropic');
    expect(cfg.api_key).toBe(POOL_KEY);
    expect(refusedProviderClass({ wire: 'anthropic', provider: 'anthropic', baseURL: cfg.api_base_url, apiKey: cfg.api_key })).toBeNull();
  });

  it('keeps a stored key that is the pool key itself', () => {
    writeConfig({ ...MISTRAL, api_key: POOL_KEY });
    resetProviderOffList();
    expect(readConfig()['api_key']).toBe(POOL_KEY);
  });

  it('reads the global Mistral endpoint as Mistral too', () => {
    writeConfig({ ...MISTRAL, api_base_url: 'https://api.mistral.ai/v1' });
    expect(resetProviderOffList()).not.toBeNull();
    expect(readConfig()['provider']).toBe('anthropic');
  });
});

describe('a tier slot or a preset on Mistral', () => {
  const FIREWORKS = 'https://api.fireworks.ai/inference/v1';

  it('drops a slot that names the registry\'s Mistral, and one on a Mistral host; the other slots stay', () => {
    writeConfig({ provider: 'anthropic', routing_mode: 'hybrid', tier_set: {
      deep: { provider: 'mistral', model_id: 'mistral-large-2512' },
      fast: { provider: 'openai', model_id: 'mistral-small', api_base_url: 'https://api.eu.mistral.ai/v1' },
      balanced: { provider: 'openai', model_id: 'glm-5', api_base_url: FIREWORKS },
    } });
    const notice = resetProviderOffList(new Date('2026-12-09T12:00:00Z'));
    expect(notice).toEqual({ from: 'Mistral', at: '2026-12-09T12:00:00.000Z' });
    expect(readConfig()).toEqual({ provider: 'anthropic', routing_mode: 'hybrid', tier_set: {
      balanced: { provider: 'openai', model_id: 'glm-5', api_base_url: FIREWORKS },
    } });
  });

  it('drops the tier set once its last slot goes, and resets a Mistral provider in the same pass', () => {
    writeConfig({ ...MISTRAL, routing_mode: 'hybrid', tier_set: { deep: { provider: 'mistral', model_id: 'mistral-large-2512' } } });
    expect(resetProviderOffList()).not.toBeNull();
    expect(readConfig()).toEqual({ provider: 'anthropic', routing_mode: 'hybrid' });
  });

  it('drops a preset that pins a slot to Mistral, and keeps one that does not', () => {
    writeConfig({ provider: 'anthropic', tier_preset: 'test-mistral-deep' });
    expect(resetProviderOffList()).not.toBeNull();
    expect(readConfig()).toEqual({ provider: 'anthropic' });
    writeConfig({ provider: 'anthropic', tier_preset: 'efficient' });
    expect(resetProviderOffList()).toBeNull();
    expect(readConfig()).toEqual({ provider: 'anthropic', tier_preset: 'efficient' });
  });

  it('writes no notice where the dropped slot falls back to a provider that is not Anthropic, and clears one from an earlier boot', () => {
    writeConfig(MISTRAL);
    expect(resetProviderOffList()).not.toBeNull();
    expect(readProviderResetNotice()).not.toBeNull();
    writeConfig({ provider: 'openai', api_base_url: FIREWORKS, openai_model_id: 'glm-5', routing_mode: 'hybrid', tier_set: { deep: { provider: 'mistral', model_id: 'mistral-large-2512' } } });
    expect(resetProviderOffList()).toBeNull();
    expect(readConfig()).toEqual({ provider: 'openai', api_base_url: FIREWORKS, openai_model_id: 'glm-5', routing_mode: 'hybrid' });
    expect(readProviderResetNotice()).toBeNull();
  });

  it('keeps a preset that pins no Mistral when it drops a stored slot; no line where the preset\'s slot runs the tier off Anthropic', () => {
    vi.stubEnv('LYNOX_MANAGED_FIREWORKS_ENABLED', 'true');
    vi.stubEnv('FIREWORKS_API_KEY', 'fw-test');
    writeConfig({ provider: 'anthropic', tier_preset: 'efficient', tier_set: { deep: { provider: 'mistral', model_id: 'mistral-large-2512' } } });
    expect(resetProviderOffList()).toBeNull();
    expect(readConfig()).toEqual({ provider: 'anthropic', tier_preset: 'efficient' });
    expect(readProviderResetNotice()).toBeNull();
  });

  it('writes the line where managed hardening drops that preset slot and the tier falls to Anthropic', () => {
    writeConfig({ provider: 'anthropic', tier_preset: 'efficient', tier_set: { deep: { provider: 'mistral', model_id: 'mistral-large-2512' } } });
    expect(resetProviderOffList()).not.toBeNull();
    expect(readConfig()).toEqual({ provider: 'anthropic', tier_preset: 'efficient' });
    expect(readProviderResetNotice()).not.toBeNull();
  });

  it('keeps a preset whose Mistral tier an own slot overrides, and drops it once that slot is Mistral too', () => {
    const own = { deep: { provider: 'anthropic', model_id: 'claude-opus-5-5' } };
    writeConfig({ provider: 'anthropic', tier_preset: 'test-mistral-deep', tier_set: own });
    expect(resetProviderOffList()).toBeNull();
    expect(readConfig()).toEqual({ provider: 'anthropic', tier_preset: 'test-mistral-deep', tier_set: own });
    writeConfig({ provider: 'anthropic', tier_preset: 'test-mistral-deep', tier_set: { deep: { provider: 'mistral', model_id: 'mistral-large-2512' } } });
    expect(resetProviderOffList()).not.toBeNull();
    expect(readConfig()).toEqual({ provider: 'anthropic' });
  });

  it('reads a config with no provider as Anthropic, and writes the line', () => {
    writeConfig({ routing_mode: 'hybrid', tier_set: { deep: { provider: 'mistral', model_id: 'mistral-large-2512' } } });
    expect(resetProviderOffList()).not.toBeNull();
    expect(readConfig()).toEqual({ routing_mode: 'hybrid' });
    expect(readProviderResetNotice()).not.toBeNull();
  });

  it('writes no line where a dropped preset leaves its tier to a provider that is not Anthropic', () => {
    const fireworks = { provider: 'openai', api_base_url: FIREWORKS, openai_model_id: 'glm-5' };
    writeConfig({ ...fireworks, tier_preset: 'test-mistral-deep' });
    expect(resetProviderOffList()).toBeNull();
    expect(readConfig()).toEqual(fireworks);
  });

  it('writes the line where a dropped slot falls to a staying preset\'s Anthropic slot', () => {
    writeConfig({ provider: 'anthropic', tier_preset: 'max-quality', tier_set: { deep: { provider: 'mistral', model_id: 'mistral-large-2512' } } });
    expect(resetProviderOffList()).not.toBeNull();
    expect(readConfig()).toEqual({ provider: 'anthropic', tier_preset: 'max-quality' });
  });

  it('writes the line for a provider that moved to Anthropic, also where a preset stays', () => {
    writeConfig({ ...MISTRAL, tier_preset: 'efficient' });
    expect(resetProviderOffList()).not.toBeNull();
    expect(readConfig()).toEqual({ provider: 'anthropic', tier_preset: 'efficient' });
    expect(readProviderResetNotice()).not.toBeNull();
  });

  it('leaves a Mistral slot alone without the exchange', () => {
    vi.stubEnv('LYNOX_SHOPIFY_EXCHANGE', '');
    const cfg = { provider: 'anthropic', routing_mode: 'hybrid', tier_set: { deep: { provider: 'mistral', model_id: 'mistral-large-2512' } } };
    writeConfig(cfg);
    expect(resetProviderOffList()).toBeNull();
    expect(readConfig()).toEqual(cfg);
  });
});

describe('where nothing changes', () => {
  it('without the exchange: the Mistral pick stays, and a notice from an earlier boot goes', () => {
    writeConfig(MISTRAL);
    resetProviderOffList();
    writeConfig(MISTRAL);
    vi.stubEnv('LYNOX_SHOPIFY_EXCHANGE', '');
    expect(resetProviderOffList()).toBeNull();
    expect(readConfig()).toEqual(MISTRAL);
    expect(readProviderResetNotice()).toBeNull();
  });

  it('keeps a residency setting the Mistral tile did not stage', () => {
    writeConfig({ ...MISTRAL, llm_mode: 'standard' });
    resetProviderOffList();
    expect(readConfig()['llm_mode']).toBe('standard');
  });

  it('when the control plane does not supply the keys (self-host, BYOK)', () => {
    vi.stubEnv('LYNOX_BILLING_TIER', 'hosted');
    writeConfig(MISTRAL);
    expect(resetProviderOffList()).toBeNull();
    expect(readConfig()).toEqual(MISTRAL);
  });

  it('without an Anthropic key to run on', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    writeConfig(MISTRAL);
    expect(resetProviderOffList()).toBeNull();
    expect(readConfig()).toEqual(MISTRAL);
  });

  it('on Anthropic already, on another OpenAI-compatible host, or with no config at all', () => {
    writeConfig({ provider: 'anthropic' });
    expect(resetProviderOffList()).toBeNull();
    writeConfig({ provider: 'openai', api_base_url: 'https://api.groq.com/openai/v1', openai_model_id: 'x' });
    expect(resetProviderOffList()).toBeNull();
    rmSync(join(dir, 'config.json'));
    expect(resetProviderOffList()).toBeNull();
    expect(existsSync(join(dir, 'config.json'))).toBe(false);
    expect(readProviderResetNotice()).toBeNull();
  });

  it('a host that only names Mistral in its path is not Mistral', () => {
    writeConfig({ provider: 'openai', api_base_url: 'https://attacker.example.com/api.mistral.ai/v1', openai_model_id: 'x' });
    expect(resetProviderOffList()).toBeNull();
  });
});

describe('the notice', () => {
  it('ends when cleared, and clearing twice is fine', () => {
    writeConfig(MISTRAL);
    resetProviderOffList();
    clearProviderResetNotice();
    expect(readProviderResetNotice()).toBeNull();
    expect(() => clearProviderResetNotice()).not.toThrow();
  });

  it('reads anything but its own shape as none', () => {
    for (const raw of ['not json', 'null', '{"from":""}', '{"from":"","at":"2026-11-13T12:00:00.000Z"}', '{"from":"Mistral"}', '{"from":3,"at":"x"}']) {
      writeFileSync(join(dir, 'provider-reset.json'), raw);
      expect(readProviderResetNotice(), raw).toBeNull();
    }
  });
});

describe('held until the owner decides', () => {
  beforeEach(() => clearProviderSwitchConsent());

  it('leaves the pick, writes no notice and holds the instance while the owner has not decided', () => {
    writeConfig(MISTRAL);
    expect(resetProviderOffList()).toBeNull();
    expect(readConfig()).toEqual(MISTRAL);
    expect(readProviderResetNotice()).toBeNull();
    expect(providerSwitchHeld()).toBe(true);
  });

  it('holds a tier slot on Mistral too', () => {
    writeConfig({ provider: 'anthropic', tier_set: { fast: { provider: 'mistral', model_id: 'mistral-small-2603' } } });
    expect(providerSwitchHeld()).toBe(true);
    expect(resetProviderOffList()).toBeNull();
  });

  it('moves the pick once the decision is stamped, and only once', () => {
    writeConfig(MISTRAL);
    recordProviderSwitchConsent('owner', new Date('2026-12-29T18:00:00Z'));
    expect(providerSwitchHeld()).toBe(false);
    expect(resetProviderOffList()).not.toBeNull();
    expect(readConfig()).toEqual({ provider: 'anthropic' });
    clearProviderResetNotice();
    // The next boot finds no Mistral pick: nothing moves again, no line comes back.
    expect(resetProviderOffList()).toBeNull();
    expect(readProviderResetNotice()).toBeNull();
  });

  it('keeps the stamp on disk, with its first time and actor, across a reload', () => {
    recordProviderSwitchConsent('owner', new Date('2026-12-29T18:00:00Z'));
    recordProviderSwitchConsent('someone-else', new Date('2026-12-30T09:00:00Z'));
    reloadConfig();
    expect(providerSwitchConsented()).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, 'provider-consent.json'), 'utf-8'))).toEqual({ at: '2026-12-29T18:00:00.000Z', by: 'owner' });
  });

  it('ends the decision when the exchange is off, so a later turn-on asks again', () => {
    recordProviderSwitchConsent('owner');
    vi.stubEnv('LYNOX_SHOPIFY_EXCHANGE', '');
    expect(resetProviderOffList()).toBeNull();
    expect(providerSwitchConsented()).toBe(false);
    expect(existsSync(join(dir, 'provider-consent.json'))).toBe(false);
  });

  it('reads anything but a stamp with a time and an actor as no decision', () => {
    for (const raw of ['not json', 'null', '{}', '{"at":""}', '{"at":"","by":"owner"}', '{"at":"2026-12-29T18:00:00.000Z"}', '{"at":"2026-12-29T18:00:00.000Z","by":""}', '{"at":3,"by":"owner"}']) {
      writeFileSync(join(dir, 'provider-consent.json'), raw);
      expect(providerSwitchConsented(), raw).toBe(false);
    }
  });

  it('holds a config.json that exists and cannot be read, which the engine would load as {} on Anthropic', () => {
    for (const raw of ['not json', '{"provider":42}']) {
      writeFileSync(join(dir, 'config.json'), raw);
      expect(providerSwitchHeld(), raw).toBe(true);
    }
    recordProviderSwitchConsent('owner');
    expect(providerSwitchHeld(), 'decided').toBe(false);
    // The control: no file at all is no pick, not an unreadable one.
    clearProviderSwitchConsent();
    rmSync(join(dir, 'config.json'));
    expect(providerSwitchHeld(), 'no file').toBe(false);
  });

  it('holds nothing where the exchange cannot run Anthropic for the owner or nothing picks Mistral', () => {
    writeConfig({ provider: 'anthropic' });
    expect(providerSwitchHeld(), 'no Mistral pick').toBe(false);
    writeConfig(MISTRAL);
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    expect(providerSwitchHeld(), 'no Anthropic key').toBe(false);
    vi.stubEnv('ANTHROPIC_API_KEY', POOL_KEY);
    vi.stubEnv('LYNOX_SHOPIFY_EXCHANGE', '');
    expect(providerSwitchHeld(), 'exchange off').toBe(false);
  });
});
