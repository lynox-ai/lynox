import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  clampTier,
  modelCapability,
  oneMVariantBase,
  ownEntry,
  FALLBACK_CAPABILITY,
  modelIdExceedsMaxTier,
  getModelId,
  getContextWindow,
  getDefaultMaxTokens,
  getMaxContinuations,
  getOpenAIModelMap,
  setOpenAIModelResolver,
  effectiveContextWindow,
  resolveNativeContextWindow,
  normalizeTier,
  isModelProfile,
  MISTRAL_MODEL_MAP,
  MISTRAL_API_BASE,
  MODEL_CAPABILITIES,
  AGENT_CACHE_TTL,
  CACHE_TTL_WRITE_MULTIPLIER,
  CACHE_READ_MULTIPLIER,
  MODEL_MAP,
  CHARS_PER_TOKEN,
  getCharsPerToken,
  resolveBalancedModel,
  setBalancedModelResolver,
  getActiveBalancedModel,
  claudeModelRejectsManualThinking,
  isBlockedModelId,
  parseBlockedModelIds,
  isCaptureWeakModel,
  isDurableCaptureDegraded,
  CAPTURE_WEAK_MODEL_IDS,
  isMistralHost,
} from './models.js';

describe('pricing-vs-TTL contract (cache-write must match the TTL the agent sends)', () => {
  // The agent attaches `cache_control: { ttl: AGENT_CACHE_TTL }` to every
  // Anthropic/Vertex breakpoint. Anthropic bills cache WRITES by TTL, so the
  // registry `cacheWrite` MUST equal input × the multiplier for that TTL — else
  // managed billing drifts from the real Anthropic charge (it once under-billed
  // because cacheWrite sat at the 5m rate while the agent sent 1h). This test is
  // the structural pin: change the agent TTL or a price out of sync → CI fails.
  const cachedAnthropic = Object.entries(MODEL_CAPABILITIES).filter(
    ([, m]) => (m.provider === 'anthropic' || m.provider === 'vertex') && m.features.promptCaching,
  );

  it('knows the write multiplier for the TTL the agent actually sends', () => {
    expect(CACHE_TTL_WRITE_MULTIPLIER[AGENT_CACHE_TTL]).toBeDefined();
  });

  it('covers the cached Anthropic/Vertex roster (filter is not vacuously empty)', () => {
    // Guards against a refactor that renames provider/feature and silently makes
    // the contract match zero models (which would pass every assertion below).
    expect(cachedAnthropic.length).toBeGreaterThanOrEqual(8);
  });

  it.each(cachedAnthropic)(
    'cacheWrite for %s equals input × the AGENT_CACHE_TTL write multiplier',
    (_id, m) => {
      const expected = m.pricing.input * CACHE_TTL_WRITE_MULTIPLIER[AGENT_CACHE_TTL]!;
      expect(m.pricing.cacheWrite).toBeCloseTo(expected, 6);
    },
  );

  it.each(cachedAnthropic)(
    'cacheRead for %s equals input × its (TTL-independent) read multiplier',
    (_id, m) => {
      expect(m.pricing.cacheRead).toBeCloseTo(m.pricing.input * (m.cacheReadMultiplier ?? CACHE_READ_MULTIPLIER), 6);
    },
  );

  it.each([
    ['claude-opus-5-5', 0.20],
    ['claude-sonnet-5-5', 0.10],
  ] as const)('holds %s to its documented 0.05× read rate, not the 0.1× default', (id, cacheRead) => {
    // A per-model multiplier that nothing pins could be dropped together with the price,
    // and the contract above would then accept the 0.1× figure — a wrong price passing as
    // the right one.
    const m = MODEL_CAPABILITIES[id]!;
    expect(m.cacheReadMultiplier).toBe(0.05);
    expect(m.pricing.cacheRead).toBe(cacheRead);
  });
});

describe('normalizeTier', () => {
  it('passes the canonical provider-agnostic names through unchanged', () => {
    expect(normalizeTier('fast')).toBe('fast');
    expect(normalizeTier('balanced')).toBe('balanced');
    expect(normalizeTier('deep')).toBe('deep');
  });

  it('maps legacy Anthropic-brand names to the canonical names (back-compat)', () => {
    // Persisted config.json + LYNOX_DEFAULT_TIER env vars written before the
    // 2026-05-29 rename must keep working.
    expect(normalizeTier('haiku')).toBe('fast');
    expect(normalizeTier('sonnet')).toBe('balanced');
    expect(normalizeTier('opus')).toBe('deep');
  });

  it('returns undefined for unknown values and undefined input', () => {
    expect(normalizeTier(undefined)).toBeUndefined();
    expect(normalizeTier('gpt-5')).toBeUndefined();
    expect(normalizeTier('')).toBeUndefined();
  });

  it('rejects inherited Object.prototype keys (hasOwn guard, not a bare lookup)', () => {
    expect(normalizeTier('toString')).toBeUndefined();
    expect(normalizeTier('constructor')).toBeUndefined();
    expect(normalizeTier('__proto__')).toBeUndefined();
  });
});

describe('isModelProfile', () => {
  const valid = {
    provider: 'openai',
    api_base_url: 'https://api.mistral.ai/v1',
    api_key: 'sk-x',
    model_id: 'mistral-large-2512',
  };

  it('accepts a well-formed profile (required fields present)', () => {
    expect(isModelProfile(valid)).toBe(true);
    // optional fields don't affect validity
    expect(isModelProfile({ ...valid, context_window: 262_000 })).toBe(true);
  });

  it('rejects entries missing or mistyping a required field', () => {
    const { api_key: _k, ...noKey } = valid;
    const { model_id: _m, ...noModel } = valid;
    const { api_base_url: _u, ...noUrl } = valid;
    expect(isModelProfile(noKey)).toBe(false);
    expect(isModelProfile(noModel)).toBe(false);
    expect(isModelProfile(noUrl)).toBe(false);
    expect(isModelProfile({ ...valid, api_base_url: 123 })).toBe(false);
    expect(isModelProfile({ ...valid, provider: 'anthropic' })).toBe(false);
  });

  it('rejects non-objects', () => {
    expect(isModelProfile(null)).toBe(false);
    expect(isModelProfile(undefined)).toBe(false);
    expect(isModelProfile('x')).toBe(false);
    expect(isModelProfile(['a'])).toBe(false);
  });
});

