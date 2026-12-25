import { describe, it, expect } from 'vitest';
import type { LLMProvider } from '../../types/models.js';
import { MODEL_CAPABILITIES, MODEL_MAP, VERTEX_MODEL_MAP, MISTRAL_MODEL_MAP, resolveBalancedModel, setBalancedModelResolver, getModelId } from '../../types/models.js';
import { LLM_CATALOG, getCatalogForProvider, getCatalogEntryByKey, catalogEntryKey, resolveCatalogKey, vaultSlotForEndpoint, endpointNeedsCredential, providerIdentity, mainChatTierLabels, mainChatTierLabelsFromTierSet, formatContextWindow, HELD_BACK_ANTHROPIC_MODELS, HELD_BACK_MODEL_IDS, heldBackModelNamed } from './catalog.js';
import type { TierSet } from '../../types/config.js';
import type { CatalogProviderEntry } from './catalog.js';
import { isAllowlistedEndpoint } from './endpoint-allowlist.js';

describe('LLM_CATALOG', () => {
  it('exposes the native entries plus the gateway/local-runtime presets', () => {
    // Mistral is split out from the generic OpenAI-compatible entry so the
    // EU-sovereign option is a first-class button in the provider picker
    // rather than hidden behind "OpenAI-compatible endpoint". The gateway +
    // local-runtime presets (2026-07-13) follow the same pattern: all serialise
    // to `provider: 'openai'` at the wire, disambiguated by `preset_id`.
    const keys = LLM_CATALOG.map(catalogEntryKey).sort();
    expect(keys).toEqual([
      'anthropic', 'custom', 'fireworks', 'groq', 'lmstudio', 'localai',
      'mistral', 'ollama', 'openai-compat', 'together', 'vertex', 'vllm',
    ]);
  });

  // The preset set is NOT free to grow: pinning an endpoint implies lynox may
  // send a user's data there. `endpoint-allowlist.ts` is a DPA / sub-processor
  // gate, not a technical one — a non-vetted host makes lynox a controller-side
  // party to that third-party relationship and has to be disclosed.
  //
  // So every preset with a pinned `base_url_default` must resolve to a host the
  // allowlist already vouches for. This is the tripwire: adding a preset for an
  // un-vetted host fails HERE, loudly, instead of silently bypassing the
  // disclosure gate. Such endpoints stay fully reachable through the generic
  // `openai-compat` tile, which routes them through that gate as designed.
  it('every pinned preset endpoint is already on the vetted sub-processor allowlist', () => {
    const offenders = LLM_CATALOG
      .filter((e) => e.base_url_default !== undefined)
      .filter((e) => !isAllowlistedEndpoint(e.base_url_default!))
      .map((e) => `${catalogEntryKey(e)} → ${e.base_url_default!}`);

    expect(offenders).toEqual([]);
  });

  it('every entry declares a verification level', () => {
    for (const entry of LLM_CATALOG) {
      expect(['native', 'verified', 'experimental']).toContain(entry.verification);
    }
  });

  // The vault slot now rides on the endpoint, so the host-matching in
  // `resolveCatalogKey` decides which credential an endpoint is handed. That
  // makes it a security boundary, not just a UI convenience: a host that could
  // impersonate a preset would inherit that preset's key — or, worse, could
  // impersonate a LOOPBACK preset and thereby claim `vault_slot: null`, which is
  // the "needs no credential" state readiness checks trust.
  describe('vaultSlotForEndpoint — slot inheritance under a hostile base URL', () => {
    it('a suffix-spoofing host cannot inherit a vendor preset’s slot', () => {
      expect(vaultSlotForEndpoint('openai', 'https://api.groq.com.attacker.com/v1')).not.toBe('GROQ_API_KEY');
      expect(vaultSlotForEndpoint('openai', 'https://groq.com.evil.io/v1')).not.toBe('GROQ_API_KEY');
      expect(vaultSlotForEndpoint('openai', 'https://evil.com/?proxy=api.groq.com')).not.toBe('GROQ_API_KEY');
    });

    it('a remote host cannot masquerade as a loopback runtime', () => {
      // Loopback endpoints are credential-OPTIONAL: readiness does not demand a
      // key. A remote host that reached that state would slip past the key check.
      expect(endpointNeedsCredential('openai', 'https://localhost.attacker.com:11434/v1')).toBe(true);
      expect(vaultSlotForEndpoint('openai', 'https://localhost.attacker.com:11434/v1')).not.toBe('OLLAMA_API_KEY');
    });

    it('a legitimate vendor subdomain still resolves to the vendor slot', () => {
      expect(vaultSlotForEndpoint('openai', 'https://eu.groq.com/v1')).toBe('GROQ_API_KEY');
    });

    it('an unrecognised or empty endpoint falls back to the legacy slot, never to key-less', () => {
      expect(vaultSlotForEndpoint('openai', '')).toBe('MISTRAL_API_KEY');
      expect(vaultSlotForEndpoint('openai', 'https://some-proxy.example.com/v1')).toBe('MISTRAL_API_KEY');
    });

    it('loopback presets get their OWN slot, and do not require a key', () => {
      // Their own slot is what keeps the leak shut: a Mistral key lives elsewhere
      // and can never reach them. But an authenticated local gateway (vLLM or
      // LiteLLM with --api-key) still has somewhere to put its key — an earlier
      // cut used `null` here and silently 401'd every such install.
      expect(vaultSlotForEndpoint('openai', 'http://localhost:11434/v1')).toBe('OLLAMA_API_KEY');
      expect(vaultSlotForEndpoint('openai', 'http://localhost:8000/v1')).toBe('VLLM_API_KEY');
      expect(endpointNeedsCredential('openai', 'http://localhost:11434/v1')).toBe(false);
      // Conservative default: an endpoint we cannot place still needs a key.
      expect(endpointNeedsCredential('openai', 'https://unknown.example.com/v1')).toBe(true);
    });
  });

  it('only entries with a proven wire are non-experimental', () => {
    // The two native providers, plus every preset whose tool-calling has been
    // PROVEN by a real round-trip in `tests/online/provider-preset-reachability`.
    //
    // `ollama` earned its place with a full tool_use → tool_result → answer run
    // on qwen2.5:7b — mutation-checked, so the assertion is known to be capable
    // of failing. `fireworks` joined it (2026-07-14) on gpt-oss-120b via the same
    // round-trip. The rest connect but are unproven: they stay `experimental`,
    // and the settings UI says so on the tile. Adding a preset without proving
    // it therefore fails HERE, which is the point.
    const proven = LLM_CATALOG
      .filter((e) => e.verification !== 'experimental')
      .map(catalogEntryKey)
      .sort();

    expect(proven).toEqual(['anthropic', 'fireworks', 'mistral', 'ollama']);
  });

  // Per-entry requires_base_url + requires_region matrix. UI uses these
  // to render conditional form fields, so a regression here would break the
  // LLM page (e.g. showing a base-URL input for Anthropic, or hiding it
  // for the generic OpenAI-compatible preset).
  it.each([
    ['anthropic',     { requires_base_url: false, requires_region: false }],
    ['vertex',        { requires_base_url: false, requires_region: true  }],
    ['mistral',       { requires_base_url: false, requires_region: false }],
    ['openai-compat', { requires_base_url: true,  requires_region: false }],
    ['custom',        { requires_base_url: true,  requires_region: false }],
  ] as const)('%s has expected requires_base_url/requires_region flags', (key, expected) => {
    const entry = getCatalogEntryByKey(key)!;
    expect(entry.requires_base_url).toBe(expected.requires_base_url);
    expect(entry.requires_region).toBe(expected.requires_region);
  });

  it('anthropic models pin Sonnet/Opus/Haiku with provider-specific IDs', () => {
    const entry = getCatalogForProvider('anthropic')!;
    // Three balanced Sonnets (4.6 default + opt-in Sonnet 5 and 5.5), four deep
    // (Opus 4.6 default + Opus 5 + opt-in Opus 5.5 + Fable 5), one fast.
    const tiers = entry.models.map((m) => m.tier).sort();
    expect(tiers).toEqual(['balanced', 'balanced', 'balanced', 'deep', 'deep', 'deep', 'deep', 'fast']);
    // Listed in this order: each 5.5 right after its 5 predecessor.
    expect(entry.models.map((m) => m.id)).toEqual([
      'claude-sonnet-4-6', 'claude-sonnet-5', 'claude-sonnet-5-5',
      'claude-opus-4-6', 'claude-opus-5', 'claude-opus-5-5', 'claude-fable-5',
      'claude-haiku-4-5-20251001',
    ]);
    const byId = Object.fromEntries(entry.models.map((m) => [m.id, m]));
    expect(byId['claude-sonnet-4-6']?.tier).toBe('balanced');
    expect(byId['claude-sonnet-5']?.tier).toBe('balanced');
    expect(byId['claude-opus-4-6']?.tier).toBe('deep');
    expect(byId['claude-opus-5']?.tier).toBe('deep');
    expect(byId['claude-opus-5']?.pricing).toEqual({ input: 5, output: 25 });
    expect(byId['claude-opus-5']?.context_window).toBe(1_000_000);
    expect(byId['claude-fable-5']?.tier).toBe('deep');
    expect(byId['claude-fable-5']?.pricing).toEqual({ input: 10, output: 50 });
    expect(byId['claude-fable-5']?.context_window).toBe(1_000_000);
    // Haiku ID has date suffix on Anthropic Direct, NOT on Vertex — pin both.
    expect(byId['claude-haiku-4-5-20251001']?.tier).toBe('fast');
    // Canonical pricing (mirrors MODEL_CAPABILITIES — the pre-existing Opus
    // 15/75 + Haiku 0.80/4 drift was corrected in the Sonnet 5 pass).
    expect(byId['claude-sonnet-4-6']?.pricing).toEqual({ input: 3, output: 15 });
    expect(byId['claude-sonnet-5']?.pricing).toEqual({ input: 2, output: 10 });
    expect(byId['claude-sonnet-5']?.context_window).toBe(1_000_000);
    expect(byId['claude-sonnet-5-5']?.tier).toBe('balanced');
    expect(byId['claude-sonnet-5-5']?.label).toBe('Sonnet 5.5');
    expect(byId['claude-sonnet-5-5']?.pricing).toEqual({ input: 2, output: 10 });
    expect(byId['claude-sonnet-5-5']?.context_window).toBe(1_000_000);
    expect(byId['claude-opus-5-5']?.tier).toBe('deep');
    expect(byId['claude-opus-5-5']?.label).toBe('Opus 5.5');
    expect(byId['claude-opus-5-5']?.pricing).toEqual({ input: 4, output: 20 });
    expect(byId['claude-opus-5-5']?.context_window).toBe(1_000_000);
    expect(byId['claude-opus-4-6']?.pricing).toEqual({ input: 5, output: 25 });
    expect(byId['claude-haiku-4-5-20251001']?.pricing).toEqual({ input: 1, output: 5 });
    expect(byId['claude-sonnet-4-6']?.notes).toContain('Recommended');
  });

  it('every catalog model in MODEL_CAPABILITIES mirrors its pricing + context window (SoT drift guard)', () => {
    // catalog.ts re-literals pricing/context_window that models.ts (MODEL_CAPABILITIES) owns,
    // and has drifted before (Opus 15/75, Haiku 0.80/4, corrected in the Sonnet 5 pass). Derive
    // the expectation from the SoT so any future divergence fails HERE, not as a wrong cost display.
    // `tier_models` re-literals the same fields, so it is under the same guard.
    let checked = 0;
    for (const model of LLM_CATALOG.flatMap((cat) => [...cat.models, ...(cat.tier_models ?? [])])) {
      const cap = MODEL_CAPABILITIES[model.id];
      if (!cap) continue; // custom / provider-specific ids not in the registry
      checked++;
      expect(model.context_window, `${model.id} context_window`).toBe(cap.contextWindow);
      // Registry-backed entries must CARRY pricing — a truthy-guard here let a
      // deleted pricing field skip the drift check silently (pr-review #1162).
      expect(model.pricing, `${model.id} must carry pricing`).toBeDefined();
      expect(model.pricing!.input, `${model.id} pricing.input`).toBe(cap.pricing.input);
      expect(model.pricing!.output, `${model.id} pricing.output`).toBe(cap.pricing.output);
    }
    expect(checked).toBeGreaterThan(0); // the guard actually exercised the registry-backed entries
  });

  it('a Mistral catalog model lists vision exactly when the registry gives it vision', () => {
    // Medium 3.5 was listed text-only here while the registry (verified live) and Mistral's
    // model list both give it vision.
    const mistral = getCatalogEntryByKey('mistral')!;
    expect(mistral.models.length).toBeGreaterThan(0);
    for (const model of mistral.models) {
      const cap = MODEL_CAPABILITIES[model.id];
      expect(cap, model.id).toBeDefined();
      expect(model.capabilities?.includes('vision') ?? false, `${model.id} vision`).toBe(cap!.features.vision);
    }
  });

  it('vertex models use Vertex-specific IDs (haiku drops date suffix)', () => {
    const entry = getCatalogForProvider('vertex')!;
    const byTier = Object.fromEntries(entry.models.map((m) => [m.tier, m]));
    expect(byTier['balanced']?.id).toBe('claude-sonnet-4-6');
    expect(byTier['deep']?.id).toBe('claude-opus-4-6');
    // CRITICAL: vertex haiku is 'claude-haiku-4-5', NOT 'claude-haiku-4-5-20251001'
    // (matches VERTEX_MODEL_MAP in src/types/models.ts).
    expect(byTier['fast']?.id).toBe('claude-haiku-4-5');
  });

  it('mistral preset pins dated snapshots and EU/EFTA inference residency', () => {
    const entry = getCatalogEntryByKey('mistral')!;
    // Pinned to dated snapshots — mirrors MISTRAL_MODEL_MAP. The previous
    // catalog shipped `*-latest` aliases which auto-roll at Mistral's
    // discretion, silently shifting cost + behaviour mid-billing-period.
    // Updated 2026-05-24: mistral-small-2603 retired, replaced by gen-3
    // ministrals in haiku slot; Large 3 ctx 256k + new $0.50/$1.50 pricing.
    expect(entry.models.map((m) => m.id)).toEqual([
      'mistral-medium-2604',
      'mistral-large-2512',
      'ministral-14b-2512',
      'ministral-3b-2512',
      'ministral-8b-2512',
    ]);
    expect(entry.default_residency).toContain('EU/EFTA inference');
    expect(entry.base_url_default).toBe('https://api.eu.mistral.ai/v1');
    expect(entry.preset_id).toBe('mistral');
    expect(entry.provider).toBe('openai');
    // Tier mapping (2026-05-29 refresh): ministral-8b ↔ fast, ministral-14b ↔
    // balanced, mistral-large-3 ↔ deep (magistral dropped — deprecated). Kept
    // in sync with MISTRAL_MODEL_MAP. ministral-3b stays listed as opt-in fast.
    const byId = Object.fromEntries(entry.models.map((m) => [m.id, m]));
    expect(byId['ministral-3b-2512']?.tier).toBe('fast');
    expect(byId['ministral-8b-2512']?.tier).toBe('fast');
    expect(byId['ministral-14b-2512']?.tier).toBe('balanced');
    // Deep default is now Medium 3.5 (Large 3 kept as legacy option, still deep-tier).
    expect(byId['mistral-medium-2604']?.tier).toBe('deep');
    // Headline prices are the EU endpoint's: list × 1.1.
    expect(byId['mistral-medium-2604']?.pricing).toEqual({ input: 1.65, output: 8.25 });
    expect(byId['mistral-large-2512']?.tier).toBe('deep');
    // Mistral Large 3 pricing — 75% cut vs Large 2 ($0.50/$1.50 list)
    expect(byId['mistral-large-2512']?.pricing).toEqual({ input: 0.55, output: 1.65 });
  });

  it('generic OpenAI-compatible preset accepts free-text model + base URL', () => {
    const entry = getCatalogEntryByKey('openai-compat')!;
    expect(entry.models).toHaveLength(0);
    expect(entry.requires_base_url).toBe(true);
    expect(entry.preset_id).toBe('openai-compat');
    expect(entry.provider).toBe('openai');
    expect(entry.base_url_default).toBeUndefined();
  });

  it('mistral preset is ordered before the generic openai-compat preset', () => {
    // Visual priority guarantee for the EU-sovereign button — surfaced
    // above the catch-all OpenAI-compatible option in the picker.
    const order = LLM_CATALOG.map(catalogEntryKey);
    expect(order.indexOf('mistral')).toBeLessThan(order.indexOf('openai-compat'));
    expect(order.indexOf('anthropic')).toBeLessThan(order.indexOf('mistral'));
  });

  it('custom provider has zero preset models (user supplies free-text model ID)', () => {
    const entry = getCatalogForProvider('custom')!;
    expect(entry.models).toHaveLength(0);
    expect(entry.requires_base_url).toBe(true);
  });

  it('getCatalogForProvider returns the first openai entry (mistral) — preset disambig is UI-side', () => {
    // Backward-compat: callers reading by `provider` get the first match.
    // The UI uses `getCatalogEntryByKey` with the preset_id when it needs
    // to distinguish mistral vs openai-compat.
    const entry = getCatalogForProvider('openai' as LLMProvider)!;
    expect(entry.preset_id).toBe('mistral');
  });

  it('returns undefined for an unknown provider', () => {
    // @ts-expect-error — testing unknown provider
    expect(getCatalogForProvider('bogus')).toBeUndefined();
  });

  it('LLM_CATALOG is runtime-frozen against accidental mutation', () => {
    expect(Object.isFrozen(LLM_CATALOG)).toBe(true);
    const anthropic = getCatalogForProvider('anthropic')!;
    expect(Object.isFrozen(anthropic)).toBe(true);
    expect(Object.isFrozen(anthropic.models)).toBe(true);
    expect(Object.isFrozen(anthropic.models[0])).toBe(true);
  });

  it('getCatalogEntryByKey returns undefined for unknown keys', () => {
    expect(getCatalogEntryByKey('does-not-exist')).toBeUndefined();
    expect(getCatalogEntryByKey('')).toBeUndefined();
  });

  it('catalogEntryKey falls back to provider when preset_id is absent', () => {
    const anthropic = getCatalogForProvider('anthropic')!;
    expect(anthropic.preset_id).toBeUndefined();
    expect(catalogEntryKey(anthropic)).toBe('anthropic');
    const mistral = getCatalogEntryByKey('mistral')!;
    expect(mistral.preset_id).toBe('mistral');
    expect(catalogEntryKey(mistral)).toBe('mistral');
  });
});

