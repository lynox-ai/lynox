import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const tokenProvider = vi.hoisted(() => vi.fn(async () => 'google-access-token-placeholder'));
vi.mock('./vertex-oauth.js', () => ({ createVertexOAuthProvider: () => tokenProvider }));

import { createLLMClient, GOOGLE_VERTEX_AUTH_NOT_GOOGLE_BASE, isGoogleApiBase } from './llm-client.js';
import { OpenAIAdapter } from './openai-adapter.js';

/**
 * `auth: google-vertex` on the OpenAI-compatible wire sends a Google access token as the Bearer. The
 * client is built for a Google endpoint only; for any other address it is a client that refuses
 * at its first request, so neither a token is minted nor anything sent.
 */
describe('createLLMClient — auth: google-vertex sends its token to a Google endpoint only', () => {
  const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));

  beforeEach(() => {
    tokenProvider.mockClear();
    fetchSpy.mockClear();
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubEnv('LYNOX_SHOPIFY_EXCHANGE', '');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const googleSignIn = (apiBaseURL: string | undefined) =>
    createLLMClient({ provider: 'openai', openaiAuth: 'google-vertex', apiBaseURL, openaiModelId: 'm' });

  it('says why at the first request, in the agreed words', () => {
    expect(GOOGLE_VERTEX_AUTH_NOT_GOOGLE_BASE).toBe(
      'Nothing was sent: this provider is set to auth: google-vertex, which sends a Google access token, and its address is not a Google API address. '
      + 'Use a Vertex AI endpoint (https://…googleapis.com or https://…prediction.vertexai.goog) for it, '
      + 'or set its auth to static and give it an API key.',
    );
  });

  it.each([
    ['api.anthropic.com', 'https://api.anthropic.com/v1'],
    ['another provider', 'https://api.mistral.ai/v1'],
    ['a host that only contains the Google name', 'https://aiplatform.googleapis.com.example.com/v1'],
    ['a host ending in the name without its dot', 'https://evilgoogleapis.com/v1'],
    ['another name under .goog', 'https://example.vertexai.goog/v1'],
    ['a dedicated-endpoint name without its dot', 'https://evilprediction.vertexai.goog/v1'],
    ['the Google name in the path', 'https://proxy.example.com/aiplatform.googleapis.com/v1'],
    ['plain http to Google', 'http://aiplatform.googleapis.com/v1'],
    ['no address', undefined],
    ['an address that does not parse', 'not a url'],
  ])('refuses %s and sends nothing, not even for a token', async (_label, base) => {
    const client = googleSignIn(base);
    expect(client instanceof OpenAIAdapter).toBe(false);
    expect(() => client.messages.create({ model: 'm', max_tokens: 1, messages: [] })).toThrow(GOOGLE_VERTEX_AUTH_NOT_GOOGLE_BASE);
    expect(() => client.beta.messages.stream({ model: 'm', max_tokens: 1, messages: [] })).toThrow(GOOGLE_VERTEX_AUTH_NOT_GOOGLE_BASE);
    await Promise.resolve();
    expect(tokenProvider).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['the global Vertex endpoint', 'https://aiplatform.googleapis.com/v1/projects/p/locations/global/endpoints/openapi'],
    ['a regional Vertex endpoint', 'https://europe-west4-aiplatform.googleapis.com/v1/projects/p/locations/europe-west4/endpoints/openapi'],
    ['a Google host in capitals', 'https://AIPLATFORM.GoogleAPIs.com/v1'],
    ['a Vertex AI dedicated endpoint', 'https://1234567890.europe-west4-987654321.prediction.vertexai.goog/v1/projects/p/locations/europe-west4/endpoints/1234567890'],
  ])('CONTROL: builds the client for %s', (_label, base) => {
    expect(googleSignIn(base) instanceof OpenAIAdapter).toBe(true);
  });

  it('CONTROL: an API key is still sent to a non-Google address without auth: google-vertex', () => {
    expect(createLLMClient({ provider: 'openai', apiKey: 'placeholder-key', apiBaseURL: 'https://api.mistral.ai/v1', openaiModelId: 'm' }) instanceof OpenAIAdapter).toBe(true);
  });

  it('reads the host, not the text of the address', () => {
    expect(isGoogleApiBase('https://googleapis.com')).toBe(true);
    expect(isGoogleApiBase('https://user@aiplatform.googleapis.com/v1')).toBe(true);
    expect(isGoogleApiBase('https://aiplatform.googleapis.com@proxy.example.com/v1')).toBe(false);
    expect(isGoogleApiBase('https://proxy.example.com#.googleapis.com')).toBe(false);
    expect(isGoogleApiBase('https://proxy.example.com?.googleapis.com')).toBe(false);
    expect(isGoogleApiBase('')).toBe(false);
  });
});