describe('clampTier', () => {
  it('returns requested tier when no cap is set', () => {
    expect(clampTier('deep', undefined)).toBe('deep');
    expect(clampTier('balanced', undefined)).toBe('balanced');
    expect(clampTier('fast', undefined)).toBe('fast');
  });

  it('clamps opus to sonnet when max_tier is sonnet', () => {
    expect(clampTier('deep', 'balanced')).toBe('balanced');
  });

  it('clamps opus to haiku when max_tier is haiku', () => {
    expect(clampTier('deep', 'fast')).toBe('fast');
  });

  it('clamps sonnet to haiku when max_tier is haiku', () => {
    expect(clampTier('balanced', 'fast')).toBe('fast');
  });

  it('allows sonnet when max_tier is sonnet', () => {
    expect(clampTier('balanced', 'balanced')).toBe('balanced');
  });

  it('allows haiku when max_tier is sonnet', () => {
    expect(clampTier('fast', 'balanced')).toBe('fast');
  });

  it('allows haiku when max_tier is haiku', () => {
    expect(clampTier('fast', 'fast')).toBe('fast');
  });

  it('allows any tier when max_tier is opus', () => {
    expect(clampTier('deep', 'deep')).toBe('deep');
    expect(clampTier('balanced', 'deep')).toBe('balanced');
    expect(clampTier('fast', 'deep')).toBe('fast');
  });
});

describe('modelIdExceedsMaxTier — the shared refuse predicate', () => {
  const DEEP = getModelId('deep', 'anthropic');
  const BALANCED = getModelId('balanced', 'anthropic');
  const FAST = getModelId('fast', 'anthropic');
  const UNKNOWN = 'some-unregistered-model-xyz';

  it('no ceiling → nothing exceeds (self-host default)', () => {
    expect(modelIdExceedsMaxTier(DEEP, undefined)).toBe(false);
    expect(modelIdExceedsMaxTier(UNKNOWN, undefined)).toBe(false);
  });

  it('a registered model above a restrictive ceiling exceeds', () => {
    expect(modelIdExceedsMaxTier(DEEP, 'fast')).toBe(true);
    expect(modelIdExceedsMaxTier(DEEP, 'balanced')).toBe(true);
    expect(modelIdExceedsMaxTier(BALANCED, 'fast')).toBe(true);
  });

  it('a registered model at or below the ceiling does not exceed', () => {
    expect(modelIdExceedsMaxTier(FAST, 'fast')).toBe(false);
    expect(modelIdExceedsMaxTier(BALANCED, 'balanced')).toBe(false);
    expect(modelIdExceedsMaxTier(FAST, 'balanced')).toBe(false);
  });

  it('a deep ceiling is not restrictive — even an unknown model passes', () => {
    expect(modelIdExceedsMaxTier(DEEP, 'deep')).toBe(false);
    expect(modelIdExceedsMaxTier(UNKNOWN, 'deep')).toBe(false);
  });

  it('an UNKNOWN model under a restrictive ceiling is refused (fail closed)', () => {
    expect(modelIdExceedsMaxTier(UNKNOWN, 'fast')).toBe(true);
    expect(modelIdExceedsMaxTier(UNKNOWN, 'balanced')).toBe(true);
  });
});

describe('Mistral tier-set', () => {
  // `beforeEach` defends against cross-file state leakage (vitest reuses
  // workers for sibling files — if another file forgets `afterEach`, this
  // describe would see stale state). Belt-and-braces with the `afterEach`.
  beforeEach(() => {
    setOpenAIModelResolver({ map: null, fallbackModelId: null });
  });
  afterEach(() => {
    setOpenAIModelResolver({ map: null, fallbackModelId: null });
  });

  it('exposes pinned snapshot IDs (not the auto-rolling -latest alias)', () => {
    // Reproducibility guarantee for managed-EU tenants — Mistral rolls
    // `*-latest` silently which would change behaviour mid-billing-period.
    expect(MISTRAL_MODEL_MAP.fast).toBe('ministral-8b-2512');
    expect(MISTRAL_MODEL_MAP.balanced).toBe('mistral-medium-2604');
    expect(MISTRAL_MODEL_MAP.deep).toBe('mistral-medium-2604');
    expect(MISTRAL_API_BASE).toBe('https://api.eu.mistral.ai/v1');
  });

  it('getOpenAIModelMap detects the mistral base URL', () => {
    expect(getOpenAIModelMap('https://api.mistral.ai/v1')).toBe(MISTRAL_MODEL_MAP);
    // Substring match — managed instances may proxy via cloud-prefixed hosts.
    expect(getOpenAIModelMap('https://eu.mistral.ai/v1')).toBe(MISTRAL_MODEL_MAP);
  });

  it('getOpenAIModelMap returns null for unknown providers + undefined', () => {
    expect(getOpenAIModelMap(undefined)).toBeNull();
    expect(getOpenAIModelMap('https://api.openai.com/v1')).toBeNull();
    expect(getOpenAIModelMap('http://localhost:11434/v1')).toBeNull();
  });

  it('getOpenAIModelMap rejects hostile URLs that smuggle `mistral.ai` in the path or query', () => {
    // A naive `includes('mistral.ai')` would have matched these. URL-parsing
    // pinned the check to the hostname, so a misconfigured base URL can't
    // accidentally activate the Mistral tier-map against an attacker host.
    expect(getOpenAIModelMap('https://attacker.example.com/?proxy=mistral.ai')).toBeNull();
    expect(getOpenAIModelMap('https://api.mistral.ai.attacker.com/v1')).toBeNull();
    expect(getOpenAIModelMap('https://example.com/mistral.ai/v1')).toBeNull();
  });

  it('getOpenAIModelMap normalises hostname case', () => {
    // Operators sometimes write `https://API.MISTRAL.AI/v1` in env files.
    // Hostname-case in URLs is case-insensitive per RFC 3986; honour that
    // so case-typos don't silently disable tier routing.
    expect(getOpenAIModelMap('https://API.MISTRAL.AI/v1')).toBe(MISTRAL_MODEL_MAP);
  });

  it('getOpenAIModelMap returns null for malformed URLs', () => {
    expect(getOpenAIModelMap('not-a-url')).toBeNull();
    expect(getOpenAIModelMap('mistral.ai')).toBeNull(); // missing scheme
  });

  it('Mistral context-windows + max-tokens + max-continuations registered', () => {
    // mistral-small-2603 is Small 4 and active: /v1/models gives 262 144 (2026-10-13)
    expect(getContextWindow('mistral-small-2603')).toBe(262_144);
    // Mistral Large 3 (Dec 2025) has 256k ctx (was 131k as Large 2)
    expect(getContextWindow('mistral-large-2512')).toBe(262_144);
    // Gen-3 ministrals replace -2410. /v1/models (2026-10-13): 8B 262 144, 3B only 131 072.
    expect(getContextWindow('ministral-3b-2512')).toBe(131_072);
    expect(getContextWindow('ministral-8b-2512')).toBe(262_144);
    expect(getDefaultMaxTokens('mistral-small-2603')).toBe(8_192);
    expect(getDefaultMaxTokens('mistral-large-2512')).toBe(16_000);
    expect(getMaxContinuations('mistral-small-2603')).toBe(5);
    expect(getMaxContinuations('mistral-large-2512')).toBe(10);
  });
});

