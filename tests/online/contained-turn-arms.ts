/**
 * The target of the contained turn eval's Mistral arm, kept out of the eval so an offline test
 * (`tests/contained-turn-arms.test.ts`) holds it: the arm runs only with a key, so nothing else
 * would notice it drifting to a model or endpoint a Mistral chat does not use.
 */
import { MISTRAL_API_BASE, MISTRAL_MODEL_MAP } from '../../src/types/models.js';

/** The balanced slot on a Mistral host (models.ts › MISTRAL_MODEL_MAP), the model a chat starts on. */
export const MISTRAL_ARM = {
  model: MISTRAL_MODEL_MAP.balanced,
  provider: 'openai',
  apiBaseURL: MISTRAL_API_BASE,
} as const;
