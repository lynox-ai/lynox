import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setDataDir, reloadConfig } from './config.js';
import { PROVIDER_SWITCH_HELD, recordProviderSwitchConsent } from './exchange-provider-reset.js';
import { Agent } from './agent.js';
import { callForStructuredJson } from './llm-helper.js';
import { createHaikuLLMCaller } from '../integrations/inbox/classifier/llm.js';
import { createLLMClient } from './llm-client.js';

// While the owner has not decided on the switch from Mistral to Anthropic, no path sends to a
// model. The hold sits where every model client is built (llm-client.ts), so each class of caller
// gets a client that sends nothing: a chat, a scheduled run, a workflow and a bulk run all run an
// Agent; titles, compaction and extraction go through the helper; the inbox classifier keeps its
// own client from boot. Each class is shown here through its real builder, before and after the
// owner's decision.

const MISTRAL = { provider: 'openai', api_base_url: 'https://api.eu.mistral.ai/v1', openai_model_id: 'mistral-large-2512' };
const POOL_KEY = 'sk-ant-pool-test';
const REQUEST = { model: 'm', max_tokens: 1, messages: [] };

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-provider-held-paths-'));
  setDataDir(dir);
  writeFileSync(join(dir, 'config.json'), JSON.stringify(MISTRAL));
  reloadConfig();
  vi.stubEnv('LYNOX_SHOPIFY_EXCHANGE', '1');
  vi.stubEnv('LYNOX_BILLING_TIER', 'managed');
  vi.stubEnv('ANTHROPIC_API_KEY', POOL_KEY);
  vi.stubEnv('MISTRAL_API_KEY', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  setDataDir(null);
  reloadConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('every class of model caller is held until the owner decides', () => {
  it('an Agent (chat, scheduled runs, workflows, bulk) on either wire', () => {
    for (const cfg of [{ provider: 'anthropic' as const, apiKey: POOL_KEY }, { provider: 'openai' as const, apiKey: 'k', apiBaseURL: MISTRAL.api_base_url, openaiModelId: MISTRAL.openai_model_id }]) {
      const agent = new Agent({ name: 'held', model: 'claude-sonnet-4-6', ...cfg });
      const client = (agent as unknown as { client: ReturnType<typeof createLLMClient> }).client;
      expect(() => client.beta.messages.stream(REQUEST), cfg.provider).toThrow(PROVIDER_SWITCH_HELD);
      expect(() => client.messages.create(REQUEST), cfg.provider).toThrow(PROVIDER_SWITCH_HELD);
    }
  });

  it('a helper call (titles, compaction, extraction)', async () => {
    await expect(callForStructuredJson({ system: 's', user: 'u', schema: { type: 'object', properties: {} } })).rejects.toThrow(PROVIDER_SWITCH_HELD);
  });

  it('the inbox classifier', async () => {
    await expect(createHaikuLLMCaller({ apiKey: POOL_KEY })({ system: 's', user: 'u' })).rejects.toThrow(PROVIDER_SWITCH_HELD);
  });

  it('after the decision none of them is held any more (positive control)', async () => {
    recordProviderSwitchConsent('owner');
    // The pick still names Mistral until the boot or the route moves it; the clients for it are
    // then refused by the provider list in its own words, so the hold's text is gone.
    const agent = new Agent({ name: 'free', model: 'claude-sonnet-4-6', provider: 'openai', apiKey: 'k', apiBaseURL: MISTRAL.api_base_url, openaiModelId: MISTRAL.openai_model_id });
    const client = (agent as unknown as { client: ReturnType<typeof createLLMClient> }).client;
    expect(() => client.messages.create(REQUEST)).toThrow();
    expect(() => client.messages.create(REQUEST)).not.toThrow(PROVIDER_SWITCH_HELD);
    await expect(callForStructuredJson({ system: 's', user: 'u', schema: { type: 'object', properties: {} }, client: createLLMClient({ provider: 'openai', apiKey: 'k', apiBaseURL: MISTRAL.api_base_url }) })).rejects.not.toThrow(PROVIDER_SWITCH_HELD);
  });
});