describe('durable-knowledge capture degradation', () => {
  it('flags the measured-weak balanced caller, not the strong ones', () => {
    // Anchored to the capture-fitness benchmark (core#1130): Mistral Medium 2/12,
    // Sonnet 12/12, Haiku 10/12. Only the measured-weak id is in the set.
    expect(isCaptureWeakModel('mistral-medium-2604')).toBe(true);
    expect(isCaptureWeakModel('claude-sonnet-4-6')).toBe(false);
    expect(isCaptureWeakModel('claude-haiku-4-5-20251001')).toBe(false);
    expect(isCaptureWeakModel('ministral-8b-2512')).toBe(false);
    // A new/untested id must NOT trip the warning (positive set, not inferred).
    expect(isCaptureWeakModel('some-future-model-2099')).toBe(false);
  });

  it('the weak-set is exactly the balanced Mistral model today', () => {
    // Pins the set membership so adding an id is a deliberate, reviewed change —
    // and so this fails loudly if the balanced Mistral pin and the weak-set drift.
    expect([...CAPTURE_WEAK_MODEL_IDS]).toEqual(['mistral-medium-2604']);
    expect(CAPTURE_WEAK_MODEL_IDS.has(MISTRAL_MODEL_MAP.balanced)).toBe(true);
  });

  it('degraded ONLY when DK is on AND the balanced model is measured-weak', () => {
    // Both directions must kill a mutation of the `&&`:
    // DK on + weak model → the silent-under-capture state the warning exists for.
    expect(isDurableCaptureDegraded({ hasDurableMemory: true, activeBalancedModelId: 'mistral-medium-2604' })).toBe(true);
    // DK off → capture is already inert, no warning owed (kills dropping the DK term).
    expect(isDurableCaptureDegraded({ hasDurableMemory: false, activeBalancedModelId: 'mistral-medium-2604' })).toBe(false);
    // Strong balanced model → capture works, no warning (kills dropping the model term).
    expect(isDurableCaptureDegraded({ hasDurableMemory: true, activeBalancedModelId: 'claude-sonnet-4-6' })).toBe(false);
    // Neither → false.
    expect(isDurableCaptureDegraded({ hasDurableMemory: false, activeBalancedModelId: 'claude-sonnet-4-6' })).toBe(false);
  });
});

describe('getModelId for openai provider', () => {
  beforeEach(() => {
    setOpenAIModelResolver({ map: null, fallbackModelId: null });
  });
  afterEach(() => {
    setOpenAIModelResolver({ map: null, fallbackModelId: null });
  });

  it('returns Anthropic IDs when no resolver is registered (legacy fallback)', () => {
    // Preserves test-environment behaviour for code paths that never
    // bootstrap Engine — vitest unit tests, scripts, etc.
    expect(getModelId('fast', 'openai')).toBe('claude-haiku-4-5-20251001');
    expect(getModelId('balanced', 'openai')).toBe('claude-sonnet-4-6');
    expect(getModelId('deep', 'openai')).toBe('claude-opus-4-6');
  });

  it('returns Mistral tier-set when the mistral map is registered', () => {
    setOpenAIModelResolver({ map: MISTRAL_MODEL_MAP });
    expect(getModelId('fast', 'openai')).toBe('ministral-8b-2512');
    expect(getModelId('balanced', 'openai')).toBe('mistral-medium-2604');
    expect(getModelId('deep', 'openai')).toBe('mistral-medium-2604');
  });

  it('falls back to fallbackModelId when no map but fallback is set', () => {
    setOpenAIModelResolver({ map: null, fallbackModelId: 'custom-model-v1' });
    // Single-model openai-compat setups (e.g. Ollama with one model) — every
    // tier resolves to the configured single id.
    expect(getModelId('fast', 'openai')).toBe('custom-model-v1');
    expect(getModelId('balanced', 'openai')).toBe('custom-model-v1');
    expect(getModelId('deep', 'openai')).toBe('custom-model-v1');
  });

  it('prefers map over fallback when both are set', () => {
    setOpenAIModelResolver({ map: MISTRAL_MODEL_MAP, fallbackModelId: 'should-be-ignored' });
    expect(getModelId('balanced', 'openai')).toBe('mistral-medium-2604');
  });

  it('still resolves Anthropic/Vertex providers correctly when openai resolver is set', () => {
    setOpenAIModelResolver({ map: MISTRAL_MODEL_MAP });
    expect(getModelId('balanced', 'anthropic')).toBe('claude-sonnet-4-6');
    expect(getModelId('balanced', 'vertex')).toBe('claude-sonnet-4-6');
    expect(getModelId('balanced', 'custom')).toBe('claude-sonnet-4-6');
  });
});

