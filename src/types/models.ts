import type { AnthropicBeta } from '@anthropic-ai/sdk/resources/beta/beta.js';
import type { ProviderDescriptor, ProviderKey, CacheProfile } from './provider-registry.js';

// === 4.1 Model Tiers & Providers ===

/**
 * Provider-agnostic capability tiers (`fast`/`balanced`/`deep`; renamed
 * 2026-05-29 from the legacy Anthropic-brand names). The tier vocabulary +
 * `normalizeTier` are WIRE CONTRACT — the control plane emits tier values into
 * tenant envs — so their single source of truth lives in `src/contract/vocab.ts`
 * (K-W1, PRD-CORE-PRO-CONTRACT). Re-exported here as a pure shim to
 * keep the public `@lynox-ai/core/types` surface unchanged. `ModelTierSchema`
 * in types/schemas.ts reuses `LEGACY_TIER_ALIASES`.
 */
import { LEGACY_TIER_ALIASES, normalizeTier } from '../contract/vocab.js';
import type { ModelTier, LLMProvider } from '../contract/vocab.js';
import { isModelProfile } from '../contract/shapes.js';
import type { ModelProfile } from '../contract/shapes.js';

export { LEGACY_TIER_ALIASES, normalizeTier, isModelProfile };
export type { ModelTier, LLMProvider, ModelProfile };

/**
 * Provenance of a thread's persisted `model_tier`. Records WHO chose the tier
 * so a sticky per-thread pick (D18) is distinguishable from a machine default:
 *  - `'user'`    — a deliberate pick (the composer picker was touched, or the
 *                  mid-thread re-pick endpoint ran). STICKY: resume honours it.
 *  - `'default'` — a new thread whose creator did NOT touch the picker.
 *  - `'unknown'` — origin not observed (the schema DEFAULT + the conservative
 *                  backfill value for pre-column rows).
 *
 * ADVISORY-ONLY: it is client-supplied (only the picker UI knows explicit-vs-
 * untouched), so a client CAN send `'user'` for a machine default. That is
 * harmless ONLY as long as `source` stays observational — it MUST NOT gate any
 * tier/cost/capability decision. The instant a policy keys off it, a client
 * could pin an expensive tier by lying. Kept a 3-value enum on purpose; because
 * the column is `TEXT`, a future value (e.g. `'inferred'`) is a zero-migration
 * string add, so no speculative writers are named now.
 */
export type ThreadModelSource = 'user' | 'default' | 'unknown';

/**
 * Validate a client-supplied `source` at an input boundary. Returns `undefined`
 * for anything unrecognised so callers fall back to the schema default
 * (`'unknown'`). Mirrors {@link normalizeTier}'s boundary-validation shape.
 */
export function normalizeThreadModelSource(value: unknown): ThreadModelSource | undefined {
  return value === 'user' || value === 'default' || value === 'unknown' ? value : undefined;
}

export const MODEL_MAP: Record<ModelTier, string> = {
  'deep':     'claude-opus-4-6',
  'balanced': 'claude-sonnet-4-6',
  'fast':     'claude-haiku-4-5-20251001',
};

/** Vertex AI Claude model identifiers (Google Cloud). */
export const VERTEX_MODEL_MAP: Record<ModelTier, string> = {
  'deep':     'claude-opus-4-6',
  'balanced': 'claude-sonnet-4-6',
  'fast':     'claude-haiku-4-5',
};

/**
 * Canonical Mistral base URL: the EU regional endpoint. Mistral commits to EU/EFTA inference only
 * for this host; for the global `api.mistral.ai` it commits to no location. Every Mistral preset
 * call lynox makes goes here, and a stored global URL is moved here (`toMistralEuBase`). A URL
 * typed by hand that only resembles the global one (a trailing dot on the host, another
 * `*.mistral.ai` host) is not moved: it is not the preset, and nothing calls it EU.
 */
export const MISTRAL_API_BASE = 'https://api.eu.mistral.ai/v1';

/** Mistral's global endpoint, which commits to no inference location. Kept only to recognise it. */
export const MISTRAL_GLOBAL_HOST = 'api.mistral.ai';

/** The host of `MISTRAL_API_BASE`. */
export const MISTRAL_EU_HOST = 'api.eu.mistral.ai';

/**
 * True only when `apiBaseURL`'s host is the EU regional endpoint, the one Mistral commits to
 * EU/EFTA inference for. Exact hostname, parsed: the global endpoint, another `*.mistral.ai`
 * subdomain or a spoof like `api.eu.mistral.ai.evil.com` is false. This, not `isMistralHost`,
 * decides anything that depends on where the data is processed.
 */
export function mistralCommitsEuInference(apiBaseURL: string | undefined): boolean {
  if (!apiBaseURL) return false;
  try {
    return new URL(apiBaseURL).hostname.toLowerCase() === MISTRAL_EU_HOST;
  } catch {
    return false;
  }
}

/**
 * Moves a URL on Mistral's global endpoint to the EU regional one, keeping scheme-less parts
 * (path, query) as they were. Any other URL, including other `*.mistral.ai` hosts and spoofs,
 * comes back unchanged.
 */
export function toMistralEuBase(url: string): string;
export function toMistralEuBase(url: string | undefined): string | undefined;
export function toMistralEuBase(url: string | undefined): string | undefined {
  if (!url) return url;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return url; }
  if (parsed.hostname.toLowerCase() !== MISTRAL_GLOBAL_HOST) return url;
  parsed.hostname = MISTRAL_EU_HOST;
  const moved = parsed.toString();
  // `URL` adds a trailing slash to a bare origin; keep the caller's form.
  return !url.endsWith('/') && moved.endsWith('/') && parsed.pathname === '/' ? moved.slice(0, -1) : moved;
}

/**
 * Mistral tier-set for openai-provider mode.
 * Pinned to specific snapshots so behaviour stays reproducible across model
 * refreshes. `mistral-large-latest` would auto-roll silently — bad for cost
 * and behaviour-drift in managed-EU tenants.
 *   fast     → ministral-8b-2512      (gen 3 edge model; took the fast slot from mistral-small-2603)
 *   balanced → mistral-medium-2604    (WS2: the 14B main fell below the R1/R3 floor)
 *   deep     → mistral-medium-2604    (Medium 3.5 — the stronger Mistral deep; both retire 2027-04-30)
 * (Keep this block in sync with MISTRAL_MODEL_MAP below — the values are
 *  pinned by tests/doc-drift.test.ts.)
 *
 * Updated 2026-05-24: ministral-3b/8b-2410 retired 2025-12-31, mistral-small-2603 deprecated.
 * (2026-10-13: mistral-small-2603 still answers under its own id and is Small 4 — not
 *  retired; see the SERVED-AS note at the legacy roster below.)
 * fast-tier moves to ministral-8b-2512 (gen 3 edge, ~$0.15/M, multimodal, 256k ctx).
 */
// Refreshed 2026-07-21: `deep` moves to mistral-medium-2604 (Mistral Medium
// 3.5). Mistral Large 3 (2512) is the weaker deep; Medium 3.5 is a newer,
// stronger generation for deep reasoning — pricier ($1.50/$7.50 vs Large's
// $0.50/$1.50), the quality tradeoff. Mistral deprecated both on 2026-10-31 and
// retires both on 2027-04-30 (deprecation table, read 2026-11-03). Mistral's
// only 1M-context model, Large 4, is in public preview (changelog, 2026-10-06) and
// not registered.
export const MISTRAL_MODEL_MAP: Record<ModelTier, string> = {
  // deep → mistral-medium-2604 (Mistral Medium 3.5): the stronger Mistral for
  // deep reasoning. Mistral Large 3 (2512) is the weaker deep; Medium 3.5 is a
  // newer generation that beats it on analysis (pricier at $1.50/$7.50 vs Large's
  // $0.50/$1.50 — the quality tradeoff). Both retire on 2027-04-30. 262k is the
  // ceiling among the registered Mistral models.
  'deep':     'mistral-medium-2604',
  // balanced → mistral-medium-2604 too: the WS2 wire-replay measured Ministral
  // 14B BELOW the R1/R3 orchestration floor (answers deep-worthy tasks inline,
  // 2/22 escalate over 3 tasks) — the same finding that moved the managed
  // presets (#1045). Mistral has nothing between 14B and Medium 3.5 (Large 3 is
  // the WEAKER deep), so balanced==deep here — honest for a
  // provider whose best model is the ladder's ceiling; deep escalation on
  // BYOK-Mistral changes budget/framing, not the model.
  'balanced': 'mistral-medium-2604',
  'fast':     'ministral-8b-2512',
};

/**
 * Models MEASURED to be weak at durable-knowledge capture — they rarely invoke
 * the `remember` tool, so on a DK-on tenant the durable tier stays effectively
 * inert while the store still advertises itself (the silent under-capture).
 * Measured by the capture-fitness benchmark (core#1130, 2026-08-06, live engine):
 * `mistral-medium-2604` scored 2/12 against Sonnet's 12/12 and Haiku's 10/12.
 *
 * A POSITIVE, evidence-anchored set — NOT an inferred one: only a model with a
 * MEASURED weak score belongs here, so a new or untested model never trips a
 * false degradation warning (the fail-open direction here is "no warning", the
 * safe one for a false positive). Add an entry ONLY from a measured benchmark run.
 */
export const CAPTURE_WEAK_MODEL_IDS: ReadonlySet<string> = new Set([
  'mistral-medium-2604',
]);

/** True when `modelId` is a measured-weak durable-knowledge capture caller
 *  (see {@link CAPTURE_WEAK_MODEL_IDS}). */
export function isCaptureWeakModel(modelId: string): boolean {
  return CAPTURE_WEAK_MODEL_IDS.has(modelId);
}

/**
 * Whether a tenant's active setup leaves durable-knowledge capture silently
 * degraded: DK is ON but the active `balanced` model is a measured-weak capture
 * caller, so `remember` rarely fires and the knowledge store never grows while
 * the UI advertises it. The couple is the whole point — DK OFF means capture is
 * already inert (no warning owed), and a strong `balanced` model captures fine.
 * Pure so the /api/config handler that surfaces the flag is unit-testable and
 * both directions (DK-off, strong-model) can be pinned.
 */
export function isDurableCaptureDegraded(opts: {
  hasDurableMemory: boolean;
  activeBalancedModelId: string;
}): boolean {
  return opts.hasDurableMemory && isCaptureWeakModel(opts.activeBalancedModelId);
}

/**
 * True when `apiBaseURL`'s host is the Mistral API — `api.mistral.ai` or any
 * `*.mistral.ai` subdomain. Hostname-strict (parses the URL) so a crafted base
 * URL like `https://api.mistral.ai.evil.com` or `https://x/?proxy=mistral.ai`
 * cannot spoof Mistral identity; invalid or empty URLs return `false`. Single
 * source of truth for "is this the Mistral endpoint" — consumed by the openai
 * tier→model map below and by the managed key-promotion in `config.ts`.
 */
export function isMistralHost(apiBaseURL: string | undefined): boolean {
  if (!apiBaseURL) return false;
  try {
    const host = new URL(apiBaseURL).hostname.toLowerCase();
    return host === 'api.mistral.ai' || host.endsWith('.mistral.ai');
  } catch {
    return false;
  }
}

/**
 * Derive a tier→model map for the openai-compat provider, based on the
 * configured `api_base_url`. Returns `null` for non-Mistral / unknown / invalid
 * base URLs so callers can fall back to the single configured `openai_model_id`.
 *
 * Pure function — no side effects. Engine init wires the result via
 * `setOpenAIModelResolver()`.
 */
export function getOpenAIModelMap(apiBaseURL: string | undefined): Record<ModelTier, string> | null {
  return isMistralHost(apiBaseURL) ? MISTRAL_MODEL_MAP : null;
}