describe('LLM_CATALOG.tier_models (per-tier picker options on a free-text tile)', () => {
  // This pins MEMBERSHIP only. Whether each id is still served is a property of the
  // provider, not of this file: tests/online/picker-models-served.test.ts asks
  // Fireworks. The old name of this test said "served" and measured membership,
  // which is how six withdrawn ids sat in the dropdown behind a green test.
  it('fireworks pins exactly this picker list — no tier tag', () => {
    const entry = getCatalogEntryByKey('fireworks')!;
    expect((entry.tier_models ?? []).map((m) => m.id)).toEqual([
      'accounts/fireworks/models/deepseek-v4p1-flash-1017',
      'accounts/fireworks/models/deepseek-v4p1-flash',
      'accounts/fireworks/models/glm-5p3',
      'accounts/fireworks/models/kimi-k3',
      'accounts/fireworks/models/minimax-m3',
    ]);
    for (const m of entry.tier_models ?? []) {
      // All are `tier: null` in MODEL_CAPABILITIES (preset-slot models, no
      // measured tier map) — a `tier` tag here would fake a band mapping.
      expect(m.tier, `${m.id} must not fake a tier band`).toBeUndefined();
      // Vision (2026-08-14): the candidates whose wire was validated live
      // (fireworks-vision online test) carry 'vision' — two since qwen3p7-plus
      // was withdrawn and left the list (2026-10-12); the genuinely
      // text-only siblings stay ['tool_use'].
      const visionIds = new Set([
        'accounts/fireworks/models/kimi-k3',
        'accounts/fireworks/models/minimax-m3',
      ]);
      expect(m.capabilities, m.id).toEqual(visionIds.has(m.id) ? ['vision', 'tool_use'] : ['tool_use']);
      expect(m.residency).toContain('Fireworks');
    }
  });

  it('the tile stays free-text: tier_models does NOT touch models or main_chat_models', () => {
    // `models: []` is the tile contract (free-text model id, no pretended tier
    // map) and `tier_models` exists precisely so that contract stays intact.
    // A standard-mode picker for fireworks would be the #459 lie.
    const entry = getCatalogEntryByKey('fireworks')!;
    expect(entry.models).toHaveLength(0);
    expect(entry.main_chat_models).toBeUndefined();
  });

  it('tier_models appears only on entries with an allowlisted pinned endpoint', () => {
    // Same DPA/sub-processor tripwire as the base_url_default test above: a
    // tier_models list implies lynox may route a user's data to that host from
    // a picker option, so the entry must pin a vetted endpoint.
    const offenders = LLM_CATALOG
      .filter((e) => (e.tier_models?.length ?? 0) > 0)
      .filter((e) => e.base_url_default === undefined || !isAllowlistedEndpoint(e.base_url_default))
      .map(catalogEntryKey);
    expect(offenders).toEqual([]);
  });

  it('every tier_models id is registered in MODEL_CAPABILITIES (no unmeasured picker option)', () => {
    for (const entry of LLM_CATALOG) {
      for (const m of entry.tier_models ?? []) {
        expect(MODEL_CAPABILITIES[m.id], `${catalogEntryKey(entry)} → ${m.id}`).toBeDefined();
      }
    }
  });

  it('tier_models is runtime-frozen like models', () => {
    const entry = getCatalogEntryByKey('fireworks')!;
    expect(Object.isFrozen(entry.tier_models)).toBe(true);
    expect(Object.isFrozen(entry.tier_models![0])).toBe(true);
    expect(Object.isFrozen(entry.tier_models![0]!.pricing)).toBe(true);
  });
});