// A `[1m]`-suffixed id (a client-side spelling for a 1M-context variant) has no row of its own:
// every lookup reads its base model. A lookup that fell through to the 200k default instead
// would misjudge an Opus window (staging once showed "Kontext: 423%" that way).
describe('`[1m]` ids read their base model', () => {
  const BASES = ['claude-sonnet-4-6', 'claude-opus-4-6', 'claude-opus-4-7'];

  it.each(BASES)('%s: the [1m] spelling has the base model\'s context window, output and continuations', (base) => {
    const id = `${base}[1m]`;
    expect(getContextWindow(id)).toBe(getContextWindow(base));
    expect(getDefaultMaxTokens(id)).toBe(getDefaultMaxTokens(base));
    expect(getMaxContinuations(id)).toBe(getMaxContinuations(base));
    expect(modelCapability(id)?.id).toBe(base);
  });

  it('Sonnet 4.6 keeps its own 200k window; the Opus bases are 1M', () => {
    expect(getContextWindow('claude-sonnet-4-6[1m]')).toBe(200_000);
    expect(getContextWindow('claude-opus-4-6[1m]')).toBe(1_000_000);
    expect(getContextWindow('claude-opus-4-7[1m]')).toBe(1_000_000);
  });

  it('has no rows of its own', () => {
    expect(Object.keys(MODEL_CAPABILITIES).filter(id => id.includes('['))).toEqual([]);
  });

  it('oneMVariantBase strips only a trailing [1m]', () => {
    expect(oneMVariantBase('claude-sonnet-4-6[1m]')).toBe('claude-sonnet-4-6');
    expect(oneMVariantBase('claude-sonnet-4-6')).toBeUndefined();
    expect(oneMVariantBase('claude-sonnet-4-6[1m]x')).toBeUndefined();
  });

  it('unknown bracket-suffix variants still fall through to 200k default', () => {
    // Only `[1m]` is stripped; an unknown bracketed id has no entry → default. Guards against
    // silently treating an unrecognised variant as 1M.
    expect(getContextWindow('claude-future-9-9[whatever]')).toBe(200_000);
  });
});

describe('effectiveContextWindow', () => {
  it('returns the native window when no user cap is set', () => {
    expect(effectiveContextWindow('claude-sonnet-4-6', undefined)).toBe(200_000);
    expect(effectiveContextWindow('claude-opus-4-6', undefined)).toBe(1_000_000);
  });

  it('returns min(native, cap) when user cap is smaller', () => {
    expect(effectiveContextWindow('claude-opus-4-6', 500_000)).toBe(500_000);
    expect(effectiveContextWindow('claude-sonnet-4-6', 100_000)).toBe(100_000);
  });

  it('caps to native when user cap exceeds it (Sonnet base, not the 1M variant)', () => {
    // User picks 500k on plain Sonnet 4.6 — model only supports 200k native,
    // so effective is 200k. The mismatch is a UX problem (Settings v3 Item 6
    // will surface it); the engine bookkeeping must be correct regardless.
    expect(effectiveContextWindow('claude-sonnet-4-6', 500_000)).toBe(200_000);
  });

  it('caps a [1m] spelling at its base model\'s window', () => {
    expect(effectiveContextWindow('claude-sonnet-4-6[1m]', 500_000)).toBe(200_000);
    expect(effectiveContextWindow('claude-opus-4-6[1m]', 500_000)).toBe(500_000);
  });

  it('treats zero / negative cap as "no cap"', () => {
    expect(effectiveContextWindow('claude-sonnet-4-6', 0)).toBe(200_000);
    expect(effectiveContextWindow('claude-sonnet-4-6', -1)).toBe(200_000);
  });

  it('floors an absurdly small user cap so requests are not starved', () => {
    // A tiny max_context_window_tokens (e.g. 5k) leaves no room for the system
    // prompt + tool definitions and would brick every request — clamp up to
    // the floor (MIN_EFFECTIVE_CONTEXT_WINDOW_TOKENS = 32k).
    expect(effectiveContextWindow('claude-sonnet-4-6', 5_000)).toBe(32_000);
    expect(effectiveContextWindow('claude-sonnet-4-6', 20_000)).toBe(32_000);
    // A cap exactly at the floor stays; a cap comfortably above is untouched.
    expect(effectiveContextWindow('claude-sonnet-4-6', 32_000)).toBe(32_000);
    expect(effectiveContextWindow('claude-sonnet-4-6', 120_000)).toBe(120_000);
  });

  it('uses a declared native window over the id (custom/BYOK/self-host)', () => {
    // Unknown self-host id would otherwise fall back to 200k; the declared
    // window wins and the user cap still clamps on top.
    expect(effectiveContextWindow('my-self-host-ministral', undefined, { provider: 'openai', declaredWindow: 262_144 })).toBe(262_144);
    expect(effectiveContextWindow('my-self-host-ministral', 500_000, { provider: 'openai', declaredWindow: 262_144 })).toBe(262_144);
    expect(effectiveContextWindow('my-self-host-ministral', 100_000, { provider: 'openai', declaredWindow: 262_144 })).toBe(100_000);
  });
});