/**
 * Process-global tier→model resolver for openai-compat providers. Set once
 * at engine bootstrap by `setOpenAIModelResolver()` based on the active
 * config. Without this, `getModelId(tier, 'openai')` would return Anthropic
 * IDs which downstream Mistral/OpenAI endpoints reject.
 */
let _openaiModelMap: Record<ModelTier, string> | null = null;
let _openaiFallbackModelId: string | null = null;

/**
 * Configure the active openai-compat tier→model resolver. Called by engine
 * bootstrap once `userConfig` is loaded. Pass `null` (or omit fields) to
 * reset to legacy behaviour (returns Anthropic IDs — fine for tests).
 */
export function setOpenAIModelResolver(opts: {
  map?: Record<ModelTier, string> | null | undefined;
  fallbackModelId?: string | null | undefined;
}): void {
  if (opts.map !== undefined) _openaiModelMap = opts.map;
  if (opts.fallbackModelId !== undefined) _openaiFallbackModelId = opts.fallbackModelId;
}

/** Inspect the currently-registered openai tier map (mostly for tests + debug). */
export function getActiveOpenAIModelMap(): Record<ModelTier, string> | null {
  return _openaiModelMap;
}

// === Config-aware balanced-model resolver (Sonnet variant selection) ===
// The `balanced` tier resolves to `claude-sonnet-4-6` by default (MODEL_MAP),
// but a per-instance config field (`balanced_model`) can opt-in to a different
// served Sonnet — currently `claude-sonnet-5`. This mirrors the openai resolver
// pattern above: a pure `resolveBalancedModel(config)` computes the value, the
// engine pushes it to the process-global at bootstrap + reload, and the
// Anthropic/custom descriptors consult the global at CALL time. The raw
// MODEL_MAP stays the ultimate fallback, so an absent/invalid selection is a
// zero-behaviour no-op (default = Sonnet 4.6).

/** The only Sonnet ids `balanced_model` may select. Anything else falls back
 *  to `MODEL_MAP.balanced` — an invalid value can never route balanced to a
 *  non-Sonnet (or unknown) model. */
export const SERVED_BALANCED_SONNET_IDS: ReadonlySet<string> = new Set([
  'claude-sonnet-4-6',
  'claude-sonnet-5',
  // `claude-sonnet-5-5` is held back (catalog HELD_BACK_ANTHROPIC_MODELS): a stored value
  // resolves to Sonnet 4.6 until it is offered again.
]);

/**
 * Resolve which concrete Sonnet the `balanced` tier should use for this
 * instance. Returns the configured `balanced_model` iff it is a served Sonnet
 * id; otherwise the raw `MODEL_MAP.balanced` default (Sonnet 4.6). Pure — the
 * default (4.6) is the fallback, so nothing changes unless a valid override is
 * set. Accepts a minimal config shape to avoid a types↔config import cycle.
 */
export function resolveBalancedModel(config: { balanced_model?: string | undefined }): string {
  const requested = config.balanced_model;
  if (requested !== undefined && SERVED_BALANCED_SONNET_IDS.has(requested)) return requested;
  return MODEL_MAP.balanced;
}

/**
 * Process-global override for the `balanced` tier on the Claude-wire providers
 * (anthropic + custom). `null` = no override (use MODEL_MAP.balanced). Set at
 * engine bootstrap + reload via {@link setBalancedModelResolver}. Read at call
 * time by {@link anthropicTierModel} so a config reload takes effect without a
 * restart — same lifecycle seam as `_openaiModelMap`.
 */
let _balancedModelOverride: string | null = null;

/**
 * Configure the active `balanced`-tier Sonnet override. Defensively refuses any
 * id that is not a served Sonnet (falls back to no-override) so a malformed
 * value can never leak onto the wire. Pass `null` to reset (tests / defaults).
 */
export function setBalancedModelResolver(modelId: string | null): void {
  if (modelId === null) {
    _balancedModelOverride = null;
    return;
  }
  _balancedModelOverride = SERVED_BALANCED_SONNET_IDS.has(modelId) ? modelId : null;
}

/** The `balanced` model the Claude-wire providers currently resolve to
 *  (override if set + valid, else MODEL_MAP.balanced). Tests + debug. */
export function getActiveBalancedModel(): string {
  return _balancedModelOverride ?? MODEL_MAP.balanced;
}

/**
 * Tier→model resolution for the Claude-wire providers (anthropic + custom).
 * Identical to `MODEL_MAP[tier]` EXCEPT `balanced`, which honours the active
 * per-instance Sonnet override. `deep`/`fast` are untouched. Read at call time.
 */
function anthropicTierModel(tier: ModelTier): string {
  if (tier === 'balanced' && _balancedModelOverride !== null) return _balancedModelOverride;
  return MODEL_MAP[tier];
}

// === Provider Registry (resolution) ===
// PR-1a: route tier→model resolution through a per-provider descriptor registry
// instead of the hardcoded `if (provider === …)` branches. Byte-parity — each
// descriptor's `resolveModelId` reproduces the exact pre-registry branch. Keyed
// by an OPEN `ProviderKey` so a new provider (incl. the now first-class
// `'mistral'` identity) registers without editing `LLMProvider` or the resolver.
// Co-located here because the openai descriptor reads the module-private resolver
// state (`_openaiModelMap`/`_openaiFallbackModelId`) at call time. The wire-client
// dispatch (createLLMClient) + Capability/CacheProfile re-projection follow in PR-1b.
const PROVIDER_REGISTRY = new Map<ProviderKey, ProviderDescriptor>();

/** Register (or replace) a provider descriptor. */
export function registerProvider(descriptor: ProviderDescriptor): void {
  PROVIDER_REGISTRY.set(descriptor.id, descriptor);
}

/** Inspect a registered descriptor (identity + metadata), or `undefined`. */
export function getProviderDescriptor(key: ProviderKey): ProviderDescriptor | undefined {
  return PROVIDER_REGISTRY.get(key);
}

/**
 * The cache mechanism for a provider — used by the cache wiring to choose
 * `cache_control` breakpoints (Anthropic) vs `prompt_cache_key` (OpenAI-compat).
 * Defaults to `'none'` for an unregistered key (make no caching assumption).
 */
export function getCacheProfile(provider: ProviderKey): CacheProfile {
  return PROVIDER_REGISTRY.get(provider)?.cache ?? { mechanism: 'none' };
}

/**
 * Resolve a tier to a model ID via the provider registry — the single
 * resolution path, no `if (provider === …)` branching. An unregistered key
 * degrades to the Anthropic map: no real caller passes an unknown key (the
 * typed {@link getModelId} only admits `LLMProvider`, all registered), so this
 * only guards a future/stub key gracefully instead of throwing.
 */
export function resolveModelIdViaRegistry(tier: ModelTier, provider: ProviderKey): string {
  return PROVIDER_REGISTRY.get(provider)?.resolveModelId(tier) ?? MODEL_MAP[tier];
}

// Built-in descriptors — each `resolveModelId` is the verbatim pre-registry branch.
// Cache mechanism — mirrors the runtime `isCustomProxy` split (agent.ts:352,
// 1128-1140): only Anthropic + Vertex honour block-level `cache_control`
// breakpoints (explicit-breakpoint). custom AND openai-compat proxies (incl.
// Mistral) STRIP cache_control and rely on the provider's own automatic prefix
// caching (automatic-prefix → a `prompt_cache_key`, PR-3 wiring). Note this is a
// distinct axis from `wireClient`: custom uses the Anthropic SDK client yet
// caches automatic-prefix.
registerProvider({
  id: 'anthropic', wireClient: 'anthropic', defaultTierModels: MODEL_MAP,
  // `balanced` honours the per-instance Sonnet override (anthropicTierModel);
  // deep/fast are the raw MODEL_MAP. Default (no override) = byte-identical.
  resolveModelId: (tier) => anthropicTierModel(tier),
  cache: { mechanism: 'explicit-breakpoint' },
});
registerProvider({
  id: 'vertex', wireClient: 'vertex', defaultTierModels: VERTEX_MODEL_MAP,
  resolveModelId: (tier) => VERTEX_MODEL_MAP[tier],
  cache: { mechanism: 'explicit-breakpoint' },
});
registerProvider({
  // 'custom' (LiteLLM etc.) uses the Anthropic SDK client + model IDs (the proxy
  // maps them) — hence wireClient:'anthropic'. But the engine treats it as a
  // custom proxy and STRIPS cache_control (agent.ts:1140), so cache-wise it is
  // automatic-prefix like openai, NOT explicit-breakpoint.
  // A custom (Anthropic-compatible) proxy resolves `balanced` through the same
  // per-instance Sonnet override — the proxy maps whichever Claude id it gets.
  id: 'custom', wireClient: 'anthropic', defaultTierModels: MODEL_MAP,
  resolveModelId: (tier) => anthropicTierModel(tier),
  cache: { mechanism: 'automatic-prefix' },
});
registerProvider({
  // OpenAI-compatible providers: prefer the active openai tier→map (bootstrapped
  // per config — e.g. MISTRAL_MODEL_MAP for managed), then the single configured
  // `openai_model_id` fallback, then Anthropic IDs (legacy/unbootstrapped). The
  // closure reads the resolver state at CALL time, so config bootstrap/reload
  // still applies. Verbatim 3-stage fallback.
  id: 'openai', wireClient: 'openai', defaultTierModels: MODEL_MAP,
  resolveModelId: (tier) => _openaiModelMap?.[tier] ?? _openaiFallbackModelId ?? MODEL_MAP[tier],
  cache: { mechanism: 'automatic-prefix' },
});
registerProvider({
  // Mistral as a FIRST-CLASS identity (`id:'mistral'`), wire path = openai.
  // Additive: no current caller resolves by the `'mistral'` key — Mistral flows
  // through the `'openai'` provider + the dynamic map — so this changes no
  // existing resolution. It gives Mistral a real registry identity for later PRs.
  id: 'mistral', wireClient: 'openai', defaultTierModels: MISTRAL_MODEL_MAP,
  resolveModelId: (tier) => MISTRAL_MODEL_MAP[tier],
  cache: { mechanism: 'automatic-prefix' },
});

/**
 * Resolve a tier name to a provider-specific model ID — dispatched through the
 * provider registry (descriptors above). Behaviour is byte-identical to the
 * pre-registry per-provider branches.
 */
export function getModelId(tier: ModelTier, provider: LLMProvider = 'anthropic'): string {
  return resolveModelIdViaRegistry(tier, provider);
}

/**
 * Normalize a provider-specific model ID to its base Anthropic model ID.
 * E.g. 'claude-sonnet-4-6@20260101' → 'claude-sonnet-4-6'
 * Returns the input unchanged if already a base model ID or tier alias.
 */
export function normalizeModelId(model: string): string {
  // Defense-in-depth: capability lookups route through here and are
  // contractually "safe on unknown ids" (modelCapabilityOrFallback returns a
  // fallback rather than throwing). A missed tier-normalization boundary can
  // hand us undefined (e.g. MODEL_MAP[<legacy-tier>] → undefined); guard so it
  // degrades to the fallback capability instead of a `.replace of undefined`
  // TypeError → 500.
  if (typeof model !== 'string') return '';
  // Strip Vertex AI version suffix: '@YYYYMMDD', and the `[1m]` spelling of a variant.
  return (oneMVariantBase(model) ?? model).replace(/@\d{8}$/, '');
}

/**
 * The base id of a model written with a `[1m]` suffix (`claude-sonnet-4-6[1m]`), or undefined.
 *
 * The suffix is a client-side spelling for a 1M-context variant. A configured `[1m]` id is
 * looked up as its base (context window, price, request rules) and sent as its base
 * (`shapeRequestForModel`). The context window is the base model's: 1M where the base has it,
 * otherwise the base's own, and the first request says so once (`noteOneMVariant`).
 */
export function oneMVariantBase(model: string): string | undefined {
  return model.endsWith('[1m]') ? model.slice(0, -'[1m]'.length) : undefined;
}

