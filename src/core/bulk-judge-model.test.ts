import { afterEach, describe, expect, it } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { JUDGE_MODELS, JUDGE_REASONING_FLOOR, JUDGE_REASONING_ROOM, NO_JUDGE_FOR_PROVIDER, judgeAxisOf, judgeModelId, judgeOutputBudget, resolveJudgeModel } from './bulk-judge.js';
import { judgeMaxOutputTokens } from './bulk-judge-rule.js';
import { REASONING_SUPPRESSION_MAX_TOKENS } from './openai-adapter.js';
import type { ExtractSchema } from './llm-helper.js';
import { setTierSetResolver } from './tier-resolver.js';
import { FIREWORKS_API_BASE, TIER_PRESETS } from './tier-presets.js';
import { MISTRAL_MODEL_MAP, MODEL_MAP, modelCapability, type TierSet } from '../types/index.js';

// The judge's model is set per provider, not taken from the provider's tier model: these tests pin
// that for every way a call can be served — standard per provider, and each hybrid preset.

const MISTRAL_BASE = 'https://api.mistral.ai/v1';
const ambient = { marker: 'ambient' } as unknown as Anthropic;
const uc = (over: Partial<{ max_tier: 'fast' | 'balanced' | 'deep'; blocked_model_ids: string[]; api_base_url: string }> = {}) => ({
  account_tier: undefined, max_tier: over.max_tier, blocked_model_ids: over.blocked_model_ids, api_base_url: over.api_base_url,
});
const hybrid = (preset: 'efficient' | 'balanced' | 'max-quality'): void => {
  // The preset's slots, with a key as the managed constraint would add one.
  const set = TIER_PRESETS[preset].tier_set;
  const withKeys = Object.fromEntries(Object.entries(set).map(([t, s]) => [t, { ...s, api_key: 'k' }])) as TierSet;
  setTierSetResolver({ routingMode: 'hybrid', tierSet: withKeys });
};

afterEach(() => { setTierSetResolver({ routingMode: 'standard', tierSet: null }); });