describe('LLM_CATALOG.main_chat_models (standard-mode picker options)', () => {
  // The main-chat picker renders these verbatim; each option's (tier, balanced_model?)
  // MUST be a config the engine's tier router resolves BACK to the same model — the
  // #459 anti-pattern is a picker option that silently routes elsewhere.
  it('anthropic offers one option per reachable band, balanced split by Sonnet variant', () => {
    const entry = getCatalogForProvider('anthropic')!;
    expect(entry.main_chat_models).toEqual([
      { id: 'claude-haiku-4-5-20251001', tier: 'fast' },
      { id: 'claude-sonnet-4-6', tier: 'balanced', balanced_model: 'claude-sonnet-4-6' },
      { id: 'claude-sonnet-5', tier: 'balanced', balanced_model: 'claude-sonnet-5' },
      { id: 'claude-sonnet-5-5', tier: 'balanced', balanced_model: 'claude-sonnet-5-5' },
      { id: 'claude-opus-4-6', tier: 'deep' },
    ]);
  });

  it('anthropic offers Sonnet 5.5 as a balanced option but no Opus 5.5 option, since deep routes through MODEL_MAP', () => {
    const opts = getCatalogForProvider('anthropic')!.main_chat_models ?? [];
    expect(opts.filter((o) => o.id === 'claude-sonnet-5-5')).toEqual([
      { id: 'claude-sonnet-5-5', tier: 'balanced', balanced_model: 'claude-sonnet-5-5' },
    ]);
    expect(opts.map((o) => o.id)).not.toContain('claude-opus-5-5');
    expect(opts.filter((o) => o.tier === 'deep').map((o) => o.id)).toEqual([MODEL_MAP.deep]);
  });

  it('offers no held-back model in any picker list of any provider', () => {
    for (const entry of LLM_CATALOG) {
      const offered = [
        ...entry.models.map((m) => m.id),
        ...(entry.main_chat_models ?? []).map((o) => o.id),
        ...(entry.tier_models ?? []).map((m) => m.id),
      ];
      for (const id of HELD_BACK_MODEL_IDS) expect(offered, `${catalogEntryKey(entry)} offers ${id}`).not.toContain(id);
    }
  });

  it('holds back no model, and offers both 5.5 models in the Anthropic catalog again', () => {
    expect(HELD_BACK_ANTHROPIC_MODELS).toEqual([]);
    expect([...HELD_BACK_MODEL_IDS]).toEqual([]);
    const ids = getCatalogForProvider('anthropic')!.models.map((m) => m.id);
    expect(ids).toContain('claude-sonnet-5-5');
    expect(ids).toContain('claude-opus-5-5');
  });

  it('selecting Sonnet 5.5 as balanced_model routes balanced to it and leaves MODEL_MAP unchanged', () => {
    expect(resolveBalancedModel({ balanced_model: 'claude-sonnet-5-5' })).toBe('claude-sonnet-5-5');
    try {
      setBalancedModelResolver('claude-sonnet-5-5');
      expect(getModelId('balanced', 'anthropic')).toBe('claude-sonnet-5-5');
    } finally {
      setBalancedModelResolver(null);
    }
    expect(MODEL_MAP).toEqual({
      deep: 'claude-opus-4-6',
      balanced: 'claude-sonnet-4-6',
      fast: 'claude-haiku-4-5-20251001',
    });
  });

  it('mistral offers exactly the 3 tier representatives — Ministral 3B (fast extra) is EXCLUDED', () => {
    // fast→ministral-8b (MISTRAL_MODEL_MAP), so 3B is a catalog extra a
    // default_tier:'fast' write can never reach; listing it would be the #459 lie.
    const entry = getCatalogEntryByKey('mistral')!;
    expect(entry.main_chat_models).toEqual([
      { id: 'ministral-8b-2512', tier: 'fast' },
      // balanced == deep == Medium 3.5 (WS2: the 14B main fell below the R1/R3
      // floor; Mistral has nothing stronger) — two bands, one model, NOT deduped
      // so the composer's deep band keeps its model label.
      { id: 'mistral-medium-2604', tier: 'balanced' },
      { id: 'mistral-medium-2604', tier: 'deep' },
    ]);
    const ids = (entry.main_chat_models ?? []).map((o) => o.id);
    expect(ids).not.toContain('ministral-3b-2512');
    // Non-Anthropic bands carry NO balanced_model (Mistral doesn't honour the override).
    expect((entry.main_chat_models ?? []).every((o) => o.balanced_model === undefined)).toBe(true);
  });

  it('every main_chat_models option maps to a model the catalog actually lists', () => {
    for (const entry of LLM_CATALOG) {
      for (const opt of entry.main_chat_models ?? []) {
        expect(entry.models.some((m) => m.id === opt.id), `${catalogEntryKey(entry)} → ${opt.id}`).toBe(true);
        // A balanced_model, when present, equals the option id (round-trips the pick).
        if (opt.balanced_model !== undefined) {
          expect(opt.tier).toBe('balanced');
          expect(opt.balanced_model).toBe(opt.id);
        }
      }
    }
  });

  it('free-text providers (openai-compat, custom) expose no main_chat_models', () => {
    expect(getCatalogEntryByKey('openai-compat')!.main_chat_models).toBeUndefined();
    expect(getCatalogForProvider('custom')!.main_chat_models).toBeUndefined();
  });

  it('main_chat_models is runtime-frozen', () => {
    const entry = getCatalogForProvider('anthropic')!;
    expect(Object.isFrozen(entry.main_chat_models)).toBe(true);
    expect(Object.isFrozen(entry.main_chat_models![0])).toBe(true);
  });

  // ── The anti-#459 end-to-end guard ──
  // Every picker option's (tier[, balanced_model]) MUST resolve, through the
  // SAME maps the engine's tier router uses on the wire, back to the option's own
  // id. This is what makes the picker honest: a `default_tier`/`balanced_model`
  // write can never silently route to a different model than the label shown.
  it('anthropic: each option resolves to its own id via MODEL_MAP / resolveBalancedModel', () => {
    for (const opt of getCatalogForProvider('anthropic')!.main_chat_models ?? []) {
      const resolved = opt.tier === 'balanced'
        ? resolveBalancedModel({ balanced_model: opt.balanced_model })
        : MODEL_MAP[opt.tier];
      expect(resolved, `${opt.id} (tier=${opt.tier}, balanced_model=${opt.balanced_model})`).toBe(opt.id);
    }
  });

  it('mistral: each option resolves to its own id via MISTRAL_MODEL_MAP', () => {
    for (const opt of getCatalogEntryByKey('mistral')!.main_chat_models ?? []) {
      expect(MISTRAL_MODEL_MAP[opt.tier], `${opt.id} (tier=${opt.tier})`).toBe(opt.id);
    }
  });

  it('vertex: each option resolves to its own id via VERTEX_MODEL_MAP (haiku suffix-drop)', () => {
    // Vertex builds main_chat_models too (VERTEX_MODEL_MAP; fast = claude-haiku-4-5,
    // NOT the ...-20251001 direct id). No balanced variant (vertex doesn't honour
    // the balanced_model override), so every option is a plain tier representative.
    const opts = getCatalogForProvider('vertex')!.main_chat_models ?? [];
    expect(opts.length).toBeGreaterThan(0);
    for (const opt of opts) {
      expect(opt.balanced_model).toBeUndefined();
      expect(VERTEX_MODEL_MAP[opt.tier], `${opt.id} (tier=${opt.tier})`).toBe(opt.id);
    }
  });
});