describe('resolveNativeContextWindow', () => {
  it('lets an explicitly declared window win over everything (self-host / BYOK)', () => {
    expect(resolveNativeContextWindow('whatever-id', 'openai', 131_072)).toBe(131_072);
    // Declared even overrides a known registry id (operator knows their pin).
    expect(resolveNativeContextWindow('claude-sonnet-4-6', 'custom', 131_072)).toBe(131_072);
  });

  it('returns the registry window for a known id (managed Mistral, direct Anthropic)', () => {
    // managed: getModelId(balanced, openai) → ministral-14b-2512 (provider openai), 262k.
    expect(resolveNativeContextWindow('ministral-14b-2512', 'openai', undefined)).toBe(262_144);
    expect(resolveNativeContextWindow('mistral-large-2512', 'openai', undefined)).toBe(262_144);
    expect(resolveNativeContextWindow('claude-opus-4-6', 'anthropic', undefined)).toBe(1_000_000);
  });

  it('does NOT trust an Anthropic id under a custom provider (the fallback trap)', () => {
    // Self-host with no openai_model_id → getModelId falls back to an Anthropic
    // id. Trusting it would surface a Claude window for a self-host model.
    // Resolver returns the honest 200k default instead of opus 1M.
    expect(resolveNativeContextWindow('claude-opus-4-6', 'openai', undefined)).toBe(200_000);
    expect(resolveNativeContextWindow('claude-opus-4-6', 'custom', undefined)).toBe(200_000);
  });

  it('returns the honest default for an unknown id, never an invented cap', () => {
    expect(resolveNativeContextWindow('some-runpod-model', 'openai', undefined)).toBe(200_000);
    expect(resolveNativeContextWindow('some-runpod-model', undefined, undefined)).toBe(200_000);
  });

  it('keeps trusting a known Anthropic id under the anthropic provider', () => {
    // The trap guard only fires for openai/custom — direct Anthropic is fine.
    expect(resolveNativeContextWindow('claude-opus-4-6', 'anthropic', undefined)).toBe(1_000_000);
  });
});

// ModelCapability registry — Settings v3 sprint substrate. The three legacy
// fact-maps (_CONTEXT_WINDOW / _DEFAULT_MAX_TOKENS / _MAX_CONTINUATIONS) +
// pricing.ts DEFAULT_PRICING collapsed into one registry. The legacy helpers
// (getContextWindow/getDefaultMaxTokens/getMaxContinuations) now delegate to
// the registry — this suite locks down the shape directly so a future
// helper-replacement refactor can't silently drop fields.
describe('ModelCapability registry', () => {
  it('exposes every routed Claude + Mistral model with full capability data', async () => {
    const { MODEL_CAPABILITIES, modelCapability } = await import('./models.js');
    const routedIds = [
      'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6', 'claude-sonnet-5',
      'claude-haiku-4-5-20251001', 'claude-haiku-4-5',
      // 2026-05-29 tier refresh: deep=mistral-large-2512, balanced=ministral-14b-2512,
      // fast=ministral-8b-2512 (magistral-medium-2509 dropped to bench-only/tier:null).
      'mistral-large-2512', 'ministral-14b-2512',
      // Gen-3 ministrals replaced mistral-small-2603 in the haiku slot 2026-05-24
      'ministral-3b-2512', 'ministral-8b-2512',
    ];
    for (const id of routedIds) {
      const cap = MODEL_CAPABILITIES[id];
      expect(cap, `missing registry entry for ${id}`).toBeDefined();
      expect(cap!.id).toBe(id);
      expect(cap!.contextWindow).toBeGreaterThan(0);
      expect(cap!.defaultMaxOutput).toBeGreaterThan(0);
      expect(cap!.maxContinuations).toBeGreaterThan(0);
      expect(cap!.pricing.input).toBeGreaterThanOrEqual(0);
      expect(cap!.uiLabel.length).toBeGreaterThan(0);
      // Routed entries always carry a tier — null is reserved for bench-only
      // models below. Settings v3 tier-detection relies on this invariant.
      expect(cap!.tier, `routed model ${id} must have a tier`).not.toBeNull();
    }
    // Accessor falls back via normalizeModelId for @-suffixed vertex ids.
    expect(modelCapability('claude-sonnet-4-6@20260101')?.id).toBe('claude-sonnet-4-6');
  });

  it('pins provider classification per family', async () => {
    // Settings v3 tier-detection + provider-switch logic reads `cap.provider`;
    // a silent flip of a mistral entry to provider:'anthropic' (or vice versa)
    // would mis-route LLM calls. Lock the families.
    const { MODEL_CAPABILITIES } = await import('./models.js');
    for (const id of ['claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6', 'claude-sonnet-5', 'claude-haiku-4-5-20251001']) {
      expect(MODEL_CAPABILITIES[id]!.provider, id).toBe('anthropic');
    }
    expect(MODEL_CAPABILITIES['claude-haiku-4-5']!.provider).toBe('vertex');
    for (const id of ['mistral-small-2603', 'mistral-large-2512',
                      'ministral-3b-2512', 'ministral-8b-2512', 'ministral-14b-2512',
                      'ministral-8b-2410', 'ministral-3b-2410', 'open-mistral-nemo',
                      'mistral-medium-2508', 'codestral-2508']) {
      expect(MODEL_CAPABILITIES[id]!.provider, id).toBe('openai');
    }
  });

  it('anchors capability flags per model family', async () => {
    // Item 8 (show-all-grayed) reads `cap.features` to decide which settings
    // to disable per active model. Anchor one feature per family so silent
    // regression to vision/extendedThinking flags ships loud.
    const { MODEL_CAPABILITIES } = await import('./models.js');
    expect(MODEL_CAPABILITIES['claude-sonnet-4-6']!.features.extendedThinking).toBe(true);
    expect(MODEL_CAPABILITIES['claude-sonnet-4-6']!.features.vision).toBe(true);
    expect(MODEL_CAPABILITIES['mistral-small-2603']!.features.extendedThinking).toBe(false);
    expect(MODEL_CAPABILITIES['mistral-small-2603']!.features.vision).toBe(false);
    expect(MODEL_CAPABILITIES['mistral-large-2512']!.features.toolUse).toBe(true);

    // Gen-3 Mistral is multimodal (verified vs the live Mistral API: -2512 ids
    // 2026-07-18, mistral-medium-2604 2026-07-22): every id the product
    // tier-routes carries vision:true so an uploaded image reaches the model
    // instead of tripping the openai-adapter throw (#2). mistral-medium-2604 is
    // load-bearing — it is BOTH the balanced and deep Mistral tier, so a stale
    // vision:false here hard-errors every image message on the Mistral main.
    for (const id of ['ministral-3b-2512', 'ministral-8b-2512',
                      'ministral-14b-2512', 'mistral-large-2512',
                      'mistral-medium-2604']) {
      expect(MODEL_CAPABILITIES[id]!.features.vision, id).toBe(true);
    }
    // Legacy / opt-in Mistral stays vision:false by decision (2026-07-18) —
    // these ids aren't tier-routed. (open-mistral-nemo is answered by ministral-8b-2512
    // since 2026-10-13, which is vision-capable — the false here is the decision, not a
    // property of the model that answers.)
    // A false-NO only yields the clear pre-flight error, never a silent unseen image.
    // Unchanged by MISTRAL_SERVED_AS, which mirrors price and context window only.
    for (const id of ['codestral-2508', 'open-mistral-nemo', 'ministral-8b-2410',
                      'ministral-3b-2410', 'mistral-medium-2508']) {
      expect(MODEL_CAPABILITIES[id]!.features.vision, id).toBe(false);
    }
  });

  it('exposes bench-only Mistral roster with tier:null + non-negative pricing', async () => {
    // These models aren't routed through MISTRAL_MODEL_MAP but appear in
    // cost-guard / set-bench. A future cleanup that drops them silently
    // would re-introduce the "Mistral-bench fall through to opus rate"
    // regression class. Lock them down.
    const { MODEL_CAPABILITIES } = await import('./models.js');
    const benchOnlyIds = [
      'ministral-8b-2410', 'ministral-3b-2410', 'open-mistral-nemo',
      'mistral-medium-2508', 'mistral-medium-latest',
      'codestral-2508', 'codestral-latest',
      'magistral-small-latest',
      // magistral-medium-2509 / magistral-small-2509 were removed 2026-10-13: Mistral
      // answers them `400 Invalid model`, so no spend can reach a row for them.
    ];
    for (const id of benchOnlyIds) {
      const cap = MODEL_CAPABILITIES[id];
      expect(cap, `missing bench-only entry ${id}`).toBeDefined();
      expect(cap!.tier).toBeNull();
      expect(cap!.pricing.input).toBeGreaterThanOrEqual(0);
      expect(cap!.pricing.output).toBeGreaterThanOrEqual(0);
    }
  });

  it('registers claude-sonnet-5 as native-1M, at its standard price, no beta header', async () => {
    const { MODEL_CAPABILITIES } = await import('./models.js');
    const cap = MODEL_CAPABILITIES['claude-sonnet-5'];
    expect(cap).toBeDefined();
    expect(cap!.provider).toBe('anthropic');
    expect(cap!.tier).toBe('balanced');
    // 1M NATIVELY — no context-1m beta header.
    expect(cap!.contextWindow).toBe(1_000_000);
    expect(cap!.betaHeaders).toEqual([]);
    // $2/$10 — Anthropic kept the launch rate as the standard price instead of the
    // announced step to $3/$15 (pricing page, footnote 3, read 2026-10-10).
    // cacheWrite=input×2 (1h TTL), cacheRead=input×0.1 — both also listed on that page.
    expect(cap!.pricing).toEqual({ input: 2, output: 10, cacheWrite: 4, cacheRead: 0.20 });
    expect(cap!.defaultMaxOutput).toBe(16_000);
    // New-tokenizer baseline (~+30% tokens/text → lower chars-per-token).
    expect(cap!.charsPerToken).toBe(2.7);
    // effectiveContextWindow propagates the native 1M with no beta plumbing.
    expect(effectiveContextWindow('claude-sonnet-5', undefined)).toBe(1_000_000);
  });
});

