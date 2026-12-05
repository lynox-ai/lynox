import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { createLLMClient, clientForTierSnapshot, STORED_KEY_NOT_ANTHROPIC } from './llm-client.js';
import { OpenAIAdapter } from './openai-adapter.js';
import {
  ANTHROPIC_KEY_PREFIX, recordEngineAnthropicEnvCopy, resetEngineAnthropicEnvCopyForTests,
} from './llm/anthropic-key-shape.js';

/**
 * Every Anthropic client is built in `createLLMClient`, so the key-form rule sits there once: a key
 * that is not an Anthropic key does not go to api.anthropic.com, whichever source handed it over.
 * One case per source as it reaches the client; the only exception is a key the user set in the
 * environment. A refused client sends nothing and says why at its first request.
 */
describe('createLLMClient — a key of another form is not sent to api.anthropic.com, from any source', () => {
  const FOREIGN = 'placeholder-other-provider-key-00000000000';
  const ANTHROPIC_SHAPED = `${ANTHROPIC_KEY_PREFIX}${'A'.repeat(40)}`;
  const PROXY = 'https://llm-proxy.example.com';

  /** The refusal is thrown at the first request; a refused client carries no SDK key at all. */
  function expectRefused(client: Anthropic): void {
    expect((client as unknown as { apiKey?: unknown }).apiKey).toBeUndefined();
    expect(() => client.messages.create({ model: 'm', max_tokens: 1, messages: [] })).toThrow(STORED_KEY_NOT_ANTHROPIC);
  }

  function expectSends(client: Anthropic, key: string): void {
    expect((client as unknown as { apiKey?: unknown }).apiKey).toBe(key);
  }

  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('ANTHROPIC_BASE_URL', '');
    vi.stubEnv('LYNOX_SHOPIFY_EXCHANGE', '');
    resetEngineAnthropicEnvCopyForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetEngineAnthropicEnvCopyForTests();
  });

  it('says why at the first request, in the agreed words', () => {
    expect(STORED_KEY_NOT_ANTHROPIC).toBe(
      'Nothing was sent: the key stored for Anthropic is not an Anthropic key. '
      + 'Save your Anthropic key in Settings → Configuration, or store this key under the provider it belongs to.',
    );
  });

  it('refuses a key from config.json, as the raw api_key readers hand it over', () => {
    expectRefused(createLLMClient({ provider: 'anthropic', apiKey: FOREIGN }));
  });

  it('refuses a key read from the vault and passed on', () => {
    expectRefused(createLLMClient({ provider: 'anthropic', apiKey: FOREIGN, apiBaseURL: 'https://api.anthropic.com' }));
  });

  it('refuses a profile key on the Anthropic provider', () => {
    expectRefused(createLLMClient({ provider: 'anthropic', apiKey: FOREIGN, apiBaseURL: 'https://api.anthropic.com/' }));
  });

  it('refuses a tier slot key on the Anthropic provider', () => {
    const ambient = createLLMClient({ provider: 'anthropic', apiKey: ANTHROPIC_SHAPED });
    expectRefused(clientForTierSnapshot({ provider: 'anthropic', modelId: 'claude-test', apiKey: FOREIGN }, ambient, 'openai'));
  });

  it('refuses the engine\'s environment copy, also when a caller names api.anthropic.com without a key', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', FOREIGN);
    recordEngineAnthropicEnvCopy(FOREIGN);
    expectRefused(createLLMClient({ provider: 'anthropic' }));
    expectRefused(createLLMClient({ provider: 'anthropic', apiBaseURL: 'https://api.anthropic.com' }));
  });

  it('refuses toward api.anthropic.com named with a trailing dot or in capitals', () => {
    expectRefused(createLLMClient({ provider: 'anthropic', apiKey: FOREIGN, apiBaseURL: 'https://API.anthropic.com./' }));
  });

  it('refuses a key of another form on the OpenAI-compatible wire to api.anthropic.com', () => {
    expectRefused(createLLMClient({ provider: 'openai', apiKey: FOREIGN, apiBaseURL: 'https://api.anthropic.com/v1', openaiModelId: 'm' }));
    const ambient = createLLMClient({ provider: 'anthropic', apiKey: ANTHROPIC_SHAPED });
    expectRefused(clientForTierSnapshot({ provider: 'openai', modelId: 'm', apiKey: FOREIGN, apiBaseURL: 'https://api.anthropic.com/v1' }, ambient, 'anthropic'));
  });

  it('CONTROL: an OpenAI-compatible client without a base URL is built at boot, whatever the key', () => {
    expect(createLLMClient({ provider: 'openai', apiKey: FOREIGN }) instanceof OpenAIAdapter).toBe(true);
    expect(createLLMClient({ provider: 'openai' }) instanceof OpenAIAdapter).toBe(true);
  });

  it('CONTROL: the OpenAI-compatible wire sends a key of another form to another host, and an Anthropic key to Anthropic', () => {
    expect(createLLMClient({ provider: 'openai', apiKey: FOREIGN, apiBaseURL: 'https://api.mistral.ai/v1', openaiModelId: 'm' }) instanceof OpenAIAdapter).toBe(true);
    expect(createLLMClient({ provider: 'openai', apiKey: ANTHROPIC_SHAPED, apiBaseURL: 'https://api.anthropic.com/v1', openaiModelId: 'm' }) instanceof OpenAIAdapter).toBe(true);
  });

  it('CONTROL: sends an Anthropic key', () => {
    expectSends(createLLMClient({ provider: 'anthropic', apiKey: ANTHROPIC_SHAPED }), ANTHROPIC_SHAPED);
  });

  it('CONTROL: sends a key of another form to a proxy, named in the call or by ANTHROPIC_BASE_URL', () => {
    expectSends(createLLMClient({ provider: 'anthropic', apiKey: FOREIGN, apiBaseURL: PROXY }), FOREIGN);
    vi.stubEnv('ANTHROPIC_BASE_URL', PROXY);
    expectSends(createLLMClient({ provider: 'anthropic', apiKey: FOREIGN }), FOREIGN);
  });

  it('CONTROL: sends a key the user set in the environment, whatever its form', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', FOREIGN);
    expectSends(createLLMClient({ provider: 'anthropic' }), FOREIGN);
  });

  it('CONTROL: a client without any key is built as before', () => {
    const client = createLLMClient({ provider: 'anthropic' });
    expect((client as unknown as { apiKey?: unknown }).apiKey).toBeNull();
  });
});