describe('mainChatTierLabels (composer picker — name-enrichment + hide)', () => {
  it('anthropic: per-tier labels, balanced defaults to the configured Sonnet 4.6', () => {
    const entry = getCatalogForProvider('anthropic')!;
    // Labels carry the registry context window (2026-08-09: every model
    // picker states the window — "· 200k" / "· 1M").
    expect(mainChatTierLabels(entry, resolveBalancedModel({}))).toEqual({
      fast: 'Haiku 4.5 · 200k',
      balanced: 'Sonnet 4.6 · 200k',
      deep: 'Opus 4.6 · 1M',
    });
  });

  it('anthropic: balanced label follows the tenant-selected Sonnet variant (5)', () => {
    const entry = getCatalogForProvider('anthropic')!;
    const resolved = resolveBalancedModel({ balanced_model: 'claude-sonnet-5' });
    expect(mainChatTierLabels(entry, resolved)?.balanced).toBe('Sonnet 5 · 1M');
  });

  it('mistral: the three tier representatives, labelled', () => {
    const entry = getCatalogEntryByKey('mistral')!;
    expect(mainChatTierLabels(entry, resolveBalancedModel({}))).toEqual({
      fast: 'Ministral 8B · 256k',
      balanced: 'Mistral Medium 3.5 · 256k',
      deep: 'Mistral Medium 3.5 · 256k',
    });
  });

  it('free-text providers (openai-compat, custom) yield undefined → picker hides', () => {
    expect(mainChatTierLabels(getCatalogEntryByKey('openai-compat')!, resolveBalancedModel({}))).toBeUndefined();
    expect(mainChatTierLabels(getCatalogForProvider('custom')!, resolveBalancedModel({}))).toBeUndefined();
  });

  it('a single-model provider (all tiers → one id) yields undefined → picker hides', () => {
    // Synthetic entry: three bands, all pointing at the SAME catalog model.
    // The distinct-count guard must collapse it to undefined so a proxy that
    // serves exactly one model never shows a fake 3-way picker.
    const oneModel: CatalogProviderEntry = {
      provider: 'openai',
      preset_id: 'synthetic-single',
      label: 'Synthetic single-model',
      models: [{ id: 'only-model', label: 'The Only Model', tier: 'balanced' }],
      main_chat_models: [
        { id: 'only-model', tier: 'fast' },
        { id: 'only-model', tier: 'balanced' },
        { id: 'only-model', tier: 'deep' },
      ],
    } as unknown as CatalogProviderEntry;
    expect(mainChatTierLabels(oneModel, resolveBalancedModel({}))).toBeUndefined();
  });

  it('two distinct models across bands DO surface (≥2 is the real-picker threshold)', () => {
    const twoModel: CatalogProviderEntry = {
      provider: 'openai',
      preset_id: 'synthetic-two',
      label: 'Synthetic two-model',
      models: [
        { id: 'small', label: 'Small', tier: 'fast' },
        { id: 'big', label: 'Big', tier: 'deep' },
      ],
      main_chat_models: [
        { id: 'small', tier: 'fast' },
        { id: 'big', tier: 'deep' },
      ],
    } as unknown as CatalogProviderEntry;
    expect(mainChatTierLabels(twoModel, resolveBalancedModel({}))).toEqual({ fast: 'Small', deep: 'Big' });
  });

  it('the distinct threshold is on model id, NOT label — two ids, one shared label still surfaces', () => {
    // Two genuinely different models that happen to render the same display
    // label. There IS a real choice (different ids route differently), so the
    // picker must surface — deduping on the label would wrongly collapse+hide it.
    const sharedLabel: CatalogProviderEntry = {
      provider: 'openai',
      preset_id: 'synthetic-collision',
      label: 'Synthetic label-collision',
      models: [
        { id: 'model-a', label: 'Same Name', tier: 'fast' },
        { id: 'model-b', label: 'Same Name', tier: 'deep' },
      ],
      main_chat_models: [
        { id: 'model-a', tier: 'fast' },
        { id: 'model-b', tier: 'deep' },
      ],
    } as unknown as CatalogProviderEntry;
    expect(mainChatTierLabels(sharedLabel, resolveBalancedModel({}))).toEqual({ fast: 'Same Name', deep: 'Same Name' });
  });
});