describe('getCharsPerToken (model-aware tokenizer estimate)', () => {
  it('returns the per-model override when set (Sonnet 5 = 2.7)', () => {
    expect(getCharsPerToken('claude-sonnet-5')).toBe(2.7);
  });
  it('falls back to the global 3.5 for models without an override', () => {
    expect(getCharsPerToken('claude-sonnet-4-6')).toBe(CHARS_PER_TOKEN);
    expect(getCharsPerToken('claude-opus-4-6')).toBe(CHARS_PER_TOKEN);
  });
  it('falls back to the global 3.5 for unknown ids', () => {
    expect(getCharsPerToken('totally-unknown-model')).toBe(CHARS_PER_TOKEN);
  });
});

describe('resolveBalancedModel + balanced-tier Sonnet override', () => {
  afterEach(() => {
    // Reset the process-global so leakage can't affect other suites.
    setBalancedModelResolver(null);
  });

  it('defaults to claude-sonnet-4-6 when balanced_model is unset', () => {
    expect(resolveBalancedModel({})).toBe('claude-sonnet-4-6');
    expect(resolveBalancedModel({})).toBe(MODEL_MAP.balanced);
  });
  it('returns claude-sonnet-5 when balanced_model selects it', () => {
    expect(resolveBalancedModel({ balanced_model: 'claude-sonnet-5' })).toBe('claude-sonnet-5');
  });
  it('reads a stored claude-sonnet-5-5 back as Sonnet 4.6 while it is held back', () => {
    expect(resolveBalancedModel({ balanced_model: 'claude-sonnet-5-5' })).toBe('claude-sonnet-4-6');
  });
  it('setBalancedModelResolver ignores the held-back Sonnet 5.5, so balanced stays on Sonnet 4.6', () => {
    setBalancedModelResolver('claude-sonnet-5-5');
    expect(getActiveBalancedModel()).toBe('claude-sonnet-4-6');
    expect(getModelId('balanced', 'anthropic')).toBe('claude-sonnet-4-6');
    expect(getModelId('deep', 'anthropic')).toBe('claude-opus-4-6');
    expect(getModelId('fast', 'anthropic')).toBe('claude-haiku-4-5-20251001');
  });
  it('returns claude-sonnet-4-6 when balanced_model explicitly selects it', () => {
    expect(resolveBalancedModel({ balanced_model: 'claude-sonnet-4-6' })).toBe('claude-sonnet-4-6');
  });
  it('falls back to the default for an invalid / non-Sonnet value (never crashes)', () => {
    expect(resolveBalancedModel({ balanced_model: 'claude-opus-4-6' })).toBe('claude-sonnet-4-6');
    expect(resolveBalancedModel({ balanced_model: 'mistral-large-2512' })).toBe('claude-sonnet-4-6');
    expect(resolveBalancedModel({ balanced_model: 'garbage' })).toBe('claude-sonnet-4-6');
    expect(resolveBalancedModel({ balanced_model: '' })).toBe('claude-sonnet-4-6');
  });

  it('getModelId(balanced) honours a set override for anthropic + custom only', () => {
    // Default (no override): balanced = 4.6, deep/fast untouched.
    expect(getModelId('balanced', 'anthropic')).toBe('claude-sonnet-4-6');
    setBalancedModelResolver('claude-sonnet-5');
    expect(getModelId('balanced', 'anthropic')).toBe('claude-sonnet-5');
    expect(getModelId('balanced', 'custom')).toBe('claude-sonnet-5');
    // deep + fast are NOT affected by the balanced override.
    expect(getModelId('deep', 'anthropic')).toBe('claude-opus-4-6');
    expect(getModelId('fast', 'anthropic')).toBe('claude-haiku-4-5-20251001');
    // Vertex balanced stays on its own map (out of scope) = 4.6.
    expect(getModelId('balanced', 'vertex')).toBe('claude-sonnet-4-6');
    expect(getActiveBalancedModel()).toBe('claude-sonnet-5');
  });

  it('setBalancedModelResolver refuses a non-served id (no off-Sonnet routing)', () => {
    setBalancedModelResolver('claude-opus-4-6');
    // Refused → no override → default 4.6.
    expect(getModelId('balanced', 'anthropic')).toBe('claude-sonnet-4-6');
    expect(getActiveBalancedModel()).toBe('claude-sonnet-4-6');
  });
});

