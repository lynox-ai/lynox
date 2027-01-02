import { describe, it, expect } from 'vitest';
import { refusedProviderClass } from '../src/core/contained-providers.js';
import { getOpenAIModelMap, modelCapability } from '../src/types/models.js';
import { MISTRAL_ARM } from './online/contained-turn-arms.js';

// The online Mistral arm runs only with a key; these hold offline that it measures what a contained
// chat on a Mistral instance would run on, and the class the contained provider list refuses.
describe('the Mistral arm of the contained turn eval', () => {
  it('runs on the balanced model the endpoint resolves a chat to', () => {
    expect(getOpenAIModelMap(MISTRAL_ARM.apiBaseURL)?.balanced).toBe(MISTRAL_ARM.model);
  });

  it('talks to the model over the provider the catalog names for it', () => {
    expect(modelCapability(MISTRAL_ARM.model)?.provider).toBe(MISTRAL_ARM.provider);
  });

  it('targets the provider class the contained list refuses as Mistral', () => {
    expect(refusedProviderClass({ wire: 'openai', provider: MISTRAL_ARM.provider, baseURL: MISTRAL_ARM.apiBaseURL, apiKey: 'k' })).toBe('mistral');
  });
});