/** Approximate characters per token for context estimation. */
export const CHARS_PER_TOKEN = 3.5;

// === 4.2 Model Capability Registry ===

/** Pricing per million tokens. cacheWrite/cacheRead default to input rate
 *  for providers without separate cache tiers (e.g. Mistral). */
export interface ModelPricing {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

/** Capability flags surfaced to UI + agent (e.g. show-all-grayed pattern). */
export interface ModelFeatures {
  vision: boolean;
  extendedThinking: boolean;
  toolUse: boolean;
  promptCaching: boolean;
  pdfInput: boolean;
  /**
   * The openai wire accepts `reasoning_effort` (low|medium|high) for this model
   * (Fireworks hybrid-reasoning convention). OPT-IN per model and deliberately
   * absent everywhere until a replay measurement justifies the flip: the Agent
   * sends `output_config.effort` (default 'high') on every request, and the
   * adapter forwarding that blindly would pin every hybrid-reasoning model to
   * maximum thinking — the opposite of the model-adaptive default this flag
   * exists to preserve. Absent/false → the adapter drops effort, the model
   * decides its own thinking depth per request (today's behaviour).
   */
  reasoningEffort?: boolean;
}

/** Where a model's WEIGHTS originate (supply-chain provenance) — axis (c) of the
 *  model-presets three-axis disclosure. Distinct from where the DATA is processed
 *  (the HOST — see `host-disclosure.ts`): a CN-weights model served from a Western
 *  host (e.g. GLM via Fireworks/US) is still CN by weights. `US`/`EU`/`CN` cover
 *  the current roster; extend as the fleet grows. */
export type WeightsOrigin = 'US' | 'EU' | 'CN';

/**
 * Single source of truth for per-model facts. Keyed by canonical provider
 * model id (no tier aliases). Replaces the pre-2026-05-18 scattered
 * _CONTEXT_WINDOW / _DEFAULT_MAX_TOKENS / _MAX_CONTINUATIONS / pricing maps
 * that drifted (staging "Kontext: 423%" bug came from three sites with the
 * same formula and two stale copies — see commit ed428cc8 follow-up).
 */
export interface ModelCapability {
  /** Provider's canonical id (e.g. 'claude-sonnet-4-6', 'mistral-large-2512'). */
  id: string;
  /** Provider this model belongs to. */
  provider: LLMProvider;
  /** Tier classification. `null` for utility / bench-only models without tier routing. */
  tier: ModelTier | null;
  /** Native context window in tokens. */
  contextWindow: number;
  /** Default max output tokens when caller doesn't specify. */
  defaultMaxOutput: number;
  /** Max continuation attempts the Agent will run for this model. */
  maxContinuations: number;
  /** Beta headers required to unlock this variant (e.g. ['context-1m-2025-08-07']). */
  betaHeaders: AnthropicBeta[];
  /** Capability flags. */
  features: ModelFeatures;
  /** Pricing per million tokens. */
  pricing: ModelPricing;
  /** Human-readable label for UI dropdowns / pills. */
  uiLabel: string;
  /**
   * Per-model chars-per-token override for context estimation. When absent,
   * consumers fall back to the global {@link CHARS_PER_TOKEN} (3.5). Set only
   * for models whose tokenizer diverges materially from the 3.5 baseline —
   * e.g. Sonnet 5's new tokenizer emits ~30% more tokens for the same text, so
   * a LOWER chars-per-token (more tokens per char) keeps the occupancy meter +
   * truncation math conservative. Leaving existing Claude 4.6 entries unset
   * preserves byte-identical estimation for today's default fleet.
   */
  charsPerToken?: number | undefined;
  /** Model weights-origin for the presets supply-chain disclosure (axis c).
   *  Set on the models a preset SURFACES, so the disclosure carries a per-model
   *  weights-origin for each (incl. US/EU, not only CN — the picker renders all
   *  three axes per model). Absent on models the presets don't surface, where the
   *  host implies it. */
  provenance?: WeightsOrigin | undefined;
  /**
   * The `reasoning_effort` this model gets on the openai wire for calls whose
   * `max_tokens` is at or below `REASONING_SUPPRESSION_MAX_TOKENS`. It WINS over
   * `features.reasoningEffort`, and it does not care what the caller asked for —
   * see the adapter for why both are deliberate. Only `'none'` is expressible
   * here, and it exists for one measured failure mode: a hybrid-reasoning model whose thinking floor is
   * larger than the output budget its callers give it returns `finish_reason:
   * 'length'` with an EMPTY string and HTTP 200 — no error anywhere.
   *
   * Measured on `deepseek-v4-flash-0731` against the live Fireworks API,
   * 2026-08-18, at each fast-tier caller's real `max_tokens`: 4 of 6 came back
   * empty (title/64, retrieval-HyDE/256, entity-extraction/512, search-rerank/
   * 512), each having spent 100% of its budget on reasoning tokens. With
   * `'none'` all six answer, in roughly half the tokens and half the latency.
   *
   * `'low'` is NOT a substitute — measured, it still spent the full 512 and
   * still returned empty, which is why this field takes the wire's `'none'`
   * rather than reusing the low/medium/high ladder in `features.reasoningEffort`.
   *
   * Precedence: this field wins where a model sets BOTH — `features` is a shared
   * object across six Fireworks entries, so flagging any one of them for the
   * ladder would otherwise silently un-suppress this one, and `'low'` (the
   * ladder's floor) was measured not to suppress the thinking floor at all.
   */
  defaultReasoningEffort?: 'none' | undefined;

  /**
   * The provider REFUSES to let thinking be disabled on this model, so there is no
   * `defaultReasoningEffort` escape hatch — and below `emptyAtOrBelow` output tokens it
   * answers HTTP 200 with no content at all, the whole budget spent thinking.
   *
   * The bound is PER MODEL because one number does not fit the class. Measured
   * 2026-09-30, three runs per budget on a hard extraction prompt:
   *   glm-5p3        empty at 64 · 256 · 512, and 2 of 3 at 1024   → 1024
   *   gpt-oss-120b   empty 3/3 at 64, 2/3 at 256, none at 512+     →  256
   * A shared bound would either refuse gpt-oss calls that work (512, 1024) or leave
   * glm-5p3 unprotected where it is silent. The first draft of this field WAS a shared
   * bound, and the number that made it look fine — "gpt-oss answers from 256 up" — did
   * not survive its own re-measurement: empty in 5 of 6 runs at 64 and 256.
   *
   * Declaring it makes the adapter REFUSE such a call instead of returning the silence.
   * That direction is the point: an empty success is indistinguishable from a success, so
   * a caller that lands here gets nothing and reports nothing — and four of the six
   * callers below the bound swallow errors in a bare `catch`, so the throw changes the
   * failure MODE at the wire rather than making it visible downstream.
   *
   * Deliberately not a budget bump and not a tier fallback: either would serve the call
   * at a size or on a model nobody chose, which is how a cost or a quality change arrives
   * without a decision.
   *
   * ⚠ The emptiness tracks prompt DIFFICULTY, not a token count. A trivial prompt answers
   * far below these bounds. The numbers are therefore the largest budget at which a HARD
   * prompt was still silent, i.e. deliberately pessimistic — they refuse some calls that
   * an easy prompt would have survived, which is the safe direction for a path whose
   * failure mode is silence.
   */
  thinkingOnly?: { readonly emptyAtOrBelow: number } | undefined;

  /**
   * Cache-READ price as a multiple of `pricing.input`, where the provider departs from
   * the TTL-independent {@link CACHE_READ_MULTIPLIER}. Absent = that default. It exists
   * so the pricing-vs-TTL contract can hold a model to ITS read rate instead of either
   * failing on a correct price or forcing a wrong one: Opus 5.5 and Sonnet 5.5 read at 0.05×
   * (Anthropic pricing page, footnote 2: "Cache hits and refreshes on Claude Opus 5.5 and
   * Claude Sonnet 5.5 are priced at 0.05x the base input price").
   */
  cacheReadMultiplier?: number | undefined;