describe('the judge model per provider', () => {
  it('names models the catalog knows', () => {
    for (const id of Object.values(JUDGE_MODELS)) expect(modelCapability(id), id).toBeDefined();
  });

  it('pins Sonnet as the judge on Anthropic and Vertex, by its fixed id', () => {
    // The ids as literals: a test that reads them back from JUDGE_MODELS holds whatever it says.
    // Anthropic judges on Sonnet 5.5; Vertex stays on 4.6, the catalog has no Vertex entry for 5.5.
    expect(judgeModelId(uc(), 'fast', 'anthropic')).toBe('claude-sonnet-5-5');
    expect(judgeModelId(uc(), 'fast', 'vertex')).toBe('claude-sonnet-4-6');
    expect(modelCapability('claude-sonnet-5-5')?.tier).toBe('balanced');
    expect(modelCapability('claude-sonnet-4-6')?.tier).toBe('balanced');
  });

  it('judges on the pinned model on Anthropic and Vertex, with the ambient client', () => {
    expect(judgeModelId(uc(), 'fast', 'anthropic')).toBe(JUDGE_MODELS.anthropic);
    expect(judgeModelId(uc(), 'balanced', 'anthropic')).toBe(JUDGE_MODELS.anthropic);
    expect(judgeModelId(uc(), 'fast', 'vertex')).toBe(JUDGE_MODELS.vertex);
    const m = resolveJudgeModel(uc(), 'fast', ambient, 'anthropic')!;
    expect(m.modelId).toBe(JUDGE_MODELS.anthropic);
    expect(m.client).toBe(ambient);
  });

  it('judges on mistral-medium on a Mistral tenant, not on its fast model', () => {
    expect(MISTRAL_MODEL_MAP.fast).not.toBe(JUDGE_MODELS.mistral);
    expect(judgeModelId(uc({ api_base_url: MISTRAL_BASE }), 'fast', 'openai')).toBe(JUDGE_MODELS.mistral);
    // Served by the tenant's own client: the adapter sends the request's model id.
    const m = resolveJudgeModel(uc({ api_base_url: MISTRAL_BASE }), 'fast', ambient, 'openai')!;
    expect(m.modelId).toBe(JUDGE_MODELS.mistral);
    expect(m.client).toBe(ambient);
  });

  it.each(['efficient', 'balanced'] as const)('judges on Nemotron 3 Ultra under the %s preset, never on its fast slot', (preset) => {
    // The id as a literal: a test that reads it back from JUDGE_MODELS holds whatever it says.
    expect(JUDGE_MODELS.fireworks).toBe('accounts/fireworks/models/nemotron-3-ultra-nvfp4');
    expect(TIER_PRESETS[preset].tier_set.fast!.model_id).not.toBe(JUDGE_MODELS.fireworks);
    hybrid(preset);
    for (const tier of ['fast', 'balanced', 'deep'] as const) {
      expect(judgeModelId(uc(), tier, 'anthropic'), tier).toBe(JUDGE_MODELS.fireworks);
    }
    expect(resolveJudgeModel(uc(), 'fast', ambient, 'anthropic')).toMatchObject({ modelId: JUDGE_MODELS.fireworks });
  });

  it('judges on the pinned model under the max-quality preset, also from its fast slot', () => {
    hybrid('max-quality');
    expect(judgeModelId(uc(), 'deep', 'anthropic')).toBe(JUDGE_MODELS.anthropic);
    expect(judgeModelId(uc(), 'fast', 'anthropic')).toBe(JUDGE_MODELS.anthropic);
    expect(MODEL_MAP.fast).not.toBe(JUDGE_MODELS.anthropic);
  });

  it('gives no judge to a provider it has no decided model for', () => {
    expect(judgeModelId(uc({ api_base_url: 'https://llm.example.invalid/v1' }), 'fast', 'openai')).toBeNull();
    expect(judgeModelId(uc(), 'fast', 'openai')).toBeNull();
    expect(judgeModelId(uc({ api_base_url: 'https://proxy.example.invalid' }), 'fast', 'custom')).toBeNull();
    expect(resolveJudgeModel(uc(), 'fast', ambient, 'custom')).toBe(NO_JUDGE_FOR_PROVIDER);
  });

  it('refuses a blocked judge model instead of falling back', () => {
    expect(judgeModelId(uc({ blocked_model_ids: [JUDGE_MODELS.anthropic] }), 'balanced', 'anthropic')).toBeNull();
    // The operator's refusal, not the provider's: the run halts as `judgeModel` (null), not `judgeProvider`.
    expect(resolveJudgeModel(uc({ blocked_model_ids: [JUDGE_MODELS.anthropic] }), 'balanced', ambient, 'anthropic')).toBeNull();
    expect(judgeModelId(uc({ blocked_model_ids: [JUDGE_MODELS.mistral], api_base_url: MISTRAL_BASE }), 'fast', 'openai')).toBeNull();
    expect(judgeModelId(uc({ blocked_model_ids: [JUDGE_MODELS.vertex] }), 'fast', 'vertex')).toBeNull();
    // The list holds prefixes: blocking Sonnet as a family blocks the judge on both providers.
    expect(judgeModelId(uc({ blocked_model_ids: ['claude-sonnet'] }), 'fast', 'anthropic')).toBeNull();
    expect(judgeModelId(uc({ blocked_model_ids: ['claude-sonnet'] }), 'fast', 'vertex')).toBeNull();
    // A prefix entry for Sonnet 5 also covers Sonnet 5.5: the Anthropic judge is blocked, Vertex's is not.
    expect(judgeModelId(uc({ blocked_model_ids: ['claude-sonnet-5'] }), 'fast', 'anthropic')).toBeNull();
    expect(judgeModelId(uc({ blocked_model_ids: ['claude-sonnet-5'] }), 'fast', 'vertex')).toBe(JUDGE_MODELS.vertex);
    // The Anthropic judge is no longer the balanced chat model: blocking only that one leaves the judge.
    expect(MODEL_MAP.balanced).not.toBe(JUDGE_MODELS.anthropic);
    expect(judgeModelId(uc({ blocked_model_ids: [MODEL_MAP.balanced] }), 'fast', 'anthropic')).toBe(JUDGE_MODELS.anthropic);
    // A blocked chat model that is not the judge's leaves it alone: the judge still judges.
    expect(MODEL_MAP.fast).not.toBe(JUDGE_MODELS.anthropic);
    expect(judgeModelId(uc({ blocked_model_ids: [MODEL_MAP.fast] }), 'fast', 'anthropic')).toBe(JUDGE_MODELS.anthropic);
  });

  it('refuses a judge model above max_tier', () => {
    // mistral-medium is in the deep band; Nemotron has no band and counts as deep.
    expect(modelCapability(JUDGE_MODELS.mistral)?.tier).toBe('deep');
    for (const max of ['fast', 'balanced'] as const) {
      expect(judgeModelId(uc({ max_tier: max, api_base_url: MISTRAL_BASE }), 'fast', 'openai'), max).toBeNull();
    }
    expect(judgeModelId(uc({ max_tier: 'deep', api_base_url: MISTRAL_BASE }), 'fast', 'openai')).toBe(JUDGE_MODELS.mistral);
    hybrid('efficient');
    expect(modelCapability(JUDGE_MODELS.fireworks)?.tier).toBeNull();
    expect(judgeModelId(uc({ max_tier: 'balanced' }), 'fast', 'anthropic')).toBeNull();
    // The operator's refusal, not the provider's: null, so the run halts as `judgeModel`.
    expect(resolveJudgeModel(uc({ max_tier: 'balanced' }), 'fast', ambient, 'anthropic')).toBeNull();
    expect(judgeModelId(uc({ max_tier: 'deep' }), 'fast', 'anthropic')).toBe(JUDGE_MODELS.fireworks);
    setTierSetResolver({ routingMode: 'standard', tierSet: null });
    // Sonnet is in the balanced band: a `fast` cap refuses it on both, `balanced` lets it judge.
    for (const provider of ['anthropic', 'vertex'] as const) {
      expect(judgeModelId(uc({ max_tier: 'fast' }), 'deep', provider), provider).toBeNull();
      expect(resolveJudgeModel(uc({ max_tier: 'fast' }), 'deep', ambient, provider), provider).toBeNull();
      expect(judgeModelId(uc({ max_tier: 'balanced' }), 'deep', provider), provider).toBe(JUDGE_MODELS[provider]);
    }
  });
});