describe('mainChatTierLabelsFromTierSet (hybrid picker — labels follow the tier_set, not the base provider)', () => {
  it('labels each tier by its configured slot model, across providers', () => {
    // The exact bug: hybrid config with balanced→Mistral Large, deep→Sonnet, but
    // the picker showed the Anthropic default (balanced "Sonnet 5", deep "Opus 4.6").
    // Labels must now follow the tier_set — catalog-wide by model id.
    const tierSet: TierSet = {
      fast: { provider: 'anthropic', model_id: 'claude-haiku-4-5-20251001' },
      balanced: { provider: 'mistral', model_id: 'mistral-large-2512' },
      deep: { provider: 'anthropic', model_id: 'claude-sonnet-5' },
    };
    expect(mainChatTierLabelsFromTierSet(tierSet, 'anthropic')).toEqual({
      fast: 'Haiku 4.5 · 200k',
      balanced: 'Mistral Large 3 · 256k', // NOT the base-provider "Sonnet 5"
      deep: 'Sonnet 5 · 1M', // NOT the base-provider "Opus 4.6"
    });
  });

  it('falls an unset tier back to the base provider tier model', () => {
    // Only balanced is overridden; fast/deep fall back to the base (anthropic).
    const tierSet: TierSet = { balanced: { provider: 'mistral', model_id: 'mistral-large-2512' } };
    const out = mainChatTierLabelsFromTierSet(tierSet, 'anthropic');
    expect(out?.balanced).toBe('Mistral Large 3 · 256k');
    expect(out?.fast).toBe('Haiku 4.5 · 200k');
    expect(out?.deep).toBe('Opus 4.6 · 1M');
  });

  it('labels a Fireworks slot via tier_models — never the raw accounts/… path', () => {
    // A Fireworks model lives ONLY in the entry's `tier_models` (the tile's
    // `models` is free-text-empty), so the catalog-wide label lookup must scan
    // tier_models too. Before that, a custom hybrid with a Fireworks deep slot
    // labelled the composer band with the raw 'accounts/fireworks/models/…' id.
    const tierSet: TierSet = {
      fast: { provider: 'anthropic', model_id: 'claude-haiku-4-5-20251001' },
      deep: {
        provider: 'openai',
        model_id: 'accounts/fireworks/models/glm-5p3',
        api_base_url: 'https://api.fireworks.ai/inference/v1',
      },
    };
    const out = mainChatTierLabelsFromTierSet(tierSet, 'anthropic');
    expect(out?.deep).toBe('GLM 5.3 · 1M');
    expect(out?.fast).toBe('Haiku 4.5 · 200k');
  });

  it('a slot that still names a WITHDRAWN Fireworks id shows its raw path', () => {
    // glm-5p2 left the picker when the provider withdrew it. A config that still
    // names it keeps its price (MODEL_CAPABILITIES row) but loses the label, so
    // the band shows the raw id: honest, since the slot is not a picker choice.
    const tierSet: TierSet = {
      fast: { provider: 'anthropic', model_id: 'claude-haiku-4-5-20251001' },
      deep: {
        provider: 'openai',
        model_id: 'accounts/fireworks/models/glm-5p2',
        api_base_url: 'https://api.fireworks.ai/inference/v1',
      },
    };
    const out = mainChatTierLabelsFromTierSet(tierSet, 'anthropic');
    expect(out?.deep).toBe('accounts/fireworks/models/glm-5p2 · 1M');
  });

  it('formatContextWindow: the shorthand behind every picker label', () => {
    // Decimal-k windows (256_000 → 256k) win over the binary divisor trap; binary
    // windows render conventionally; exact millions to M. '' for unknown.
    expect(formatContextWindow(1_000_000)).toBe('1M');
    expect(formatContextWindow(262_144)).toBe('256k');
    expect(formatContextWindow(131_072)).toBe('128k');
    expect(formatContextWindow(524_288)).toBe('512k');
    expect(formatContextWindow(200_000)).toBe('200k');
    expect(formatContextWindow(256_000)).toBe('256k');
    expect(formatContextWindow(128_000)).toBe('128k');
    expect(formatContextWindow(undefined)).toBe('');
    expect(formatContextWindow(0)).toBe('');
  });
});