  /**
   * Request fields this model REJECTS with a 400, which `shapeRequestForModel`
   * (core/llm-wire-rules.ts) rewrites at the client boundary so no caller has to know.
   * Set a rule only where the provider documents the rejection; each entry cites it.
   */
  wireRules?: ModelWireRules | undefined;

}

/**
 * What a model refuses on the wire, and what the client boundary sends instead.
 * Every field is a documented 400, not a preference.
 */
export interface ModelWireRules {
  /** `tool_choice` of type `tool` or `any` is a 400; the boundary sends `auto` and
   *  checks the reply for the call. */
  readonly forcedToolChoice?: 'rejected' | undefined;
  /** `thinking: {type: 'disabled'}` is a 400. `'omit'` drops the field (the model then
   *  runs its default adaptive thinking); `'between_tools'` sends the model's documented
   *  lowest setting instead. */
  readonly thinkingDisabled?: 'omit' | 'between_tools' | undefined;
  /** Non-default `temperature` / `top_p` / `top_k` is a 400; the boundary drops them. */
  readonly samplingParams?: 'rejected' | undefined;
}

const CLAUDE_FEATURES: ModelFeatures = {
  vision: true,
  extendedThinking: true,
  toolUse: true,
  promptCaching: true,
  pdfInput: true,
};

const MISTRAL_FEATURES_LARGE: ModelFeatures = {
  vision: false,
  extendedThinking: false,
  toolUse: true,
  promptCaching: true,
  pdfInput: false,
};

const MISTRAL_FEATURES_SMALL: ModelFeatures = {
  vision: false,
  extendedThinking: false,
  toolUse: true,
  promptCaching: true,
  pdfInput: false,
};

// Gen-3 Mistral (ministral-{3,8,14}b-2512, mistral-large-2512) are multimodal:
// they accept an OpenAI `image_url` part and describe it. VERIFIED against the
// live Mistral API 2026-07-18 (red/blue split PNG → correctly named both halves
// on all four). This is the ONLY axis that separates them from MISTRAL_FEATURES_*
// today, so it earns its own object rather than flipping the shared ones — the
// legacy/opt-in roster (codestral, magistral, nemo, *-2410/2508/2603) stays
// vision:false: codestral + nemo genuinely reject images ("Image input is not
// enabled for this model"), and the reasoning/deprecated ids the product doesn't
// tier-route are left unsupported by decision (2026-07-18) — a false-NO
// only yields the clear pre-flight throw, never a silent answer to an unseen image.
const MISTRAL_FEATURES_GEN3: ModelFeatures = {
  vision: true,
  extendedThinking: false,
  toolUse: true,
  promptCaching: true,
  pdfInput: false,
};

// Fireworks-hosted openai-compat text models. Text + tool-use + prompt-cache;
// vision:false for the models that genuinely have none: GLM 5.2, DeepSeek
// v4 Pro/Flash and gpt-oss-120b (their Fireworks pages state "image input:
// not supported"). vision:false yields a clean pre-flight throw on an
// image-attach, never a silent drop. extendedThinking is the
// Anthropic-specific mechanism → false on the openai wire.
const FIREWORKS_TEXT_FEATURES: ModelFeatures = {
  vision: false,
  extendedThinking: false,
  toolUse: true,
  promptCaching: true,
  pdfInput: false,
};

// Fireworks candidates whose pages list image input — validated live
// 2026-08-14 via tests/online/fireworks-vision.test.ts (red/blue split PNG →
// the model names both halves through the real adapter + Fireworks endpoint).
// Same shape as FIREWORKS_TEXT_FEATURES except vision:true. A model that
// later proves non-multimodal on the wire rolls back to the text object —
// the online test is the tripwire.
const FIREWORKS_VISION_FEATURES: ModelFeatures = {
  vision: true,
  extendedThinking: false,
  toolUse: true,
  promptCaching: true,
  pdfInput: false,
};


/**
 * The cache TTL the agent attaches to every Anthropic/Vertex cache breakpoint
 * (see `Agent._buildSystemPrompt` / `_applyOutboundCaching`, which send
 * `cache_control: { type: 'ephemeral', ttl: AGENT_CACHE_TTL }`). Anthropic bills
 * cache WRITES by TTL — 5-minute = 1.25× input, 1-hour = 2× input — while cache
 * READS are 0.1× input regardless of TTL. The `cacheWrite` prices in
 * MODEL_CAPABILITIES MUST equal `input × CACHE_TTL_WRITE_MULTIPLIER[AGENT_CACHE_TTL]`
 * or managed billing silently drifts from what Anthropic charges. It DID drift:
 * cacheWrite was priced at the 5m rate (1.25×) while the agent sent 1h (2×), so
 * every cached prefix write under-billed. The pricing-vs-TTL contract test in
 * models.test.ts pins this invariant. Custom/OpenAI proxies (Mistral) get no
 * `cache_control` (`isCustomProxy`), so their `cacheWrite` is not governed here.
 */
export const AGENT_CACHE_TTL = '1h' as const;

/** Anthropic cache-WRITE price as a multiple of base input price, keyed by TTL. */
export const CACHE_TTL_WRITE_MULTIPLIER: Record<string, number> = { '5m': 1.25, '1h': 2 };

/** Anthropic cache-READ price as a multiple of base input price (TTL-independent). */
export const CACHE_READ_MULTIPLIER = 0.1;

/**
 * Legacy Mistral ids the API answers with ANOTHER model, mapped to the registry entry of
 * the model that answers (measured 2026-10-13; on the EU endpoint 2026-11-03 a call with each
 * dated legacy id answered under an alias of the mapped entry in `GET /v1/models`, and the
 * `-latest` ids are aliases of it in that listing). The legacy entry carries that model's pricing and
 * context window, so the cost cap counts what Mistral bills.
 */
export const MISTRAL_SERVED_AS: Readonly<Record<string, string>> = Object.freeze({
  'mistral-medium-2508': 'mistral-medium-2604',
  'mistral-medium-latest': 'mistral-medium-2604',
  'ministral-8b-2410': 'ministral-8b-2512',
  'open-mistral-nemo': 'ministral-8b-2512',
  'ministral-3b-2410': 'ministral-3b-2512',
  'magistral-small-latest': 'mistral-small-2603',
});

/**
 * Mistral bills its regional endpoints at list price plus 10 % on every token rate (pricing page,
 * docs.mistral.ai/inference/pricing: "REGIONAL INFERENCE (+10%)", read 2026-09-22), and every
 * Mistral call lynox makes goes to the EU one (`MISTRAL_API_BASE`). The Mistral entries below keep
 * the list price as the model cards publish it; {@link mistralEuPricing} puts the factor on top, so
 * the cost cap counts what the EU endpoint bills.
 */
export const MISTRAL_EU_PRICE_FACTOR = 1.1;

/** A Mistral list price as the EU endpoint bills it: every rate × {@link MISTRAL_EU_PRICE_FACTOR}. */
export function mistralEuPricing(list: ModelPricing): ModelPricing {
  // Rounded to a millionth of a dollar per million tokens, so 0.10 × 1.1 is 0.11, not 0.11000000000000001.
  const eu = (rate: number): number => Math.round(rate * MISTRAL_EU_PRICE_FACTOR * 1e6) / 1e6;
  return { input: eu(list.input), output: eu(list.output), cacheWrite: eu(list.cacheWrite), cacheRead: eu(list.cacheRead) };
}

export const MODEL_CAPABILITIES: Record<string, ModelCapability> = {
  // Claude Opus 5.5 — known and priced, but held back from the catalog
  // (HELD_BACK_ANTHROPIC_MODELS); no preset or MODEL_MAP tier points here.
  // Anthropic pricing page (read 2026-10-10): $4 input, $8 1h cache write,
  // "$0.20 / MTok" cache hits at "0.05x the base input price", $20 output — hence
  // cacheWrite = 4×2 = 8 under the 1h TTL and the 0.05 read multiplier.
  // Same tokenizer as Opus 5 (no charsPerToken override, as there).
  'claude-opus-5-5': {
    id: 'claude-opus-5-5',
    provider: 'anthropic',
    tier: 'deep',
    contextWindow: 1_000_000,
    defaultMaxOutput: 32_000,
    maxContinuations: 20,
    betaHeaders: [],
    features: CLAUDE_FEATURES,
    pricing: { input: 4, output: 20, cacheWrite: 8, cacheRead: 0.20 },
    uiLabel: 'Claude Opus 5.5',
    provenance: 'US',
    cacheReadMultiplier: 0.05,
    // Migration guide, Opus 5.5 — "thinking is always on: `{\"type\": \"disabled\"}` …
    // return[s] a 400"; "`tool_choice: {\"type\": \"any\"}` and `{\"type\": \"tool\", …}`
    // return a 400 `invalid_request_error`"; sampling params carry over from Opus 5
    // ("Everything else in the Claude Opus 5 request surface carries over").
    wireRules: { forcedToolChoice: 'rejected', thinkingDisabled: 'omit', samplingParams: 'rejected' },
  },
  // === Anthropic Claude (direct + custom proxy) ===
  // Claude Opus 5 — the new flagship deep model (GA 2026-07; Opus 4.8 is now
  // Legacy). Additive OPT-IN only: MODEL_MAP.deep stays opus-4-6, and the
  // max-quality deep preset is opus-5 since 2026-08-10 (fable stays catalog-selectable) — re-pointing either is a deliberate
  // behavior change gated on a bench/canary pass, NOT this catalog wave. Pricing
  // $5/$25 (= Opus 4.8), 1M native ctx, vision (CLAUDE_FEATURES). TTL contract:
  // cacheWrite=input×2=10, cacheRead=input×0.1=0.50 (models.test.ts pins it).
  // Thinking is adaptive DEFAULT-ON on Opus 5 (4.8: default-off). Opus 5 adds a
  // new per-request 400 for `thinking:disabled` + effort xhigh/max — unreachable
  // here: when thinking is disabled the agent OMITS the field entirely rather
  // than sending `{type:'disabled'}` (agent.ts `thinkingEnabled` gate, ~1349/1573),
  // so a disabled deep turn just runs adaptive-ON, valid with any effort. No
  // charsPerToken override until a live count_tokens baseline (measure-first);
  // the tokenizer is assumed 4.7-family but not yet measured. Blocked for trials
  // automatically via the `claude-opus-` prefix in LYNOX_BLOCKED_MODEL_IDS.
  'claude-opus-5': {
    id: 'claude-opus-5',
    provider: 'anthropic',
    tier: 'deep',
    contextWindow: 1_000_000,
    defaultMaxOutput: 32_000,
    maxContinuations: 20,
    betaHeaders: [],
    features: CLAUDE_FEATURES,
    pricing: { input: 5, output: 25, cacheWrite: 10, cacheRead: 0.50 },
    uiLabel: 'Claude Opus 5',
    provenance: 'US',
    // Sampling params are still rejected on Opus 5 (migration guide, Opus 5: "sampling
    // parameters (`temperature`, `top_p`, `top_k`) are still rejected"). `disabled`
    // thinking stays legal here at effort high or below, so no thinking rule.
    wireRules: { samplingParams: 'rejected' },
  },
  // Claude Opus 4.8 — the max-quality preset's deep model (model-presets P1).
  // Additive: MODEL_MAP.deep stays opus-4-6 (re-pointing it is a deliberate
  // behavior change, not this wave). Pricing verified against Anthropic's catalog
  // (2026-06-24): $5/$25, 1M native ctx, vision. Shares the 4.7 tokenizer (no
  // charsPerToken override). TTL contract: cacheWrite=input×2, cacheRead=input×0.1.
  'claude-opus-4-8': {
    id: 'claude-opus-4-8',
    provider: 'anthropic',
    tier: 'deep',
    contextWindow: 1_000_000,
    defaultMaxOutput: 32_000,
    maxContinuations: 20,
    betaHeaders: [],
    features: CLAUDE_FEATURES,
    pricing: { input: 5, output: 25, cacheWrite: 10, cacheRead: 0.50 },
    uiLabel: 'Claude Opus 4.8',
    provenance: 'US',
    // Non-default temperature/top_p/top_k is a 400 (Anthropic migration guide, Opus 4.7:
    // "The `temperature`, `top_p`, and `top_k` parameters are no longer accepted").
    wireRules: { samplingParams: 'rejected' },
  },
  'claude-opus-4-7': {
    id: 'claude-opus-4-7',
    provider: 'anthropic',
    tier: 'deep',
    contextWindow: 1_000_000,
    defaultMaxOutput: 32_000,
    maxContinuations: 20,
    betaHeaders: [],
    features: CLAUDE_FEATURES,
    pricing: { input: 5, output: 25, cacheWrite: 10, cacheRead: 0.50 },
    uiLabel: 'Claude Opus 4.7',
    // Non-default temperature/top_p/top_k is a 400 (Anthropic migration guide, Opus 4.7:
    // "The `temperature`, `top_p`, and `top_k` parameters are no longer accepted").
    wireRules: { samplingParams: 'rejected' },
  },
  'claude-opus-4-6': {
    id: 'claude-opus-4-6',
    provider: 'anthropic',
    tier: 'deep',
    contextWindow: 1_000_000,
    defaultMaxOutput: 32_000,
    maxContinuations: 20,
    betaHeaders: [],
    features: CLAUDE_FEATURES,
    pricing: { input: 5, output: 25, cacheWrite: 10, cacheRead: 0.50 },
    uiLabel: 'Claude Opus 4.6',
  },
  'claude-fable-5': {
    id: 'claude-fable-5',
    provider: 'anthropic',
    tier: 'deep',
    contextWindow: 1_000_000,
    defaultMaxOutput: 32_000,
    maxContinuations: 20,
    betaHeaders: [],
    features: CLAUDE_FEATURES,
    pricing: { input: 10, output: 50, cacheWrite: 20, cacheRead: 1.00 },
    uiLabel: 'Claude Fable 5',
    provenance: 'US',
    // Migration guide, Fable 5.1 ("all match Claude Fable 5"): "no `thinking` config
    // other than `{type: \"adaptive\"}` (`disabled` and `budget_tokens` both 400) …
    // no non-default sampling parameters". Forced tool_choice is accepted on Fable 5
    // (it 400s only from 5.1), so no tool rule.
    wireRules: { thinkingDisabled: 'omit', samplingParams: 'rejected' },
  },
  'claude-sonnet-4-6': {
    id: 'claude-sonnet-4-6',
    provider: 'anthropic',
    tier: 'balanced',
    contextWindow: 200_000,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: CLAUDE_FEATURES,
    pricing: { input: 3, output: 15, cacheWrite: 6, cacheRead: 0.30 },
    uiLabel: 'Claude Sonnet 4.6',
  },
  // Claude Sonnet 5.5 — known and priced, but held back from the catalog
  // (HELD_BACK_ANTHROPIC_MODELS) and from SERVED_BALANCED_SONNET_IDS.
  // Anthropic pricing page (read 2026-10-10): $2 input, $4 1h cache write, "$0.10 / MTok"
  // cache hits, $10 output, footnote 2: "Cache hits and refreshes on Claude Opus 5.5 and
  // Claude Sonnet 5.5 are priced at 0.05x the base input price." The migration guide's
  // "cache reads $0.20" for this model disagrees with the pricing page; the page wins.
  // "Same tokenizer as Claude Sonnet 5" (migration guide) — hence Sonnet 5's charsPerToken.
  'claude-sonnet-5-5': {
    id: 'claude-sonnet-5-5',
    provider: 'anthropic',
    tier: 'balanced',
    contextWindow: 1_000_000,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: CLAUDE_FEATURES,
    pricing: { input: 2, output: 10, cacheWrite: 4, cacheRead: 0.10 },
    uiLabel: 'Claude Sonnet 5.5',
    charsPerToken: 2.7,
    provenance: 'US',
    cacheReadMultiplier: 0.05,
    // Migration guide, Sonnet 5.5 — "`{\"type\": \"disabled\"}` returns a 400" and
    // "`thinking: {\"type\": \"between_tools\"}` is the lowest thinking setting on this
    // model"; forced `tool_choice` "return[s] a 400 `invalid_request_error`"; sampling
    // params as on Sonnet 5, whose request surface this one keeps.
    wireRules: { forcedToolChoice: 'rejected', thinkingDisabled: 'between_tools', samplingParams: 'rejected' },
  },
  // Claude Sonnet 5 — additive opt-in (4.6 stays the balanced default). 1M
  // context NATIVELY (no `context-1m` beta header),
  // mirroring the Opus base entries' shape. Pricing is $2/$10: Anthropic launched it
  // as an introductory rate through 2026-08-31 with a step to $3/$15 announced for
  // Sep 1, and then kept $2/$10 as the standard price (pricing page, footnote 3,
  // read 2026-10-10: "The previously scheduled increase … will not occur"). This
  // entry carried the $3/$15 sticker until then, in anticipation of that step.
  // The pricing-vs-TTL contract (models.test.ts) requires cacheWrite = input×2 (1h
  // TTL) and cacheRead = input×0.1, so 4 and 0.20 are the only valid values — and
  // they are also the 1h-write and cache-hit prices the pricing page lists.
  // charsPerToken 2.7 (≈ 3.5 / 1.3): Sonnet 5's new tokenizer emits ~30% more
  // tokens/text (documented Anthropic fact) — a conservative baseline pending
  // live count_tokens measurement (measure-first). The per-token rate is a third
  // below 4.6's, the tokenizer adds ~30% tokens back; the metered debit counts both.
  'claude-sonnet-5': {
    id: 'claude-sonnet-5',
    provider: 'anthropic',
    tier: 'balanced',
    contextWindow: 1_000_000,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: CLAUDE_FEATURES,
    pricing: { input: 2, output: 10, cacheWrite: 4, cacheRead: 0.20 },
    uiLabel: 'Claude Sonnet 5',
    charsPerToken: 2.7,
    provenance: 'US',
    // Migration guide, Sonnet 5: "non-default sampling parameters are rejected".
    wireRules: { samplingParams: 'rejected' },
  },
  // Claude Haiku 5.5 — candidate for the fast slot (entry only, not wired).
  // Migration guide, Haiku 5.5: "$0.10 / $0.50 per MTok input / output when the prompt is
  // 100K tokens or fewer, and $0.50 / $2.50 when it is longer; cache reads are 0.1x the
  // input rate, 5-minute cache writes 1.25x, and 1-hour cache writes 2x".
  // ⚠ ONLY THE SHORT-PROMPT CARD IS HERE. `getPricing(model)` takes no prompt length, and
  // the cost guard sums tokens across turns, so a prompt over 100K is counted at a fifth
  // of what it costs. Pointing any tier or preset at this entry needs that fixed first.
  // "the same text counts as about 30% more tokens" — hence the Sonnet 5 charsPerToken.
  'claude-haiku-5-5': {
    id: 'claude-haiku-5-5',
    provider: 'anthropic',
    tier: 'fast',
    contextWindow: 1_000_000,
    defaultMaxOutput: 8_192,
    maxContinuations: 5,
    betaHeaders: [],
    features: CLAUDE_FEATURES,
    pricing: { input: 0.10, output: 0.50, cacheWrite: 0.20, cacheRead: 0.01 },
    uiLabel: 'Claude Haiku 5.5',
    charsPerToken: 2.7,
    provenance: 'US',
    // Migration guide, Haiku 5.5 — "`temperature` must be `1` … any other value of either
    // returns a 400 … and so does any `top_k` value". Forced tool_choice is ACCEPTED ("Claude
    // Haiku 5.5 accepts a forced `tool_choice`"), and `disabled` thinking "works at effort
    // `low`, `medium`, and `high`", so neither gets a rule.
    wireRules: { samplingParams: 'rejected' },
  },
  'claude-haiku-4-5-20251001': {
    id: 'claude-haiku-4-5-20251001',
    provider: 'anthropic',
    tier: 'fast',
    contextWindow: 200_000,
    defaultMaxOutput: 8_192,
    maxContinuations: 5,
    betaHeaders: [],
    features: CLAUDE_FEATURES,
    pricing: { input: 1, output: 5, cacheWrite: 2, cacheRead: 0.10 },
    uiLabel: 'Claude Haiku 4.5',
    provenance: 'US',
  },
  // Vertex AI variant — same model, different id surface (no date suffix).
  'claude-haiku-4-5': {
    id: 'claude-haiku-4-5',
    provider: 'vertex',
    tier: 'fast',
    contextWindow: 200_000,
    defaultMaxOutput: 8_192,
    maxContinuations: 5,
    betaHeaders: [],
    features: CLAUDE_FEATURES,
    pricing: { input: 1, output: 5, cacheWrite: 2, cacheRead: 0.10 },
    uiLabel: 'Claude Haiku 4.5',
  },
  // === Mistral tier-set (eu-sovereign managed via openai-compat) ===
  // Every Mistral price below is the list price, billed through mistralEuPricing (EU endpoint, +10 %).
  // cacheRead = 10% of input per Mistral pricing docs (2026-05-24).
  // Mistral exposes `prompt_cache_key` opt-in; cached input billed at 10%.
  // Cache-write is implicit (no separate billing field per Mistral terms).
  'ministral-3b-2512': {
    id: 'ministral-3b-2512',
    provider: 'openai',
    tier: 'fast',
    // 131 072, not 262 144: `GET /v1/models` reports max_context_length 131072 for this
    // id and its alias ministral-3b-latest (2026-10-13); the same listing gives the 8B
    // 262 144. Too large a window moves the 0.85 compaction trigger past
    // what the provider accepts, so a long thread gets a 400 instead of a compaction.
    contextWindow: 131_072,
    defaultMaxOutput: 8_192,
    maxContinuations: 5,
    betaHeaders: [],
    features: MISTRAL_FEATURES_GEN3,
    pricing: mistralEuPricing({ input: 0.10, output: 0.10, cacheWrite: 0.10, cacheRead: 0.010 }),
    uiLabel: 'Ministral 3B',
  },
  'ministral-8b-2512': {
    id: 'ministral-8b-2512',
    provider: 'openai',
    tier: 'fast',
    contextWindow: 262_144,
    defaultMaxOutput: 8_192,
    maxContinuations: 5,
    betaHeaders: [],
    features: MISTRAL_FEATURES_GEN3,
    pricing: mistralEuPricing({ input: 0.15, output: 0.15, cacheWrite: 0.15, cacheRead: 0.015 }),
    uiLabel: 'Ministral 8B',
    provenance: 'EU',
  },
  // Ministral 3 14B (Dec 2025): gen-3 mid model, text+vision, 262k context.
  // The `balanced` tier as of 2026-05-29 — Set-Bench v4 showed 100% pass and
  // near-Large quality at ~6× lower cost than mistral-large-2512.
  'ministral-14b-2512': {
    id: 'ministral-14b-2512',
    provider: 'openai',
    tier: 'balanced',
    contextWindow: 262_144,
    defaultMaxOutput: 8_192,
    maxContinuations: 5,
    betaHeaders: [],
    features: MISTRAL_FEATURES_GEN3,
    pricing: mistralEuPricing({ input: 0.20, output: 0.20, cacheWrite: 0.20, cacheRead: 0.02 }),
    uiLabel: 'Ministral 14B',
    provenance: 'EU',
  },
  // Mistral Large 3 (Dec 2025): 262 144 context, 256k in binary k (`GET /v1/models` on the EU
  // endpoint, 2026-11-03; this entry had the decimal 256 000), $0.50/$1.50 list (75% price cut vs Large 2),
  // multimodal input (text+image), structured-outputs, function-calling, prefix-cache.
  // The `deep` tier as of 2026-05-29 (replaced the deprecated magistral-medium-2509);
  // the Mistral quality leader on Set-Bench v4. Mistral's deprecation table
  // (docs.mistral.ai/getting-started/models, read 2026-11-03) lists it deprecated on
  // 2026-10-31 and retired on 2027-04-30, naming Large 4 as the alternative; `GET /v1/models`
  // does not report a deprecation for it yet. Large 4 is in public preview (Mistral
  // changelog, 2026-10-06) and is not registered here.
  'mistral-large-2512': {
    id: 'mistral-large-2512',
    provider: 'openai',
    tier: 'deep',
    contextWindow: 262_144,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: MISTRAL_FEATURES_GEN3,
    pricing: mistralEuPricing({ input: 0.50, output: 1.50, cacheWrite: 0.50, cacheRead: 0.05 }),
    uiLabel: 'Mistral Large 3',
    // Was MISSING until 2026-08-10, and it mattered: eu-sovereign pins this model,
    // and `buildTierPresetSignal` omits the key when undefined — so the one preset
    // that exists to make EU processing EXPLICIT could not show the chip on the slot
    // this model serves. NOT every Mistral entry carries the field — `ministral-3b`
    // and the older/legacy entries still lack it. Nothing enforces it registry-wide; the guard that
    // exists covers preset slots only (tier-presets.test.ts).
    provenance: 'EU',
  },

  // === Mistral bench-only / legacy roster (cost tracking; no tier routing) ===
  // contextWindow values from Mistral docs (2026-05). These models aren't
  // wired into MISTRAL_MODEL_MAP — they're only referenced by set-bench and
  // cost-guard so the user can opt-in via openai_model_id.
  //
  // ⚠ SERVED-AS (measured live 2026-10-13; on the EU endpoint 2026-11-03 each dated legacy id
  // still answered as the same successor, by an alias of it):
  // Mistral does not refuse a retired id, it answers it with a successor and names that
  // successor in the response's `model` field. A legacy config that pins one of these ids
  // therefore runs on — and is billed for — another model. Each such entry carries the
  // pricing and context window of the model that actually answers (`MISTRAL_SERVED_AS`,
  // checked offline in models.test.ts and on the wire in tests/online/mistral-served-as).
  // Features are deliberately NOT mirrored: legacy Mistral ids stay `vision:false` by
  // decision (2026-07-18), and a false-NO only yields the clear pre-flight error.
  // magistral-medium-2509 / magistral-small-2509 are removed: Mistral answers them
  // `400 Invalid model`, so no spend can reach their rows.
  //
  // mistral-small-2603 is NOT retired: it answers under its own id, /v1/models gives it
  // 262 144 context, and its model card (docs.mistral.ai/models/model-cards/
  // mistral-small-4-0-26-03, raw 2026-10-13) prices it $0.15 / $0.6 per 1M. The card
  // publishes no cached rate, so cacheRead = input (counts more, never less).
  'mistral-small-2603': {
    id: 'mistral-small-2603',
    provider: 'openai',
    tier: null,
    contextWindow: 262_144,
    defaultMaxOutput: 8_192,
    maxContinuations: 5,
    betaHeaders: [],
    features: MISTRAL_FEATURES_SMALL,
    pricing: mistralEuPricing({ input: 0.15, output: 0.60, cacheWrite: 0.15, cacheRead: 0.15 }),
    uiLabel: 'Mistral Small 4',
  },
  'ministral-8b-2410': {
    id: 'ministral-8b-2410',
    provider: 'openai',
    tier: null,
    contextWindow: 262_144,
    defaultMaxOutput: 8_192,
    maxContinuations: 5,
    betaHeaders: [],
    features: MISTRAL_FEATURES_SMALL,
    pricing: mistralEuPricing({ input: 0.15, output: 0.15, cacheWrite: 0.15, cacheRead: 0.015 }),
    uiLabel: 'Ministral 8B',
  },
  'ministral-3b-2410': {
    id: 'ministral-3b-2410',
    provider: 'openai',
    tier: null,
    contextWindow: 131_072,
    defaultMaxOutput: 8_192,
    maxContinuations: 5,
    betaHeaders: [],
    features: MISTRAL_FEATURES_SMALL,
    pricing: mistralEuPricing({ input: 0.10, output: 0.10, cacheWrite: 0.10, cacheRead: 0.010 }),
    uiLabel: 'Ministral 3B',
  },
  'open-mistral-nemo': {
    id: 'open-mistral-nemo',
    provider: 'openai',
    tier: null,
    contextWindow: 262_144,
    defaultMaxOutput: 8_192,
    maxContinuations: 5,
    betaHeaders: [],
    features: MISTRAL_FEATURES_SMALL,
    pricing: mistralEuPricing({ input: 0.15, output: 0.15, cacheWrite: 0.15, cacheRead: 0.015 }),
    uiLabel: 'Mistral Nemo',
  },
  'mistral-medium-2508': {
    id: 'mistral-medium-2508',
    provider: 'openai',
    tier: null,
    contextWindow: 262_144,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: MISTRAL_FEATURES_LARGE,
    pricing: mistralEuPricing({ input: 1.50, output: 7.50, cacheWrite: 1.50, cacheRead: 0.15 }),
    uiLabel: 'Mistral Medium 3.1',
  },
  // Mistral Medium 3.5 (2604) — model-presets candidate (Mistral standard-deep /
  // balanced). 262k ctx (clears the 200k fitness floor, unlike 2508's 128k).
  // Pricing VERIFIED against the Mistral model card: $1.50/$7.50 (the 2508 entry's
  // $0.40/$2 was ~3.75× too low for this newer model). cacheRead is NOT published
  // for Medium 3.5 → apply the gen-3 convention (cacheWrite=input, cacheRead=input
  // ×0.1, as mistral-large-2512 does); verify against La Plateforme when available.
  // vision VERIFIED live vs the Mistral API 2026-07-22 (two probes: red/blue split
  // PNG and green/yellow quadrant PNG — colors and positions named correctly on
  // both), completing the check the verify-live-or-false convention owed here →
  // GEN3. Medium 3.5 carries both the balanced and deep Mistral tiers, so a
  // false-NO would hard-block every image message on the BYOK-Mistral main.
  // Mistral's deprecation table (docs.mistral.ai/getting-started/models, read 2026-11-03)
  // lists it, as mistral-medium-3-5, deprecated on 2026-10-31 and retired on 2027-04-30,
  // naming Large 4 as the alternative; `GET /v1/models` does not report a deprecation yet.
  'mistral-medium-2604': {
    id: 'mistral-medium-2604',
    provider: 'openai',
    tier: 'deep',
    contextWindow: 262_144,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: MISTRAL_FEATURES_GEN3,
    pricing: mistralEuPricing({ input: 1.50, output: 7.50, cacheWrite: 1.50, cacheRead: 0.15 }),
    uiLabel: 'Mistral Medium 3.5',
    provenance: 'EU',
  },
  'mistral-medium-latest': {
    id: 'mistral-medium-latest',
    provider: 'openai',
    tier: null,
    contextWindow: 262_144,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: MISTRAL_FEATURES_LARGE,
    pricing: mistralEuPricing({ input: 1.50, output: 7.50, cacheWrite: 1.50, cacheRead: 0.15 }),
    uiLabel: 'Mistral Medium (latest)',
  },
  'codestral-2508': {
    id: 'codestral-2508',
    provider: 'openai',
    tier: null,
    contextWindow: 256_000,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: MISTRAL_FEATURES_LARGE,
    pricing: mistralEuPricing({ input: 0.30, output: 0.90, cacheWrite: 0.30, cacheRead: 0.30 }),
    uiLabel: 'Codestral',
  },
  'codestral-latest': {
    id: 'codestral-latest',
    provider: 'openai',
    tier: null,
    contextWindow: 256_000,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: MISTRAL_FEATURES_LARGE,
    pricing: mistralEuPricing({ input: 0.30, output: 0.90, cacheWrite: 0.30, cacheRead: 0.30 }),
    uiLabel: 'Codestral (latest)',
  },

  'magistral-small-latest': {
    id: 'magistral-small-latest',
    provider: 'openai',
    tier: null,
    contextWindow: 262_144,
    defaultMaxOutput: 8_192,
    maxContinuations: 5,
    betaHeaders: [],
    features: MISTRAL_FEATURES_SMALL,
    pricing: mistralEuPricing({ input: 0.15, output: 0.60, cacheWrite: 0.15, cacheRead: 0.15 }),
    uiLabel: 'Magistral Small (latest)',
  },
  // === Fireworks-hosted (openai-compat) — preset slots + picker candidates ===
  // CN-provenance weights served from a WESTERN fixed host (Fireworks/US), never a
  // direct CN API — the affirmative sourcing rule (host residency US, weights CN).
  // Pricing VERIFIED against each model's own Fireworks page — the cached-input
  // rate is PER MODEL, never derived: for GLM 5.2 + DeepSeek v4 Pro (read
  // 2026-07-19) it is a flat $0.14 (so DeepSeek's 0.14 ≠ 1.74×0.1 = 0.174 is
  // correct as read from its page, not a copy of GLM's), while the 2026-08-09
  // candidates carry their own published rates (0.30 / 0.028 / 0.08). Reached via
  // provider:'openai' + api_base_url=api.fireworks.ai + the full
  // `accounts/fireworks/models/*` id; no Fireworks tier map (all are preset-slot
  // /candidate models, tier:null — a preset's tier_set pins them explicitly).
  'accounts/fireworks/models/glm-5p2': {
    id: 'accounts/fireworks/models/glm-5p2',
    provider: 'openai',
    tier: null,
    contextWindow: 1_000_000,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: FIREWORKS_TEXT_FEATURES,
    pricing: { input: 1.40, output: 4.40, cacheWrite: 1.40, cacheRead: 0.14 },
    uiLabel: 'GLM 5.2',
    provenance: 'CN',
  },
  'accounts/fireworks/models/deepseek-v4-pro': {
    id: 'accounts/fireworks/models/deepseek-v4-pro',
    provider: 'openai',
    tier: null,
    contextWindow: 1_000_000,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: FIREWORKS_TEXT_FEATURES,
    pricing: { input: 1.74, output: 3.48, cacheWrite: 1.74, cacheRead: 0.14 },
    uiLabel: 'DeepSeek v4 Pro',
    provenance: 'CN',
  },
  // Kimi K3 (Moonshot). Pricing read from its Fireworks page 2026-08-09 —
  // cacheRead $0.30 here IS input×0.1, unlike the flat $0.14 of the two above
  // (each page is its own source of truth). Fireworks lists image-input support,
  // validated live 2026-08-14 (fireworks-vision online test) → vision:true.
  // Context: the page says "1040k"; pinned to the round 1M the sibling entries
  // use — a conservative floor for compaction, not a capability claim.
  'accounts/fireworks/models/kimi-k3': {
    id: 'accounts/fireworks/models/kimi-k3',
    provider: 'openai',
    tier: null,
    contextWindow: 1_000_000,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: FIREWORKS_VISION_FEATURES,
    pricing: { input: 3.00, output: 15.00, cacheWrite: 3.00, cacheRead: 0.30 },
    uiLabel: 'Kimi K3',
    provenance: 'CN',
  },
  // Balanced/main-chat CANDIDATES (2026-08-09, canary instance): mistral-medium
  // underperforms as the main on real requests (owner observation), so the picker offers
  // alternatives to test. Pricing read from each model's Fireworks page — the
  // cached rates differ per model (0.028 / 0.08), never derived.
  // Fireworks retired the UNSUFFIXED alias on 2026-08-14: the last successful call
  // on a production instance was 09:05:49 that day, the first 404 at 09:44:31, and
  // every call since has failed with `Model not found, inaccessible, and/or not
  // deployed`. The model list now offers only the dated snapshot, so the id carries
  // the date. Verified against the live API on 2026-08-18: the bare id 404s, this
  // one answers 200.
  //
  // A dated id is the thing this codebase normally avoids (see the Mistral
  // stable-tag rule) — but here the choice is not between dated and floating. The
  // floating alias is GONE; the only alternative is no fast slot at all.
  'accounts/fireworks/models/deepseek-v4p1-flash': {
    id: 'accounts/fireworks/models/deepseek-v4p1-flash',
    provider: 'openai',
    tier: null,
    contextWindow: 1_000_000,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    // ⚠ TEXT features, and that UNDER-claims the model: the provider advertises it as
    // multimodal in two places (`supports_image_input: true` on the inference listing,
    // and its model page calls it multimodal with native image input). Its predecessor
    // -0731 was genuinely text-only, so this object is INHERITED, not measured — the one
    // thing this change otherwise avoided. The flip needs `FIREWORKS_VISION_FEATURES`
    // plus the house procedure (`tests/online/fireworks-vision.test.ts` validates vision
    // on the wire before a model claims it), so it stays text-only until that has run. The
    // direction is safe: images are refused on this slot, not silently mishandled.
    features: FIREWORKS_TEXT_FEATURES,
    // Fireworks Standard row of docs.fireworks.ai/serverless/pricing, raw text 2026-10-13:
    // "DeepSeek V4.1 Flash $0.30 / $0.006 / $1.20" (input / cached input / output). Standard,
    // not the "(US)" row ($0.45/$0.009/$1.80): Standard is the default mode ("No service_tier
    // parameter is needed"), and this engine sends no `service_tier` — read, not measured
    // against a bill.
    // The 2026-09-30 figure ($0.22/$0.007/$0.66, read off the then model page, now a 404)
    // under-billed every fast-tier call: 1.36x the input and 1.82x the output.
    //
    // ⚠ NOT the predecessor's price, which is why carrying it forward would have been
    // wrong rather than merely unverified: -0731 was 0.14/0.28, so this successor is
    // 2.14x the input and 4.29x the OUTPUT. A carried number would have under-billed
    // every fast-tier call on both presets.
    pricing: { input: 0.30, output: 1.20, cacheWrite: 0.30, cacheRead: 0.006 },
    uiLabel: 'DeepSeek v4.1 Flash',
    provenance: 'CN',
    // Same hybrid-reasoning defect as the -0731 predecessor it replaces, measured on
    // 2026-09-30 at the real fast-tier budgets: `max_tokens: 64` without this field
    // returns HTTP 200 with an EMPTY string and `finish_reason: 'length'`, the whole
    // budget spent on thinking. With it the same call answers. (An earlier draft named
    // exact lengths and token counts here; re-measured they do not reproduce — they vary
    // with the prompt, which is the same overspecification this field's doc warns about
    // two paragraphs up. The reproducible claim is the DIRECTION: silent without the
    // suppression on a hard prompt at that budget, answering with it.)
    // The suppression is therefore not inherited by habit — it was re-measured.
    defaultReasoningEffort: 'none',
  },
  // The provider's "minor update" of the entry above (listed 2026-10-17), and the FAST
  // slot of efficient and balanced since 2026-10-27. The older id still serves and stays
  // registered, so a config that names it keeps working; only the presets and the picker
  // moved. Same 1M window, same tool support, same image-input claim on the listing —
  // and the same text-only features here, for the reason given on the entry above.
  'accounts/fireworks/models/deepseek-v4p1-flash-1017': {
    id: 'accounts/fireworks/models/deepseek-v4p1-flash-1017',
    provider: 'openai',
    tier: null,
    contextWindow: 1_000_000,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: FIREWORKS_TEXT_FEATURES,
    // Fireworks Standard row of docs.fireworks.ai/serverless/pricing, raw text 2026-10-27:
    // "DeepSeek V4.1 Flash 1017 $0.30 / $0.006 / $1.20" — the same numbers as the row for
    // the entry above, read on its own row, not carried over.
    pricing: { input: 0.30, output: 1.20, cacheWrite: 0.30, cacheRead: 0.006 },
    uiLabel: 'DeepSeek v4.1 Flash 1017',
    provenance: 'CN',
    // Measured 2026-10-27 at the fast-tier budgets, same prompts against both ids: on a
    // hard prompt at `max_tokens: 64` without this field it returns HTTP 200 with an EMPTY
    // string and `finish_reason: 'length'`, exactly like the entry above; with it the same
    // call answers. Re-measured, not inherited.
    defaultReasoningEffort: 'none',
  },
  'accounts/fireworks/models/glm-5p3': {
    id: 'accounts/fireworks/models/glm-5p3',
    provider: 'openai',
    tier: null,
    contextWindow: 1_000_000,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: FIREWORKS_TEXT_FEATURES,
    // Read off the provider's public MODEL PAGE 2026-09-30: $1.40/M uncached,
    // $0.26/M cached, $4.40/M output. Uncached and output match glm-5p2 exactly; the
    // CACHED rate nearly doubled (0.14 → 0.26), which is the one field a carried-over
    // price would have got wrong.
    pricing: { input: 1.40, output: 4.40, cacheWrite: 1.40, cacheRead: 0.26 },
    uiLabel: 'GLM 5.3',
    provenance: 'CN',
    thinkingOnly: { emptyAtOrBelow: 1024 },
    // NO `defaultReasoningEffort`, and its absence is load-bearing rather than an
    // omission: the provider refuses the suppression outright — `HTTP 400: GLM-5.3
    // is a thinking-only model; disabling thinking (reasoning_effort='none') is not
    // supported`. Measured 2026-09-30, it returns an EMPTY string below the bound on
    // HARD prompts — at 64, 256 and 512 on an extraction prompt, and even at exactly
    // 1024 on a harder one — while a trivial prompt answers at 256. The emptiness tracks
    // prompt DIFFICULTY, not a token threshold, so the bound is the largest small-budget
    // caller rather than an observed cut-off.
    // `'low'` is accepted by the provider and
    // works, but `defaultReasoningEffort` is deliberately typed `'none'`-only, and
    // widening it for one model would un-narrow a decision taken for another.
    //
    // Safe in the balanced MAIN slot because no caller reaches that slot below the
    // suppression bound — enumerated 2026-09-30, all six small-budget callers are
    // `fast`-tier. That enumeration is what makes it safe TODAY; the `thinkingOnly`
    // refusal in `openai-adapter.ts` is what keeps it safe. (`tier-presets.test.ts`
    // holds the EVIDENCE labels for the pin, not this guard — an earlier draft sent its
    // reader there, where they would have found a membership allowlist and concluded the
    // small-budget case was unprotected.)
  },
  'accounts/fireworks/models/deepseek-v4-flash-0731': {
    id: 'accounts/fireworks/models/deepseek-v4-flash-0731',
    provider: 'openai',
    tier: null,
    contextWindow: 1_000_000,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: FIREWORKS_TEXT_FEATURES,
    pricing: { input: 0.14, output: 0.28, cacheWrite: 0.14, cacheRead: 0.028 },
    uiLabel: 'DeepSeek v4 Flash',
    provenance: 'CN',
    // Hybrid-reasoning: it thinks before it answers, and the floor is task-
    // dependent (54 tokens for a one-word question, 512+ for entity extraction,
    // 727 for memory extraction). The single-shot utility callers budget
    // 64-1024, so without this the slot silently returns "" on the tight ones.
    // A `spawn_agent` on this tier runs far above that bound and keeps its
    // thinking. See the field doc for the measurement.
    defaultReasoningEffort: 'none',
  },
  // Fireworks lists image input for Qwen3.7 Plus — validated live 2026-08-14
  // (fireworks-vision online test) → vision:true. 262k context.
  'accounts/fireworks/models/qwen3p7-plus': {
    id: 'accounts/fireworks/models/qwen3p7-plus',
    provider: 'openai',
    tier: null,
    contextWindow: 262_144,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: FIREWORKS_VISION_FEATURES,
    pricing: { input: 0.40, output: 1.60, cacheWrite: 0.40, cacheRead: 0.08 },
    uiLabel: 'Qwen3.7 Plus',
    provenance: 'CN',
  },
  // The only non-CN entry in this section: OpenAI's open-weight gpt-oss-120b,
  // US provenance. Already this catalog's Fireworks tile placeholder AND the
  // model the provider-preset-reachability suite proved the full tool_use
  // round-trip on — the one candidate whose WIRE is verified, not just priced.
  // (gpt-oss-20b was evaluated too and rejected: its Fireworks page lists
  // function calling as not supported, which disqualifies it for an agent.)
  'accounts/fireworks/models/gpt-oss-120b': {
    id: 'accounts/fireworks/models/gpt-oss-120b',
    provider: 'openai',
    tier: null,
    contextWindow: 131_072,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: FIREWORKS_TEXT_FEATURES,
    pricing: { input: 0.15, output: 0.60, cacheWrite: 0.15, cacheRead: 0.014 },
    uiLabel: 'GPT-OSS 120B',
    provenance: 'US',
    // Second member of the thinking-only class, measured 2026-09-30 (3 runs per budget,
    // hard extraction prompt): `reasoning_effort: 'none'` → `HTTP 400: Invalid reasoning
    // effort: none`; content empty 3/3 at 64, 2/3 at 256, never at 512 or 1024. Its bound
    // is therefore 256, not the 1024 that fits glm-5p3.
    //
    // It is pinned by no preset — but it IS served and it IS an option in the Fireworks
    // per-tier picker, so a user who selects it for the fast tier reaches `session.ts`
    // (64) and `retrieval-engine.ts` (256), where both budgets are inside the silent
    // region and four of the six callers swallow the result. That is why the bound is
    // per-model and set here.
    thinkingOnly: { emptyAtOrBelow: 256 },
  },
  'accounts/fireworks/models/nemotron-3-ultra-nvfp4': {
    id: 'accounts/fireworks/models/nemotron-3-ultra-nvfp4',
    provider: 'openai',
    tier: null,
    contextWindow: 262_144,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: FIREWORKS_TEXT_FEATURES,
    // Read off the provider's public pricing page 2026-12-10, row "NVIDIA Nemotron 3 Ultra
    // (Preview)", standard serverless: $0.60/M input, $0.12/M cached, $2.40/M output. Context
    // 262k from the model page. The provider marks it Preview: it can change or go away.
    pricing: { input: 0.60, output: 2.40, cacheWrite: 0.60, cacheRead: 0.12 },
    uiLabel: 'Nemotron 3 Ultra',
    provenance: 'US',
    // The judge on Fireworks (JUDGE_MODELS), not offered in the per-tier picker. It reasons
    // before it answers unless told not to. Measured 2026-12-10 on a hard extraction prompt,
    // three runs per budget: empty (all reasoning, `finish_reason: length`) at 64, 256 and 512,
    // an answer at 1024; with `reasoning_effort: 'none'` it answers at 256 without reasoning.
    // So small utility calls get `'none'` and are served; the judge, called above the
    // suppression bound, keeps its reasoning and gets its room in bulk-judge.ts.
    defaultReasoningEffort: 'none',
  },
  'accounts/fireworks/models/kimi-k2p6': {
    id: 'accounts/fireworks/models/kimi-k2p6',
    provider: 'openai',
    tier: null,
    contextWindow: 262_144,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: FIREWORKS_TEXT_FEATURES,
    pricing: { input: 0.95, output: 4.00, cacheWrite: 0.95, cacheRead: 0.16 },
    uiLabel: 'Kimi K2.6',
    provenance: 'CN',
  },
  // Coding/agentic-specialized sibling of K2.6 — no non-thinking mode (it
  // reasons on every turn), so expect per-turn latency as a MAIN candidate.
  'accounts/fireworks/models/kimi-k2p7-code': {
    id: 'accounts/fireworks/models/kimi-k2p7-code',
    provider: 'openai',
    tier: null,
    contextWindow: 262_144,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: FIREWORKS_TEXT_FEATURES,
    pricing: { input: 0.95, output: 4.00, cacheWrite: 0.95, cacheRead: 0.19 },
    uiLabel: 'Kimi K2.7 Code',
    provenance: 'CN',
  },
  // MiniMax M3 — Fireworks lists image input; validated live 2026-08-14
  // (fireworks-vision online test) → vision:true.
  'accounts/fireworks/models/minimax-m3': {
    id: 'accounts/fireworks/models/minimax-m3',
    provider: 'openai',
    tier: null,
    contextWindow: 524_288,
    defaultMaxOutput: 16_000,
    maxContinuations: 10,
    betaHeaders: [],
    features: FIREWORKS_VISION_FEATURES,
    pricing: { input: 0.30, output: 1.20, cacheWrite: 0.30, cacheRead: 0.059 },
    uiLabel: 'MiniMax M3',
    provenance: 'CN',
  },
};

/**
 * The value `map` holds under `key` as its OWN property, else `undefined`.
 *
 * A bracket lookup on an object literal also finds what the prototype holds:
 * `MODEL_CAPABILITIES['toString']` is a function, `['__proto__']` is
 * `Object.prototype`. A model id is outside input (a config value, a profile, a
 * request), so every lookup keyed by one goes through this — a prototype member
 * read as a capability turns `getDefaultMaxTokens` into `undefined` and a cost
 * estimate into NaN, and a NaN compares false against every cap.
 */
export function ownEntry<T>(map: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/** The named model profile, read as an OWN entry (see {@link ownEntry}). A profile
 *  name reaches this from outside too — the model passes one to `spawn_agent` — and
 *  `model_profiles['toString']` must be "no such profile", not a function that then
 *  sails past the unknown-profile check with `model_id` undefined. */
export function profileNamed(
  profiles: Readonly<Record<string, ModelProfile>> | undefined,
  name: string,
): ModelProfile | undefined {
  return profiles ? ownEntry(profiles, name) : undefined;
}

/**
 * A model id without a trailing dash and eight digits (the shape of an Anthropic-style
 * snapshot date, `-YYYYMMDD`; the digits are not checked as a date), normalized again, so
 * a `[1m]` or `@YYYYMMDD` that stood before it goes too. `normalizeModelId` strips only
 * the Vertex form; this is the other one. An id without that ending comes back normalized.
 */
export function undatedModelId(id: string): string {
  return normalizeModelId(id.replace(/-\d{8}$/, ''));
}

/**
 * The registry key a model id resolves to, or `undefined`: the id itself, then its
 * normalized form (`@YYYYMMDD` and `[1m]` removed), then that form without a dash date
 * ({@link undatedModelId}). The dash date is the last step, so a registered dated id
 * (`claude-haiku-4-5-20251001`) keeps its own entry. Because that step normalizes again,
 * it also resolves an id that one normalization leaves with a `[1m]` in it
 * (`claude-opus-4-6[1m]@20260101`).
 */
export function registryKeyOf(model: string): string | undefined {
  if (ownEntry(MODEL_CAPABILITIES, model) !== undefined) return model;
  const base = normalizeModelId(model);
  if (ownEntry(MODEL_CAPABILITIES, base) !== undefined) return base;
  const undated = undatedModelId(base);
  return undated !== base && ownEntry(MODEL_CAPABILITIES, undated) !== undefined ? undated : undefined;
}

/**
 * Resolve a model id to its capability entry through {@link registryKeyOf}. Returns
 * `undefined` for unknown models — callers must decide whether that's a hard error or a
 * soft fallback.
 *
 * Without the dash-date step, a dated snapshot of a registered model
 * (`claude-fable-5-20260101`) read as unknown: priced at the fallback rate (half of
 * Fable's), budgeted with the fallback output ceiling, and treated as deep by the tier
 * ceiling. Every lookup of an id from outside goes through here, so pricing, the output
 * ceiling, the deep-band check and the tier ceiling agree on such an id. An id whose
 * undated form is not registered stays unknown.
 */
export function modelCapability(model: string): ModelCapability | undefined {
  const key = registryKeyOf(model);
  return key === undefined ? undefined : ownEntry(MODEL_CAPABILITIES, key);
}

/**
 * Is this raw model id in the deep cost band?
 *
 * A dash-dated snapshot of a registered deep model (`claude-opus-5-20260601`)
 * counts: {@link modelCapability} resolves the date, the same resolution pricing
 * and the output ceiling read. Unknown is the branch that PASSES headless, so
 * without it an operator could pin a dated Opus in a step and have it run
 * autonomously at the deep rate with no consent, on any instance without a
 * `max_tier` ceiling (self-host / BYOK; managed is covered by `modelIdExceedsMaxTier`).
 *
 * Deliberately NOT the "unknown ⇒ deep" rule of a spawn child's own explicit
 * model profile: that would refuse every local-gateway pin and break existing
 * autonomous workflows on self-host models. A genuinely unregistered id still
 * passes.
 */
export function modelIdIsDeepBand(id: string): boolean {
  return modelCapability(id)?.tier === 'deep';
}

/** Backstop for unknown model ids. Matches the pre-registry hard-coded
 *  fallbacks in getContextWindow / getDefaultMaxTokens / getMaxContinuations.
 *  Exported so server-side synthetic-model shapes (e.g. /api/config
 *  active_model for a declared self-host window) reference one source. */
export const FALLBACK_CAPABILITY = {
  contextWindow: 200_000,
  defaultMaxOutput: 16_000,
  maxContinuations: 10,
} as const;

/** Resolve a model id to its capability entry, falling back to a sensible
 *  default capability if the id is unknown. Used by helpers like
 *  `getContextWindow` that historically returned safe defaults rather than
 *  throwing on unknown ids. */
function modelCapabilityOrFallback(model: string): {
  contextWindow: number;
  defaultMaxOutput: number;
  maxContinuations: number;
} {
  return modelCapability(model) ?? FALLBACK_CAPABILITY;
}

/** Look up context window size. Normalizes provider-prefixed model IDs automatically. */
export function getContextWindow(model: string): number {
  return modelCapabilityOrFallback(model).contextWindow;
}

/** Floor for a user-supplied context-window cap. Stops an absurdly small
 *  `max_context_window_tokens` setting from starving the system prompt + tool
 *  definitions and bricking every request. */
export const MIN_EFFECTIVE_CONTEXT_WINDOW_TOKENS = 32_000;

/** Resolve a model's NATIVE context window across all tiers (self-host / BYOK /
 *  managed), with a clear precedence that the bare id-based `getContextWindow`
 *  cannot express:
 *
 *    1. An explicitly DECLARED window always wins — `ModelProfile.context_window`
 *       (BYOK named profile) or `openai_context_window` (self-host global
 *       openai-compat switch). The operator knows their model's real window
 *       better than any id lookup can.
 *    2. A KNOWN registry id → its registered window (managed Mistral resolves
 *       via MISTRAL_MODEL_MAP to e.g. `ministral-14b-2512`, provider `openai`,
 *       262k; direct Anthropic ids likewise).
 *       BUT: under an openai/custom provider, `getModelId` falls back to an
 *       Anthropic id when no tier map and no `openai_model_id` are configured
 *       (see getModelId above). Trusting that id would surface a misleading
 *       Claude window for a self-host model — so an Anthropic-provider id under
 *       a custom provider is treated as "unknown" and gets the honest default.
 *    3. Unknown id → honest 200k default, never an invented cap.
 *
 *  Pure + side-effect-free; the single place tier-specific window logic lives. */
export function resolveNativeContextWindow(
  model: string,
  provider?: LLMProvider | undefined,
  declaredWindow?: number | undefined,
): number {
  if (declaredWindow !== undefined && declaredWindow > 0) return declaredWindow;
  const known = modelCapability(model);
  if (known) {
    const isCustomProvider = provider === 'openai' || provider === 'custom';
    // Anthropic-fallback trap: a Claude id reaching here under a custom
    // provider means the tier resolver fell back — don't trust its window.
    if (isCustomProvider && known.provider === 'anthropic') return FALLBACK_CAPABILITY.contextWindow;
    return known.contextWindow;
  }
  return FALLBACK_CAPABILITY.contextWindow;
}

/** Effective context window after applying the user's optional cap. Mirrors
 *  Agent._effectiveContextWindow so server-side endpoints + session bookkeeping
 *  can compute the same value the agent actually uses internally — staging
 *  2026-05-18 shipped this with three separate copies of the formula that
 *  drifted (UI showed 423% because /sessions returned the native window
 *  while the agent had applied a smaller user cap). Single source of truth.
 *
 *  `opts` carries the provider + any declared window so custom/BYOK/self-host
 *  models resolve their real native window via `resolveNativeContextWindow`
 *  instead of the bare-id 200k fallback. Omitting `opts` preserves the legacy
 *  id-only behaviour (all pre-existing 2-arg callers unchanged).
 *  Never returns more than the model's native window. */
export function effectiveContextWindow(
  model: string,
  userCap: number | undefined,
  opts?: { provider?: LLMProvider | undefined; declaredWindow?: number | undefined } | undefined,
): number {
  const native = resolveNativeContextWindow(model, opts?.provider, opts?.declaredWindow);
  if (userCap !== undefined && userCap > 0) {
    return Math.min(native, Math.max(userCap, MIN_EFFECTIVE_CONTEXT_WINDOW_TOKENS));
  }
  return native;
}

/** Look up default max output tokens. Normalizes provider-prefixed model IDs automatically. */
export function getDefaultMaxTokens(model: string): number {
  return modelCapabilityOrFallback(model).defaultMaxOutput;
}

/** Look up max continuation attempts. Normalizes provider-prefixed model IDs automatically. */
export function getMaxContinuations(model: string): number {
  return modelCapabilityOrFallback(model).maxContinuations;
}

/**
 * Model-aware chars-per-token for context estimation. Returns the model's
 * per-entry `charsPerToken` when set, else the global {@link CHARS_PER_TOKEN}
 * (3.5). Unknown ids + every model without an override → 3.5, so existing
 * default-fleet estimation is byte-identical; only models with a materially
 * different tokenizer (e.g. Sonnet 5 at 2.7) shift. Normalizes @-suffixed ids.
 */
export function getCharsPerToken(model: string): number {
  return modelCapability(model)?.charsPerToken ?? CHARS_PER_TOKEN;
}

// === Thinking & Effort ===

export type ThinkingMode =
  | { type: 'enabled'; budget_tokens: number }
  | { type: 'adaptive' }
  | { type: 'disabled' };

export type ThinkingHint = ThinkingMode['type'];

/**
 * Claude model families that still accept the LEGACY manual extended-thinking
 * shape `{ type: 'enabled', budget_tokens }`. Anthropic REMOVED manual thinking
 * in the 4.7/5 generation (Sonnet 5, Opus 4.7+): those hard-400 on an `enabled`
 * block and require `adaptive` instead. This is a POSITIVE allowlist of the
 * legacy-accepting ids so any NEW/unknown Claude id defaults to the SAFE path
 * (treated as rejecting → coerced to adaptive, which every Claude model
 * accepts). Over-coercing is harmless (adaptive works on 4.6 too); UNDER-
 * coercing 400s — so the safe bias is "unknown Claude ⇒ reject".
 */
const CLAUDE_MODELS_ACCEPTING_MANUAL_THINKING: ReadonlySet<string> = new Set([
  // `[1m]` spellings are normalized to these ids before the lookup.
  'claude-sonnet-4-6',
  'claude-opus-4-6',
  // Haiku 4.5 has no extended thinking at all (force-disabled upstream), so it
  // never carries an `enabled` block to coerce — omitting it is inconsequential.
]);

/**
 * True when a model is a Claude model that REJECTS the legacy manual
 * `{ type: 'enabled', budget_tokens }` thinking shape (i.e. the 4.7/5 family and
 * anything newer). Non-Claude models return false — their thinking support is
 * governed by their own provider guard. Used as a defense-in-depth normalizer
 * so a free-form `thinking` object handed in via the spawn tool schema can never
 * 400 a Sonnet-5/Opus-4.7+ run. Normalizes @-suffixed and `[1m]` ids.
 */
export function claudeModelRejectsManualThinking(model: string): boolean {
  const id = normalizeModelId(model);
  if (!id.startsWith('claude-')) return false;
  return !CLAUDE_MODELS_ACCEPTING_MANUAL_THINKING.has(id);
}

/**
 * Structured warning produced by the engine that the HTTP-API surfaces as a
 * `warning` SSE event so the web-UI can render a user-facing toast. Used
 * when the engine has to silently degrade behaviour to avoid a customer-
 * facing API error (e.g. `thinking=enabled` requested on a non-reasoning
 * Mistral model — the call still works but reasoning is disabled).
 *
 * `modelId` is an internal enum (no user-supplied content), `code` is a
 * stable identifier the UI uses to pick the right i18n string + icon,
 * `hint` is a short fallback English message for clients without i18n.
 */
export interface AgentWarning {
  readonly code: 'thinking_not_supported_on_model';
  readonly modelId: string;
  readonly hint: string;
}

export type EffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

// === Step Hints (LLM-driven per-step configuration) ===

/**
 * Hints the LLM attaches to `ask_user` options to tune the NEXT step's
 * thinking/effort. It deliberately carries NO model tier: the agent never
 * drives the main-session tier — only the user (composer picker / thread
 * re-pick) does. See model-execution-policy D23.
 */
export interface StepHint {
  thinking?: ThinkingHint | undefined;
  effort?: EffortLevel | undefined;
}

/** Tier ordering for clamping — lower index = cheaper/faster. */
const TIER_ORDER: Record<ModelTier, number> = { fast: 0, balanced: 1, deep: 2 };

/** Clamp a requested tier to the maximum allowed tier. Returns requested if no cap set. */
export function clampTier(requested: ModelTier, maxTier: ModelTier | undefined): ModelTier {
  if (!maxTier) return requested;
  return TIER_ORDER[requested] > TIER_ORDER[maxTier] ? maxTier : requested;
}

/**
 * Does an explicit model id resolve to a cost band ABOVE the ceiling? A raw model
 * id carries no tier to clamp — it names a specific model/endpoint that cannot be
 * substituted — so an over-ceiling id must be REFUSED, not clamped. An
 * id unknown to the registry has no tier and is treated as `deep` (fail closed),
 * matching FALLBACK_PRICING's conservative Opus default. Shared by the tier
 * chokepoint (`resolveRunModel`) and the spawn profile guard (`profileExceedsMaxTier`).
 */
export function modelIdExceedsMaxTier(modelId: string, maxTier: ModelTier | undefined): boolean {
  if (!maxTier) return false;
  const tier = modelCapability(modelId)?.tier ?? null;
  if (tier === null) return maxTier !== 'deep';
  return clampTier(tier, maxTier) !== tier;
}

/**
 * Parse the `LYNOX_BLOCKED_MODEL_IDS` wire value (or a config field) into a
 * clean prefix list: comma-separated, trimmed, empties dropped. Pure; an
 * unset/blank input yields `[]` (nothing blocked).
 */
export function parseBlockedModelIds(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Is this model id blocked by the operator/CP model blocklist? The list holds
 * model-id PREFIXES (e.g. `claude-opus-`), matched case-insensitively so an id
 * cannot dodge the lock by casing. An empty/absent list blocks nothing — the
 * default path stays byte-identical. Orthogonal to {@link modelIdExceedsMaxTier}
 * (cost band): this is a per-model lock, enforced at config load (tier_set slot
 * drop), config write (403), and tier resolution (`resolveRunModel`).
 */
export function isBlockedModelId(modelId: string, blockedPrefixes: readonly string[] | undefined): boolean {
  if (!blockedPrefixes || blockedPrefixes.length === 0) return false;
  const id = modelId.toLowerCase();
  return blockedPrefixes.some((p) => {
    const prefix = p.trim().toLowerCase();
    return prefix.length > 0 && id.startsWith(prefix);
  });
}