describe('judgeAxisOf', () => {
  it('reads the endpoint on the OpenAI wire, the slot before the base', () => {
    expect(judgeAxisOf({ provider: 'openai', apiBaseURL: FIREWORKS_API_BASE }, MISTRAL_BASE)).toBe('fireworks');
    expect(judgeAxisOf({ provider: 'openai', apiBaseURL: undefined }, MISTRAL_BASE)).toBe('mistral');
    // A Mistral slot's client never falls back to the base's endpoint: without its own, no judge.
    expect(judgeAxisOf({ provider: 'mistral', apiBaseURL: undefined }, MISTRAL_BASE)).toBeNull();
    expect(judgeAxisOf({ provider: 'openai', apiBaseURL: 'https://api.fireworks.ai.example.invalid/v1' }, undefined)).toBeNull();
    expect(judgeAxisOf({ provider: 'openai', apiBaseURL: 'not a url' }, undefined)).toBeNull();
  });

  it('gives no judge to a plain-text endpoint', () => {
    expect(judgeAxisOf({ provider: 'openai', apiBaseURL: 'https://api.fireworks.ai/inference/v1' }, undefined)).toBe('fireworks');
    expect(judgeAxisOf({ provider: 'openai', apiBaseURL: 'http://api.fireworks.ai/inference/v1' }, undefined)).toBeNull();
    expect(judgeAxisOf({ provider: 'openai', apiBaseURL: undefined }, 'http://api.mistral.ai/v1')).toBeNull();
  });

  it('gives a Mistral slot the Mistral judge only on Mistral\'s own endpoint', () => {
    expect(judgeAxisOf({ provider: 'mistral', apiBaseURL: MISTRAL_BASE }, undefined)).toBe('mistral');
    expect(judgeAxisOf({ provider: 'mistral', apiBaseURL: 'http://api.mistral.ai/v1' }, undefined)).toBeNull();
    expect(judgeAxisOf({ provider: 'mistral', apiBaseURL: 'https://proxy.example.invalid/v1' }, undefined)).toBeNull();
  });
});