describe('claudeModelRejectsManualThinking (4.7/5-family predicate)', () => {
  it('flags Sonnet 5 + Opus 4.7+ (reject legacy enabled thinking)', () => {
    expect(claudeModelRejectsManualThinking('claude-sonnet-5')).toBe(true);
    expect(claudeModelRejectsManualThinking('claude-opus-4-7')).toBe(true);
    // Unknown/future Claude ids default to the safe (reject → coerce) path.
    expect(claudeModelRejectsManualThinking('claude-sonnet-6')).toBe(true);
    expect(claudeModelRejectsManualThinking('claude-opus-4-8')).toBe(true);
  });
  it('does NOT flag the 4.6-era models that still accept enabled', () => {
    expect(claudeModelRejectsManualThinking('claude-sonnet-4-6')).toBe(false);
    expect(claudeModelRejectsManualThinking('claude-sonnet-4-6[1m]')).toBe(false);
    expect(claudeModelRejectsManualThinking('claude-opus-4-6')).toBe(false);
    // @-suffixed vertex ids normalize before the allowlist check.
    expect(claudeModelRejectsManualThinking('claude-sonnet-4-6@20260101')).toBe(false);
  });
  it('does NOT flag non-Claude models (governed by their own provider guard)', () => {
    expect(claudeModelRejectsManualThinking('mistral-large-2512')).toBe(false);
    expect(claudeModelRejectsManualThinking('ministral-14b-2512')).toBe(false);
  });
});

describe('isBlockedModelId + parseBlockedModelIds (operator model blocklist)', () => {
  it('matches by PREFIX (families, not exact ids)', () => {
    const blocked = ['claude-sonnet-', 'claude-opus-', 'claude-fable-'];
    expect(isBlockedModelId('claude-sonnet-4-6', blocked)).toBe(true);
    expect(isBlockedModelId('claude-sonnet-5', blocked)).toBe(true);
    expect(isBlockedModelId('claude-opus-4-6', blocked)).toBe(true);
    expect(isBlockedModelId('claude-fable-5', blocked)).toBe(true);
    // Outside the blocked families: untouched.
    expect(isBlockedModelId('claude-haiku-4-5-20251001', blocked)).toBe(false);
    expect(isBlockedModelId('mistral-medium-2604', blocked)).toBe(false);
    expect(isBlockedModelId('accounts/fireworks/models/glm-5p2', blocked)).toBe(false);
  });

  it('matches case-insensitively (an id cannot dodge the lock by casing)', () => {
    expect(isBlockedModelId('Claude-Sonnet-4-6', ['claude-sonnet-'])).toBe(true);
    expect(isBlockedModelId('claude-sonnet-4-6', ['CLAUDE-SONNET-'])).toBe(true);
  });

  it('an empty/absent list blocks nothing (byte-identical default path)', () => {
    expect(isBlockedModelId('claude-opus-4-6', [])).toBe(false);
    expect(isBlockedModelId('claude-opus-4-6', undefined)).toBe(false);
  });

  it('ignores blank entries — a stray comma never blocks everything', () => {
    expect(isBlockedModelId('claude-opus-4-6', ['', '   '])).toBe(false);
  });

  it('parseBlockedModelIds splits on comma, trims, drops empties', () => {
    expect(parseBlockedModelIds('claude-sonnet-, claude-opus- ,,claude-fable-')).toEqual([
      'claude-sonnet-', 'claude-opus-', 'claude-fable-',
    ]);
    expect(parseBlockedModelIds(undefined)).toEqual([]);
    expect(parseBlockedModelIds('')).toEqual([]);
    expect(parseBlockedModelIds(' , ')).toEqual([]);
  });
});