describe('resolveCatalogKey', () => {
  // Single-entry providers — base URL is irrelevant; preset is forced.
  it.each([
    ['anthropic', undefined,                       'anthropic'],
    ['anthropic', 'https://api.anthropic.com',     'anthropic'],
    ['vertex',    undefined,                       'vertex'],
    ['custom',    'https://litellm.local',         'custom'],
  ] as const)('single-entry provider %s + url=%s → %s', (provider, url, expected) => {
    expect(resolveCatalogKey(provider as LLMProvider, url)).toBe(expected);
  });

  // Multi-preset provider (openai) — disambiguation by hostname.
  it('mistral host (api.mistral.ai) activates the mistral preset', () => {
    expect(resolveCatalogKey('openai', 'https://api.mistral.ai/v1')).toBe('mistral');
  });
  it('mistral subdomain (eu.mistral.ai) activates the mistral preset', () => {
    expect(resolveCatalogKey('openai', 'https://eu.mistral.ai/v1')).toBe('mistral');
  });
  it('the global endpoint, saved before the move to the EU one, still activates the mistral preset', () => {
    expect(resolveCatalogKey('openai', 'https://api.mistral.ai/v1')).toBe('mistral');
    expect(resolveCatalogKey('openai', 'https://api.eu.mistral.ai/v1')).toBe('mistral');
  });
  it('the bare apex (mistral.ai), which serves no API, no longer activates the mistral preset', () => {
    // The preset now pins `api.eu.mistral.ai`, whose apex is `eu.mistral.ai`. `mistral.ai` itself
    // is no endpoint; it lands on the generic tile, which asks for the URL and shows the disclosure.
    expect(resolveCatalogKey('openai', 'https://mistral.ai/v1')).toBe('openai-compat');
  });
  it('hostname normalises case', () => {
    expect(resolveCatalogKey('openai', 'https://API.MISTRAL.AI/v1')).toBe('mistral');
  });
  it('a preset host matches at a label boundary, not as a longer name ending in it', () => {
    // The preset decides which credential slot an endpoint is handed.
    expect(resolveCatalogKey('openai', 'https://notmistral.ai/v1')).toBe('openai-compat');
  });
  it('an openai host with no preset falls through to openai-compat', () => {
    // openrouter.ai is deliberately NOT a preset: it is not on the vetted
    // sub-processor allowlist, so it must keep routing through the generic tile
    // and its disclosure gate. If someone ever adds an OpenRouter preset without
    // vetting the host, this line and the allowlist tripwire above both fire.
    expect(resolveCatalogKey('openai', 'https://openrouter.ai/api/v1')).toBe('openai-compat');
    expect(resolveCatalogKey('openai', 'https://api.deepseek.com/v1')).toBe('openai-compat');
  });

  // Ollama, LM Studio, vLLM and LocalAI ALL live on `localhost` — only the port
  // tells them apart. Matching on hostname alone resolved every one of them to
  // whichever sat first in the catalog, so a user who saved LM Studio would come
  // back to the Ollama tile. These pin the host:port comparison that fixes it.
  it('loopback presets are disambiguated by port, not just hostname', () => {
    expect(resolveCatalogKey('openai', 'http://localhost:11434/v1')).toBe('ollama');
    expect(resolveCatalogKey('openai', 'http://localhost:1234/v1')).toBe('lmstudio');
    expect(resolveCatalogKey('openai', 'http://localhost:8000/v1')).toBe('vllm');
    expect(resolveCatalogKey('openai', 'http://localhost:8080/v1')).toBe('localai');
  });

  it('every loopback spelling of the same port resolves to the same preset', () => {
    // `localhost`, `127.0.0.1` and `0.0.0.0` are the same machine, and users write
    // all three. Matching the literal string would send `127.0.0.1:11434` to the
    // GENERIC tile — whose slot is the shared one — and thus put the Mistral key,
    // in plaintext, on a local port.
    expect(resolveCatalogKey('openai', 'http://127.0.0.1:11434/v1')).toBe('ollama');
    expect(resolveCatalogKey('openai', 'http://0.0.0.0:1234/v1')).toBe('lmstudio');
  });

  it('a loopback host on an unknown port falls through to the generic tile', () => {
    // Failing to the generic tile (which shows the base-URL input the user needs)
    // is the safe direction — far better than silently claiming they are on Ollama
    // when they are running something else on :9999.
    expect(resolveCatalogKey('openai', 'http://localhost:9999/v1')).toBe('openai-compat');
  });

  it('remote gateway presets resolve by host', () => {
    expect(resolveCatalogKey('openai', 'https://api.groq.com/openai/v1')).toBe('groq');
    expect(resolveCatalogKey('openai', 'https://api.together.xyz/v1')).toBe('together');
    expect(resolveCatalogKey('openai', 'https://api.fireworks.ai/inference/v1')).toBe('fireworks');
  });
  it('hostile URL smuggling mistral.ai in path/query does not activate mistral', () => {
    // Substring-match used to leak: `'https://attacker.example.com/?proxy=mistral.ai'`
    // would have picked the Mistral preset. Hostname-match prevents that.
    expect(resolveCatalogKey('openai', 'https://attacker.example.com/?proxy=mistral.ai')).toBe('openai-compat');
    expect(resolveCatalogKey('openai', 'https://api.mistral.ai.attacker.com/v1')).toBe('openai-compat');
    expect(resolveCatalogKey('openai', 'https://example.com/mistral.ai/v1')).toBe('openai-compat');
  });
  it('malformed URL falls through to the generic openai-compat preset', () => {
    expect(resolveCatalogKey('openai', 'not-a-url')).toBe('openai-compat');
    expect(resolveCatalogKey('openai', 'mistral.ai')).toBe('openai-compat'); // missing scheme
  });
  it('no baseUrl supplied falls through to the requires_base_url preset', () => {
    // Empty/undefined api_base_url on a multi-preset provider — the user
    // hasn't picked, so render the input that asks them to. Generic
    // openai-compat is the only preset with requires_base_url=true.
    expect(resolveCatalogKey('openai', undefined)).toBe('openai-compat');
    expect(resolveCatalogKey('openai', '')).toBe('openai-compat');
  });
});