describe('judgeOutputBudget', () => {
  // A thinking-only model, as a decided judge may be.
  const THINKING = 'accounts/fireworks/models/glm-5p3';
  const small: ExtractSchema = { type: 'object', properties: { label: { type: 'string', enum: ['a', 'b'] } } };

  it('lifts a thinking-only judge above the budget it comes back empty at', () => {
    const silent = modelCapability(THINKING)!.thinkingOnly!.emptyAtOrBelow;
    expect(judgeMaxOutputTokens(small)).toBeLessThanOrEqual(silent);
    expect(judgeOutputBudget(THINKING, small)).toBe(judgeMaxOutputTokens(small) + silent * 4);
  });

  it('gives the Fireworks judge its measured room to reason, above the bound where reasoning is switched off', () => {
    // It reasons unless told not to: small utility calls get `'none'`, the judge must not.
    expect(modelCapability(JUDGE_MODELS.fireworks)?.defaultReasoningEffort).toBe('none');
    expect(modelCapability(JUDGE_MODELS.fireworks)?.thinkingOnly).toBeUndefined();
    // The floor as a literal: on a small rule a lower budget cuts off answers measured to need it.
    expect(judgeOutputBudget(JUDGE_MODELS.fireworks, small)).toBe(16_000);
    expect(judgeOutputBudget(JUDGE_MODELS.fireworks, small)).toBeGreaterThan(REASONING_SUPPRESSION_MAX_TOKENS);
    // The two SEO fields of a store rule: their own bound plus the room is far below the floor.
    const seo: ExtractSchema = { type: 'object', properties: { seo_title: { type: 'string', maxLength: 70 }, seo_description: { type: 'string', maxLength: 320 } } };
    expect(judgeMaxOutputTokens(seo) + 2048).toBeLessThan(16_000);
    expect(judgeOutputBudget(JUDGE_MODELS.fireworks, seo)).toBe(16_000);
  });

  it('keeps the room on top of a bound that is already above the floor', () => {
    // A rewritten description: the verdict itself is long, and the reasoning comes on top of it.
    const html: ExtractSchema = { type: 'object', properties: { descriptionHtml: { type: 'string', maxLength: 20_000 } } };
    expect(judgeMaxOutputTokens(html)).toBeGreaterThanOrEqual(16_000);
    expect(judgeOutputBudget(JUDGE_MODELS.fireworks, html)).toBe(judgeMaxOutputTokens(html) + 2048);
  });

  it('leaves every other judge on the schema bound, the 5.5 models included', () => {
    // Measured 2026-12-11 on the same rules: neither 5.5 model reasons before its verdict there.
    for (const id of [JUDGE_MODELS.anthropic, JUDGE_MODELS.vertex, JUDGE_MODELS.mistral, 'claude-sonnet-5-5', 'claude-haiku-5-5']) {
      expect(modelCapability(id)?.thinkingOnly, id).toBeUndefined();
      expect(JUDGE_REASONING_ROOM[id], id).toBeUndefined();
      expect(JUDGE_REASONING_FLOOR[id], id).toBeUndefined();
      expect(judgeOutputBudget(id, small), id).toBe(judgeMaxOutputTokens(small));
    }
  });

  it('adds the room to think on top of a large schema bound too', () => {
    // Its thinking counts against the same budget: a large verdict still needs the room.
    const large: ExtractSchema = { type: 'object', properties: { body: { type: 'string', maxLength: 4000 } } };
    expect(judgeMaxOutputTokens(large)).toBeGreaterThan(modelCapability(THINKING)!.thinkingOnly!.emptyAtOrBelow);
    const silent = modelCapability(THINKING)!.thinkingOnly!.emptyAtOrBelow;
    expect(judgeOutputBudget(THINKING, large)).toBe(judgeMaxOutputTokens(large) + silent * 4);
  });
});