describe('isMistralHost', () => {
  it('is true for the Mistral API host and its subdomains', () => {
    expect(isMistralHost('https://api.mistral.ai/v1')).toBe(true);
    expect(isMistralHost('https://eu.mistral.ai/v1')).toBe(true);
    expect(isMistralHost('https://API.Mistral.AI/v1')).toBe(true);
  });

  it('matches at a label boundary: not a longer name ending in it, not a host that only contains it', () => {
    expect(isMistralHost('https://notmistral.ai/v1')).toBe(false);
    expect(isMistralHost('https://api.mistral.ai.example.com/v1')).toBe(false);
    expect(isMistralHost('https://example.com/?proxy=mistral.ai')).toBe(false);
  });

  it('is false for a missing or unparseable URL', () => {
    expect(isMistralHost(undefined)).toBe(false);
    expect(isMistralHost('')).toBe(false);
    expect(isMistralHost('not a url')).toBe(false);
  });
});

describe('a model id that names a prototype member', () => {
  // A model id is outside input. On an object literal, `map['toString']` is a function
  // and `map['__proto__']` is Object.prototype, so an unguarded lookup hands back a
  // prototype member as if it were a capability.
  const PROTO_KEYS = ['toString', '__proto__', 'constructor', 'hasOwnProperty', 'valueOf'];

  it.each(PROTO_KEYS)('%s resolves to no capability and every getter to its fallback', (id) => {
    expect(modelCapability(id)).toBeUndefined();
    expect(getContextWindow(id)).toBe(FALLBACK_CAPABILITY.contextWindow);
    expect(getDefaultMaxTokens(id)).toBe(FALLBACK_CAPABILITY.defaultMaxOutput);
    expect(getMaxContinuations(id)).toBe(FALLBACK_CAPABILITY.maxContinuations);
    expect(resolveNativeContextWindow(id)).toBe(FALLBACK_CAPABILITY.contextWindow);
    expect(getCharsPerToken(id)).toBe(getCharsPerToken('an-unknown-model-id'));
  });

  it('ownEntry reads own entries and nothing from the prototype', () => {
    const map: Record<string, number> = { a: 1 };
    expect(ownEntry(map, 'a')).toBe(1);
    expect(ownEntry(map, 'toString')).toBeUndefined();
    expect(ownEntry(map, '__proto__')).toBeUndefined();
    // Positive control on the real registry: a known id still resolves.
    expect(modelCapability('claude-sonnet-4-6')?.contextWindow).toBe(MODEL_CAPABILITIES['claude-sonnet-4-6']!.contextWindow);
  });
});

describe('MISTRAL_SERVED_AS — a remapped legacy id bills as the model that answers it', () => {
  it('each mapped id carries its target\'s pricing and context window, and stays untiered', async () => {
    const { MODEL_CAPABILITIES, MISTRAL_SERVED_AS } = await import('./models.js');
    const pairs = Object.entries(MISTRAL_SERVED_AS);
    expect(pairs.length, 'the map is not empty').toBeGreaterThan(0);
    for (const [legacy, target] of pairs) {
      const l = MODEL_CAPABILITIES[legacy];
      const t = MODEL_CAPABILITIES[target];
      expect(l, `${legacy} is registered`).toBeDefined();
      expect(t, `${target} is registered`).toBeDefined();
      expect(l!.pricing, `${legacy} prices as ${target}`).toEqual(t!.pricing);
      expect(l!.contextWindow, `${legacy} has ${target}'s context window`).toBe(t!.contextWindow);
      expect(l!.tier, `${legacy} is never tier-routed`).toBeNull();
      expect(MISTRAL_SERVED_AS[target], `${target} is not itself remapped`).toBeUndefined();
    }
  });

  it('the two ids Mistral answers 400 are not registered', async () => {
    const { MODEL_CAPABILITIES } = await import('./models.js');
    expect(MODEL_CAPABILITIES['magistral-medium-2509']).toBeUndefined();
    expect(MODEL_CAPABILITIES['magistral-small-2509']).toBeUndefined();
  });
});

describe('Mistral prices are the EU endpoint\'s: list price × 1.1', () => {
  // The list prices per million tokens as the model cards publish them [input, output, cacheRead];
  // cacheWrite is the input rate for every Mistral entry. An entry Mistral serves as another
  // model carries that model's list price (MISTRAL_SERVED_AS).
  const LIST: Readonly<Record<string, readonly [number, number, number]>> = {
    'ministral-3b-2512': [0.10, 0.10, 0.010],
    'ministral-8b-2512': [0.15, 0.15, 0.015],
    'ministral-14b-2512': [0.20, 0.20, 0.02],
    'mistral-large-2512': [0.50, 1.50, 0.05],
    'mistral-small-2603': [0.15, 0.60, 0.15],
    'ministral-8b-2410': [0.15, 0.15, 0.015],
    'ministral-3b-2410': [0.10, 0.10, 0.010],
    'open-mistral-nemo': [0.15, 0.15, 0.015],
    'mistral-medium-2508': [1.50, 7.50, 0.15],
    'mistral-medium-2604': [1.50, 7.50, 0.15],
    'mistral-medium-latest': [1.50, 7.50, 0.15],
    'codestral-2508': [0.30, 0.90, 0.30],
    'codestral-latest': [0.30, 0.90, 0.30],
    'magistral-small-latest': [0.15, 0.60, 0.15],
  };

  it('every Mistral model in the registry is priced at its list price × 1.1, and none is missing here', async () => {
    const { MODEL_CAPABILITIES, MISTRAL_EU_PRICE_FACTOR } = await import('./models.js');
    expect(MISTRAL_EU_PRICE_FACTOR).toBe(1.1);
    // By name, so a Mistral model added later without the factor (or without a row here) fails.
    const mistralIds = Object.keys(MODEL_CAPABILITIES).filter((id) => /stral|^open-mistral|^mixtral/.test(id)).sort();
    expect(mistralIds).toEqual(Object.keys(LIST).sort());
    const priced = mistralIds.map((id) => [id, MODEL_CAPABILITIES[id]!.pricing]);
    const expected = mistralIds.map((id) => {
      const [input, output, cacheRead] = LIST[id]!;
      return [id, { input: +(input * 1.1).toFixed(6), output: +(output * 1.1).toFixed(6), cacheWrite: +(input * 1.1).toFixed(6), cacheRead: +(cacheRead * 1.1).toFixed(6) }];
    });
    expect(priced).toEqual(expected);
  });
});