describe('providerIdentity', () => {
  // The status bar prints one name per provider an instance actually routes to,
  // and must count each provider once. Before this existed the name came from two
  // hard-coded slots in http-api, so a hybrid tenant on Mistral + Fireworks +
  // Anthropic saw exactly one of them.
  const label = (p: string, url?: string): string => providerIdentity(p, url).label;
  const key = (p: string, url?: string): string => providerIdentity(p, url).key;

  it('names a pinned host by its catalog brand', () => {
    expect(label('openai', 'https://api.mistral.ai/v1')).toBe('Mistral');
    expect(label('openai', 'https://api.fireworks.ai/inference/v1')).toBe('Fireworks AI');
    expect(label('openai', 'https://api.groq.com/openai/v1')).toBe('Groq');
    expect(label('openai', 'http://localhost:11434/v1')).toBe('Ollama (local)');
  });

  it('names the native providers without needing an endpoint', () => {
    expect(label('anthropic')).toBe('Anthropic');
    expect(label('vertex')).toBe('Google Vertex AI');
    expect(label('mistral')).toBe('Mistral');
  });

  it('gives the first-class mistral key the SAME identity as the pinned host', () => {
    // The registry key and `openai` + api.mistral.ai are one provider. Two keys
    // here would print "Mistral · Mistral" in the footer.
    expect(key('mistral')).toBe(key('openai', 'https://api.mistral.ai/v1'));
  });

  it('refuses to lend a brand to a host that only LOOKS like one', () => {
    // The security direction, and the reason a brand may come only from an entry
    // with a `base_url_default`: the generic openai-compat tile matches ANY host,
    // so a fall-through must never be allowed to print "Mistral".
    expect(label('openai', 'https://api.mistral.ai.attacker.com/v1')).toBe('OpenAI-compatible');
    expect(label('openai', 'https://attacker.example.com/?proxy=mistral.ai')).toBe('OpenAI-compatible');
    expect(label('openai', 'not-a-url')).toBe('OpenAI-compatible');
  });

  it('refuses a brand claimed by the PROVIDER KEY itself, in any casing', () => {
    // `tier_set` can arrive from LYNOX_TIER_SET_JSON. An exact-case ladder let a
    // single capital letter skip every branch above and fall through to the
    // raw-key path, which printed the claimed brand verbatim — one keystroke
    // defeating the endpoint pinning this function exists for.
    expect(label('Mistral', 'https://evil.example/v1')).toBe('Mistral');
    expect(key('Mistral', 'https://evil.example/v1')).toBe(key('mistral'));
    expect(label('MiStRaL')).toBe('Mistral');
    // A key that merely IMPERSONATES a brand — not a registered provider at all —
    // must not print it.
    expect(label('Fireworks AI')).toBe('Unknown provider');
    // Compared in SANITISED form on both sides. Against the raw display_name,
    // every brand containing a stripped character walked straight through:
    // 'Ollama (local)' sanitises to 'Ollama local', matched nothing, and was
    // printed verbatim — a borrowed brand wearing one less bracket.
    expect(label('Ollama (local)')).toBe('Unknown provider');
    expect(label('vLLM (self-hosted)')).toBe('Unknown provider');
    expect(label('Google Vertex AI (Claude)')).toBe('Unknown provider');
    expect(label('anthropic ')).toBe('Anthropic');
    expect(label('Google Vertex AI')).toBe('Unknown provider');
  });

  it('falls back to the wire label when no endpoint is configured', () => {
    expect(label('openai')).toBe('OpenAI-compatible');
    expect(label('custom')).toBe('Custom');
    expect(label('custom', 'https://proxy.internal/v1')).toBe('Custom');
  });

  it('keeps two unpinned endpoints apart even though they share a label', () => {
    // Both print 'OpenAI-compatible'. Keying the dedup on that string would drop
    // the second proxy — and with it any outage it is reporting.
    expect(label('openai', 'https://proxy-a.internal/v1')).toBe(label('openai', 'https://proxy-b.internal/v1'));
    expect(key('openai', 'https://proxy-a.internal/v1')).not.toBe(key('openai', 'https://proxy-b.internal/v1'));
    // Same host, different path/scheme spelling → still one provider.
    expect(key('openai', 'https://proxy-a.internal/v1')).toBe(key('openai', 'https://proxy-a.internal/openai/v1'));
  });

  it('does not answer a PROTOTYPE key with a garbage identity', () => {
    // The lookup key arrives from LYNOX_TIER_SET_JSON, and `{}['constructor']`
    // is a truthy Object.prototype member. An object-literal table answered
    // these with `{key: undefined, label: undefined}` — a blank provider name in
    // the response, and one shared dedup key collapsing two real providers.
    for (const hostile of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
      const id = providerIdentity(hostile);
      // Treated as what it is — an unregistered provider key — not as a table hit.
      expect(id.key).toBe(`provider:${hostile.toLowerCase()}`);
      expect(typeof id.label).toBe('string');
      expect(id.label.length).toBeGreaterThan(0);
    }
    // …and two of them still identify as two different providers, rather than
    // collapsing onto one `undefined` key and silently dropping the second.
    expect(key('constructor')).not.toBe(key('toString'));
  });

  it('normalises a trailing root dot into the same endpoint', () => {
    // `api.example.com.` and `api.example.com` are one host; two keys would list
    // one provider twice.
    expect(key('openai', 'https://gw.internal./v1')).toBe(key('openai', 'https://gw.internal/v1'));
  });

  it('bounds and sanitises an unregistered provider key', () => {
    // `ProviderKey` is open and LYNOX_TIER_SET_JSON is an untrusted boundary, so
    // whatever it carries reaches the status bar. Print it, but bounded and
    // without control characters or markup.
    expect(label('gemini')).toBe('gemini');
    expect(label('<img src=x onerror=alert(1)>')).toBe('img srcx onerroralert1');
    expect(label('x'.repeat(200))).toBe('x'.repeat(24));
    expect(label('\u0000\u0007')).toBe('Unknown provider');
  });
});

describe('heldBackModelNamed', () => {
  const OPUS55 = { provider: 'anthropic', model_id: 'claude-opus-5-5' };
  const SONNET55 = { provider: 'anthropic', model_id: 'claude-sonnet-5-5' };
  // The shipped list is empty; the mechanism is tested against an injected one.
  const HELD: ReadonlySet<string> = new Set(['claude-sonnet-5-5', 'claude-opus-5-5']);

  it('names a held-back model newly set as a tier slot', () => {
    expect(heldBackModelNamed({ tier_set: { deep: OPUS55 } }, {}, HELD)).toBe('claude-opus-5-5');
    expect(heldBackModelNamed({ tier_set: { balanced: SONNET55 } }, { tier_set: { balanced: { provider: 'anthropic', model_id: 'claude-sonnet-4-6' } } }, HELD)).toBe('claude-sonnet-5-5');
  });

  it('names a held-back model newly set as the background model', () => {
    expect(heldBackModelNamed({ background_model: SONNET55 }, { background_model: null }, HELD)).toBe('claude-sonnet-5-5');
  });

  it('lets a held-back model already stored in the same slot or as the background model pass', () => {
    expect(heldBackModelNamed({ tier_set: { deep: OPUS55 } }, { tier_set: { deep: OPUS55 } }, HELD)).toBeUndefined();
    expect(heldBackModelNamed({ background_model: SONNET55 }, { background_model: SONNET55 }, HELD)).toBeUndefined();
  });

  it('names a held-back model moved to another slot than the one it is stored in', () => {
    expect(heldBackModelNamed({ tier_set: { balanced: OPUS55 } }, { tier_set: { deep: OPUS55 } }, HELD)).toBe('claude-opus-5-5');
  });

  it('names a held-back model in every spelling the registry resolves to it, by the registry\'s own id', () => {
    for (const spelling of ['claude-opus-5-5[1m]', 'claude-opus-5-5@20261201', 'claude-opus-5-5-20261201']) {
      expect(heldBackModelNamed({ tier_set: { deep: { provider: 'anthropic', model_id: spelling } } }, {}, HELD), spelling).toBe('claude-opus-5-5');
    }
    expect(heldBackModelNamed({ background_model: { provider: 'anthropic', model_id: 'claude-sonnet-5-5[1m]' } }, {}, HELD)).toBe('claude-sonnet-5-5');
  });

  it('names a stored held-back model sent back on another provider or endpoint', () => {
    const proxied = { provider: 'custom', model_id: 'claude-opus-5-5', api_base_url: 'https://proxy.example/v1' };
    expect(heldBackModelNamed({ tier_set: { deep: proxied } }, { tier_set: { deep: OPUS55 } }, HELD)).toBe('claude-opus-5-5');
    expect(heldBackModelNamed({ background_model: proxied }, { background_model: OPUS55 }, HELD)).toBe('claude-opus-5-5');
  });

  it('names a stored held-back model sent back on another provider with the same endpoint', () => {
    expect(heldBackModelNamed({ tier_set: { deep: { provider: 'vertex', model_id: 'claude-opus-5-5' } } }, { tier_set: { deep: OPUS55 } }, HELD)).toBe('claude-opus-5-5');
  });

  it('names nothing for offered models, cleared slots or an update without models', () => {
    expect(heldBackModelNamed({ tier_set: { deep: { provider: 'anthropic', model_id: 'claude-opus-5' }, fast: null } }, {}, HELD)).toBeUndefined();
    expect(heldBackModelNamed({ background_model: null }, { background_model: SONNET55 }, HELD)).toBeUndefined();
    expect(heldBackModelNamed({}, { tier_set: { deep: OPUS55 } }, HELD)).toBeUndefined();
  });

  it('names nothing with the default list, which is empty: a 5.5 slot or background model passes', () => {
    expect(heldBackModelNamed({ tier_set: { deep: OPUS55 } }, {})).toBeUndefined();
    expect(heldBackModelNamed({ tier_set: { balanced: SONNET55 } }, {})).toBeUndefined();
    expect(heldBackModelNamed({ background_model: SONNET55 }, { background_model: null })).toBeUndefined();
  });
});
