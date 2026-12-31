// === 4.6 AgentConfig ===

import type { AnthropicBeta } from '@anthropic-ai/sdk/resources/beta/beta.js';

import type { ModelTier, ThinkingMode, EffortLevel, LLMProvider, ModelProfile } from './models.js';
import type { ProviderKey } from './provider-registry.js';
import type { ToolEntry, EmittingStreamHandler } from './tools.js';
import type { TabQuestion, PromptUserFn, PromptTabsFn, PromptSecretFn, PromptMailConnectFn, ToolCallRecorder } from './agent.js';
import type { IMemory, MemoryScopeRef, LynoxContext } from './memory.js';
import type { IWorkerPool } from './worker.js';
import type { AutonomyLevel, CostGuardConfig } from './modes.js';
import type { SecretStoreLike, IsolationConfig, NetworkPolicy } from './security.js';
import type { CapabilityContract } from './capability-contract.js';
import type { ConversationGrants } from '../core/conversation-grants.js';

/**
 * Everything ONE session's abort may reach: its spawned children, its workflow-step
 * agents, and — because the scope is inherited at construction — their descendants.
 *
 * ⛔ WHY IT IS AN OBJECT THE OWNER SUPPLIES, rather than a registry each module keeps.
 * The two registries this replaces were module-level `Set<Agent>`s, so `Session.abort()`
 * aborted every spawned and every step agent IN THE PROCESS: a stop in one thread killed
 * another thread's fan-out, and in the worker loop it killed foreign TRIGGER runs — which
 * are then recorded `failed` and re-fire through the backoff, so the collateral STARTS
 * autonomous runs.
 *
 * ⛔ AND IT IS CARRIED BY THE AGENT, which is what makes it transitive without a walk: a
 * child is built from a config derived from its parent's, so a grandchild lands in the
 * set of the session that started the chain. A flat `Map<owner, Set<Agent>>` would need a
 * recursive sweep, and a stop that forgot to recurse would leave grandchildren running —
 * the failure the old code could not have, which is the one thing it had going for it.
 *
 * Structural (`{ abort(): void }`) rather than `Set<Agent>` so this file does not have to
 * import the implementation it configures. `Agent` satisfies it.
 */
export interface AbortScope {
  readonly members: Set<{ abort: () => void }>;
}

export interface AgentConfig {
  name:             string;
  /** The instance's configured language (`config.language`), from which the agent's
   *  confirmation dialogs take theirs (`noticeLanguage`) when the run has no page language
   *  (`runLanguage`, which comes first). */
  language?:        string | undefined;
  /** The page language of the run this agent works in (`IAgent.runLanguage`). Absent: none. */
  runLanguage?:     'de' | 'en' | undefined;
  model:            string;
  systemPrompt?:    string | undefined;
  tools?:           ToolEntry[] | undefined;
  thinking?:        ThinkingMode | undefined;
  effort?:          EffortLevel | undefined;
  maxTokens?:       number | undefined;
  memory?:          IMemory | undefined;
  // Emitting: the agent built from this config writes INTO this handler, so it
  // is an emit sink. A plain StreamHandler is still assignable here.
  onStream?:        EmittingStreamHandler | undefined;
  workerPool?:      IWorkerPool | undefined;
  promptUser?:      PromptUserFn | undefined;
  /** The question channel of `ask_user` alone (`Agent.askUserPrompt`): no consent gate reads it. */
  askUserPrompt?:   PromptUserFn | undefined;
  promptTabs?:      PromptTabsFn | undefined;
  promptSecret?:    PromptSecretFn | undefined;
  promptMailConnect?: PromptMailConnectFn | undefined;
  /** What the agent files with when nobody watches its run (`approval-filing.ts`). Read only
   *  when its autonomy is `autonomous`. */
  approvalFiling?: import('../core/approval-filing.js').ApprovalFilingContext | undefined;
  /**
   * The abort scope this agent belongs to. A spawned child or a workflow step inherits
   * its parent's, which is how a session's abort reaches a whole chain and nothing else.
   * Absent means "nobody's abort reaches this agent" — true for a headless run with no
   * session, and the honest state rather than a silent process-wide default.
   */
  abortScope?:      AbortScope | undefined;
  maxIterations?:      number | undefined;
  continuationPrompt?: string | undefined;
  excludeTools?:       string[] | undefined;
  /**
   * User-preferred maximum context window in tokens — clamps the agent's
   * effective context window to `min(model_native, user_pref)`. Sourced from
   * the LLM-Advanced UI (200k / 500k / 1M radios — `/app/settings/llm/advanced`,
   * canonical home after PRD-IA-V2 P3-PR-X). When undefined the agent uses the
   * model's native window. Plumbed through to spawned sub-agents + pipeline
   * child agents so a single user preference applies tree-wide.
   */
  maxContextWindowTokens?: number | undefined;
  /**
   * Native context window DECLARED for a custom/BYOK/self-host model whose id
   * is not in the capability registry (a named `ModelProfile.context_window`,
   * or the self-host `openai_context_window` config field). Wins over the
   * id-based 200k fallback so trimming + UI usage reflect the real window.
   * Undefined for managed/Anthropic where the registry already knows the size.
   * Plumbed to sub-agents like `maxContextWindowTokens`.
   */
  nativeContextWindow?: number | undefined;
  apiKey?:             string | undefined;
  apiBaseURL?:         string | undefined;
  provider?:           LLMProvider | undefined;
  gcpProjectId?:       string | undefined;
  gcpRegion?:          string | undefined;
  currentRunId?:       string | undefined;
  /**
   * Who started the turn this agent runs. A mandate's lock withholds tools at every place
   * `excludeTools` applies (PRD customer-granted-operator-access D1). Absent = the owner.
   * A spawned child carries its parent's.
   */
  principal?:          import('../core/request-principal.js').RequestPrincipal | undefined;
  /** Who this agent's writes are recorded as (`IAgent.writeAuthor`). Absent: unknown. */
  writeAuthor?:        string | null | undefined;
  /** Which send targets the owner named (`IAgent.ownerKnown`). Absent: none, every target is foreign. */
  ownerKnown?:         import('../core/owner-known-targets.js').OwnerKnownReader | undefined;
  /** Where a target this agent sends to comes from when the owner did not name it (`IAgent.sendOrigin`). */
  sendOrigin?:         import('../core/origin-notices.js').SendOrigin | undefined;
  /** The hosts the owner's stamp of this run's schedule, or of the workflow's steps this agent runs one of, showed (`IAgent.confirmedReadHosts`). Absent: none. */
  confirmedReadHosts?: ReadonlySet<string> | undefined;
  /** The run's record of its workflow's unrecorded origin (`RunTaint.unrecordedOrigin`): `holds` says whether the run still counts as after external content only for that, `withheld` records that a write was refused for it. Absent: never. */
  unrecordedOrigin?: { holds: () => boolean; withheld: () => void } | undefined;
  /** The language of the questions this agent asks in its own words. Absent: the engine's default. */
  noticeLanguage?:     import('../core/notice-language.js').NoticeLanguage | undefined;
  /** The thread's record that the conversation read content from outside (`IAgent.conversationLatch`). */
  conversationLatch?:  import('../core/conversation-latch.js').ConversationLatch | undefined;
  /** Told of every send this agent refused in a run nobody watches (`IAgent.onOriginRefused`). */
  onOriginRefused?:    ((refusal: import('../core/origin-notices.js').OriginRefusal) => void) | undefined;
  /**
   * A workflow step's own `fail_step` tool (runtime-adapter.ts, `createFailStepTool`), when this
   * agent runs a step. Matched by IDENTITY of this entry, never by its name: it passes the
   * mandate lock (it has no effect beyond ending its own step), it runs alone in the model
   * response that calls it (the other calls of that response are skipped, not run), and it is
   * not handed on to children (`getAvailableTools`). A different tool that happens to carry the
   * same name gets none of the three. Absent for every agent that is not a step agent.
   */
  stepFailTool?:       import('./tools.js').ToolEntry | undefined;
  /**
   * Sink for this agent's own tool calls — the ONE owner of tool-call
   * persistence. The agent calls it with the run id it is currently working
   * under, so a spawned child (which carries its OWN `currentRunId`) books onto
   * its own run instead of the parent's.
   *
   * This replaces a process-global `lynox:tool:end` subscriber per Session.
   * `node:diagnostics_channel` broadcasts to every subscriber in the process,
   * so N Sessions each saw all N Sessions' calls and each had to filter by
   * thread id to guess which were its own — a guess that could not be right for
   * a child, which shares its parent's thread by design. Injecting the sink
   * removes the guess: whoever makes the call already knows where it belongs.
   *
   * The channel itself stays, for diagnostics with no persistence role
   * (Bugsink breadcrumbs, the debug subscriber).
   */
  recordToolCall?:     ToolCallRecorder | undefined;
  /** The grants the conversation took data from (`ConversationGrants`). A sub-agent and a
   *  pipeline step get the root's object, so what they fetch is in the root's set. */
  conversationGrants?: ConversationGrants | undefined;
  /** True for a conversation's own agent (the Session's). Only its user turns and its resume
   *  add `unknown` to {@link conversationGrants}; a step or sub-agent turn is built from what
   *  the root already took in. */
  conversationRoot?: boolean | undefined;
  /** True when {@link onStream} adds each `turn_end` event's usage into the run's own usage,
   *  which the run's cost line and debit are priced from (the Session's handler does). A model
   *  call ended after its `turn_end` then books no estimate on top. Default false: a consumer
   *  that drops `turn_end` (a spawned child's stream) leaves that usage on no line. */
  turnEndUsageCounted?: boolean | undefined;
  /** What this agent does once its chat is contained, when it is built on the fast tier
   *  (`contained-tier-floor.ts`). Absent: nothing (another tier, or no store connected). */
  containedFloor?: import('../core/contained-tier-floor.js').ContainedFloor | undefined;
  /** Called once when the agent moved to its floor model, before that request is sent. */
  onContainedFloorRaised?: (() => void) | undefined;
  spawnDepth?:         number | undefined;
  briefing?:           string | undefined;
  /** The `<secrets>` listing of the vault, given with the briefing but only to an owner's turn:
   *  the principal is per run, and a mandate reaches no owner secret by name (`agent.ts`). */
  secretsBriefing?:    string | undefined;
  /** The blocks the engine wrapped while it built {@link briefing} (`collectOwnBlocks`), so the
   *  briefing's scan does not read their closers as a boundary escape. */
  briefingOwnBlocks?:  readonly string[] | undefined;
  autonomy?:           AutonomyLevel | undefined;
  /**
   * Capability contract authorising headless outbound writes, carried to the `isDangerous`
   * enforcement point beside `autonomy`. It grants a write only when the engine marked it as
   * accepted by a person (`tools/contract-proof.ts`); a contract built or copied by the caller
   * grants none, whatever its `origin` says. `undefined` = the safe autonomous-deny default.
   */
  capabilityContract?: CapabilityContract | undefined;
  /** Knowledge context for system prompt. Truthy string = inject as Block 2. Falsy/undefined = no memory block. */
  knowledgeContext?:   string | undefined;
  /** Durable Knowledge Substrate (DK.1): the pre-rendered always-loaded blocks
   *  (profile + playbook + derived focus) for this turn. Truthy = render fenced on the
   *  ephemeral uncached tail; falsy/undefined = no block. Set by Session when
   *  `durable_memory_enabled` is on (mirrors {@link knowledgeContext}). */
  memoryBlocks?:       string | undefined;
  /** DK.1: when true, the legacy end-of-turn memory extraction is stood down (the
   *  substrate captures via the `remember` tool instead). Default/undefined = off =
   *  byte-identical legacy extraction. */
  durableMemoryEnabled?: boolean | undefined;
  secretStore?:        SecretStoreLike | undefined;
  userId?:             string | undefined;
  activeScopes?:       MemoryScopeRef[] | undefined;
  isolation?:          IsolationConfig | undefined;
  /** Per-agent cost guard config. Used by spawned agents to enforce budget limits. */
  costGuard?:          CostGuardConfig | undefined;
  /** Changeset manager for backup-before-write mode: writes are saved before and recorded after. */
  changesetManager?:   ChangesetManagerLike | undefined;
  /** Set by whoever shows `changesetManager`'s review to the user after the run (the Session).
   *  Only then do write_file/edit_file skip the danger check and the permission prompt. An agent
   *  that writes into a review it does not show (a sub-agent, a workflow step) leaves it unset
   *  and is checked and asked as without a review. */
  changesetReviewedAfterRun?: boolean | undefined;
  /** Shared tool context — replaces closure-based module-level setters. */
  toolContext?:        import('../core/tool-context.js').ToolContext | undefined;
  /** Model ID for OpenAI-compatible providers (e.g. 'mistral-large-2512'). Used with provider: 'openai'. */
  openaiModelId?:      string | undefined;
  /**
   * The client was built from a model PROFILE, which pins endpoint and model as one
   * pair. The agent's own helper calls (follow-up chips, the capture fallback) then
   * run on that pair (`client` + `model`) instead of sending the tier's `fast` id to
   * the profile's endpoint, which serves only the profile's model.
   */
  modelPinnedByProfile?: boolean | undefined;
  /** Auth mode for OpenAI provider. 'google-vertex' uses GOOGLE_APPLICATION_CREDENTIALS to generate OAuth tokens. */
  openaiAuth?:         'static' | 'google-vertex' | undefined;
  /** IANA timezone (e.g. 'Europe/Zurich') for the human user. Threaded through the per-turn `[Now: …]` marker so the model presents scheduled times in the user's wallclock, not UTC. */
  userTimezone?:       string | undefined;
  /**
   * Session-scoped counters (http_request count, write_file bytes). When the
   * Session creates its main Agent it allocates one object and passes the
   * same reference into every spawned sub-agent so the conversation
   * accumulates a single budget. Defaults to a fresh zero-counter object —
   * useful for ad-hoc agent construction outside a Session, less useful in
   * production where the Session should own the budget.
   */
  sessionCounters?:    import('./agent.js').SessionCounters | undefined;
  /**
   * Per-conversation blob store for large tool results evicted at the last
   * compaction (Phase 2 Context Hygiene). The Session allocates one and
   * threads the same reference into the main Agent + every sub-agent so the
   * `recall_tool_result` tool resolves handles regardless of which agent
   * issues the call. Undefined for ad-hoc Agents built outside a Session.
   */
  toolResultBlobStore?: import('../core/tool-result-blob-store.js').ToolResultBlobStore | undefined;
  /** The conversation's search results; the session and a spawning parent pass theirs. */
  searchResultAddresses?: import('../core/search-result-addresses.js').SearchResultAddresses | undefined;
  /** The files the conversation's create calls made; the session and a spawning parent pass theirs. */
  createdDocuments?: import('../core/created-documents.js').CreatedDocuments | undefined;
  /** The hosts the owner allowed for further reads per chat (`ReadHostYes`); the session passes its own. */
  readHostYes?: import('../core/read-host-yes.js').ReadHostYes | undefined;
  /** The hosts of saved connections the owner allowed for further reads per chat (`ConnectionHostYes`); the session passes its own. */
  connectionHostYes?: import('../core/connection-host-yes.js').ConnectionHostYes | undefined;
  /** The conversation's allowed link targets (`AllowedTargets`); the session and a spawning parent pass theirs. */
  allowedTargets?: import('../core/allowed-targets.js').AllowedTargets | undefined;
  /**
   * Eager-persist hook fired at every stable point in the agent loop (after
   * assistant message, after tool_results). Lets the Session checkpoint
   * messages to the ThreadStore mid-run so a container-restart or OOM kill
   * during a long run doesn't lose the in-memory message buffer. Without
   * this, persistence happened only at end-of-run — if the process died
   * mid-loop, all turns since the last completed run were unrecoverable
   * (2026-05-18 staging QA finding from our own production instance).
   *
   * Fire-and-forget — the hook should never throw or block the loop. Implementer
   * is responsible for its own error handling.
   */
  onMessageCheckpoint?: (() => void | Promise<void>) | undefined;
  /**
   * Extended debug capture (operator surface). When set, the Agent builds a REDACTED
   * per-turn {@link import('../core/wire-capture.js').WireSnapshot} at the outbound
   * seam and emits it here so the Session can persist it to `history.db`
   * (RunHistory.insertWireSnapshot) for the debug export. The callback's PRESENCE is
   * the gate — the Session passes it only when the owner-consent `debug_wire_capture`
   * setting is on, so on a normal turn this is undefined and the whole capture block
   * is skipped. Fire-and-forget: the hook must never throw or block the loop (the
   * Agent wraps the call, and a persist failure must not affect a real turn).
   */
  onWireSnapshot?: ((snapshot: import('../core/wire-capture.js').WireSnapshot) => void) | undefined;
  /**
   * H-024 shadow mode: per-conversation `ToolCallTracker` for anomaly
   * observability. The Session owns one instance so the rolling 20-call
   * window survives Agent recreation (setModel / setEffort / _recreateAgent).
   * When set, the agent records each successful tool dispatch + calls
   * `checkAnomaly()` for channel-side-effect publishing — return value
   * intentionally discarded (shadow mode does NOT block dispatch or surface
   * a warning to the user).
   */
  toolCallTracker?: import('../core/output-guard.js').ToolCallTracker | undefined;
}

/** Minimal interface to avoid circular deps between agent and changeset module */
export interface ChangesetManagerLike {
  readonly active: boolean;
  /** `false` when nothing could be saved because the workspace could not be reached: then do not
   *  write. Any other result (also none) lets the write go ahead. */
  backupBeforeWrite(filePath: string): boolean | void;
  /** Whether the last `backupBeforeWrite` returned `false` because the file is too large to save. */
  readonly refusedTooLarge?: boolean;
  /** After a write returned: which file the run left at the path. A manager without it records
   *  nothing, and its rollback decides alone. */
  recordWritten?(filePath: string): void;
  /** Whether nothing is backed up yet. A manager without it counts as holding something. */
  isEmpty?(): boolean;
}

/** The run's review as the built-in tools that write reach it (`IAgent.changeset`). */
export interface ChangesetWriter {
  readonly active: true;
  /** False when nothing could be saved: then do not write. */
  backupBeforeWrite(filePath: string): boolean;
  /** Whether the last `backupBeforeWrite` returned false because the file is too large to save. */
  readonly refusedTooLarge: boolean;
  /** After a write returned: which file the run left at the path. */
  recordWritten(filePath: string): void;
  /** Whether nothing is backed up yet. */
  isEmpty(): boolean;
}

/** Max chars of a single tool result before the agent cuts it to its start (`max_tool_result_chars`). */
export const DEFAULT_MAX_TOOL_RESULT_CHARS = 80_000;

// === 4.7 Beta Headers ===

/** Beta flags used by lynox. Vertex AI + Anthropic Direct both support extended cache TTL. */
export const LYNOX_BETAS: AnthropicBeta[] = [
  'token-efficient-tools-2025-02-19',
  'extended-cache-ttl-2025-04-11',
];

/** Return the beta flags appropriate for the given LLM provider. */
export function getBetasForProvider(provider: LLMProvider): AnthropicBeta[] {
  if (provider === 'custom' || provider === 'openai') return [];
  return [...LYNOX_BETAS];
}

// === Additional types for stubs ===

export interface SpawnSpec {
  name:             string;
  task:             string;
  system_prompt?:   string | undefined;
  model?:           ModelTier | undefined;
  thinking?:        ThinkingMode | undefined;
  effort?:          EffortLevel | undefined;
  max_tokens?:      number | undefined;
  tools?:           string[] | undefined;
  max_turns?:       number | undefined;
  max_budget_usd?:  number | undefined;
  role?:            string | undefined;
  context?:         string | undefined;
  isolated_memory?: boolean | undefined;
  isolation?:        IsolationConfig | undefined;
  /** Named model profile for non-Claude provider (e.g. 'mistral-eu', 'gemini-research'). */
  profile?:         string | undefined;
  /**
   * Vault keys this child may resolve. Omitted = the keys this spawn order
   * itself names, and nothing else. `'all'` is grantable only by an agent that
   * holds the full vault — see `core/secret-scope.ts`.
   */
  secret_scope?:    readonly string[] | 'all' | undefined;
}

export interface LynoxConfig {
  model?:          ModelTier | undefined;
  systemPrompt?:   string | undefined;
  thinking?:       ThinkingMode | undefined;
  effort?:         EffortLevel | undefined;
  maxTokens?:      number | undefined;
  memory?:         boolean | undefined;
  promptUser?:     ((question: string, options?: string[]) => Promise<string>) | undefined;
  promptTabs?:     ((questions: TabQuestion[]) => Promise<string[]>) | undefined;
  promptSecret?:   PromptSecretFn | undefined;
  context?:        LynoxContext | undefined;
  /** Default response language (e.g. 'de', 'en'). */
  language?:       string | undefined;
}

// === User Config ===

/** One tier's provider+model assignment in a hybrid Tier-Set. */
export interface TierSlot {
  /** Provider key — a registry id (incl. the first-class 'mistral'). */
  provider: ProviderKey;
  /** Concrete model id to send for this tier. */
  model_id: string;
  /** Per-slot API key. Self-host/BYOK only; managed ignores it (CP supplies keys). */
  api_key?: string | undefined;
  /** Per-slot API base URL (e.g. an OpenAI-compatible endpoint). */
  api_base_url?: string | undefined;
}

/**
 * Per-tier provider+model assignment for hybrid routing. Partial — a tier with
 * no slot falls back to the base `provider`. Only consulted when
 * `routing_mode === 'hybrid'`.
 */
export type TierSet = Partial<Record<ModelTier, TierSlot>>;

/**
 * Runtime guard for a {@link TierSlot} — checks the required fields a downstream
 * resolver dereferences (`provider`, `model_id`). Used at the untrusted
 * `LYNOX_TIER_SET_JSON` env boundary so a malformed slot is dropped rather than
 * reaching client construction as `Bearer undefined`.
 */
export function isTierSlot(value: unknown): value is TierSlot {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['provider'] === 'string' && v['provider'].length > 0 &&
    typeof v['model_id'] === 'string' && v['model_id'].length > 0
  );
}

export interface LynoxUserConfig {
  api_key?: string | undefined;
  api_base_url?: string | undefined;
  /** LLM provider: 'anthropic' (default), 'vertex' (GCP), 'custom' (proxy), or 'openai' (Mistral/Gemini). */
  provider?: LLMProvider | undefined;
  /**
   * Saved Custom-provider endpoints (LiteLLM-friendly). Each entry is a
   * bookmark — clicking "Use" in the UI swaps `api_base_url` to its url.
   * Pure UI state; the engine still reads `api_base_url` as before.
   */
  custom_endpoints?: ReadonlyArray<{ id: string; name: string; base_url: string }> | undefined;
  /**
   * Server-persisted disclosure acceptances for non-allowlisted custom
   * endpoints (host + ISO timestamp). Written by PUT /api/config when the
   * controller-responsibility gate accepts a custom endpoint; the engine's
   * reload/boot allowlist gate honours a host listed here (a durable record
   * of a prior explicit acceptance) so a saved custom endpoint reloads
   * cleanly. Replaces the old per-tab sessionStorage flag.
   */
  accepted_custom_endpoints?: ReadonlyArray<{ host: string; accepted_at: string }> | undefined;
  /** GCP project ID for Vertex AI provider. */
  gcp_project_id?: string | undefined;
  /** GCP region for Vertex AI (e.g. 'europe-west4', 'us-east5'). */
  gcp_region?: string | undefined;
  default_tier?: ModelTier | undefined;
  /** Maximum allowed model tier — the cost ceiling. Requests for a higher tier (pipeline steps, run-options) are clamped via `clampTier`. Post-D8 this is the sole tier cap (the budget caps spend); the CP-key tiers set `'deep'`. */
  max_tier?: ModelTier | undefined;
  /**
   * Operator/CP model blocklist: model-id PREFIXES (e.g. `claude-opus-`) the
   * engine refuses to run, matched case-insensitively (`isBlockedModelId`).
   * Orthogonal to `max_tier` (a cost band): this locks specific models. Like
   * `max_tier`, the env form (`LYNOX_BLOCKED_MODEL_IDS`, comma-separated) WINS
   * over config.json — it is a lock, not a seed. Empty/unset = nothing blocked
   * (byte-identical default path).
   */
  blocked_model_ids?: string[] | undefined;
  /**
   * Account-level plan tier, independent of LLM model tier. Post-D8
   * (2026-06) it NO LONGER gates model/tier selection — `applyTierGate`
   * (roles.ts) is a pass-through, so the `max_tier` clamp + the budget are
   * the only caps; every account can reach any allowed-provider model.
   * Retained as a vestigial capability label (the param is still threaded
   * for caller stability / forward-compat). Defaults to `'standard'`; set to
   * `'pro'` on Managed-Pro via env `LYNOX_ACCOUNT_TIER=pro` or config.
   */
  account_tier?: 'standard' | 'pro' | undefined;
  /**
   * Model routing mode. 'standard' (default) = one `provider` for all tiers.
   * 'hybrid' = each tier may use a different provider+model via `tier_set`.
   * A distinct axis from the legacy `llm_mode` (a retiring residency axis).
   */
  routing_mode?: 'standard' | 'hybrid' | undefined;
  /**
   * Hybrid Tier-Set: per-tier {provider, model_id, api_key?, api_base_url?}.
   * Only consulted when `routing_mode === 'hybrid'`; an unset tier falls back to
   * the base `provider`.
   */
  tier_set?: TierSet | undefined;
  /**
   * Named hybrid strategy (`model-presets.md`). Config-sugar: materializes to
   * `{routing_mode:'hybrid', tier_set}` from the shared `TIER_PRESETS` SoT at
   * config-load (the `loadConfig` expander), before the env `tier_set` block (so
   * an env slot still wins per-slot) and before managed hardening. NOT in
   * PROJECT_SAFE_KEYS — a project/agents_dir-settable preset would be a
   * standard→hybrid + reroute escalation.
   */
  tier_preset?: string | undefined;
  /**
   * Whether the control plane supplies the LLM key (config mirror of
   * `cpSuppliesLLMKey` / billing-tier). Set from `LYNOX_BILLING_TIER`; the
   * managed tier_set allowlist (PR-3b) is gated on this.
   */
  cp_supplied?: boolean | undefined;
  thinking_mode?: 'adaptive' | 'disabled' | undefined;
  effort_level?: EffortLevel | undefined;
  /**
   * Which concrete Sonnet the `balanced` tier resolves to (opt-in Sonnet
   * variant selection). One of the served Sonnet ids — `'claude-sonnet-4-6'`
   * (default when unset), `'claude-sonnet-5'` or `'claude-sonnet-5-5'`. An
   * unrecognised value falls back safely to Sonnet 4.6 at
   * `resolveBalancedModel`. Loaded from config,
   * project config, or the `LYNOX_BALANCED_MODEL` env var.
   */
  balanced_model?: string | undefined;
  max_session_cost_usd?: number | undefined;
  /** Policy ceiling on workflow steps (overrides the MAX_STEPS=20 default). A
   *  tenant running large bulk workflows (e.g. a 2000-contact triage needing
   *  >20 batch steps) raises this so the workflow isn't rejected at validation.
   *  Enforced on the run paths in pipeline.ts via maxStepsFor, and in the
   *  runner on each nested pipeline list; the manifest
   *  schema keeps an absolute 1000-step sanity ceiling regardless. */
  max_workflow_steps?: number | undefined;
  /** Max chat runs executing concurrently across all threads (Tier-2 run
   *  executor). Bounds LLM-cost blast + run-buffer memory from many parallel
   *  headless runs. A fresh dispatch past this is refused with HTTP 429
   *  (`run_queue_full`). Defaults to 5. */
  max_concurrent_runs?: number | undefined;
  embedding_provider?: 'onnx' | 'local' | undefined;
  plugins?: Record<string, boolean> | undefined;
  agents_dir?: string | undefined;
  manifests_dir?: string | undefined;
  user_id?: string | undefined;
  display_name?: string | undefined;
  /** Default response language (e.g. 'de', 'en'). Overridden by user's language in conversation. */
  language?: string | undefined;
  organization_id?: string | undefined;
  client_id?: string | undefined;
  /** Enable changeset review mode: backup files before write, review post-run. Default: true for single-task CLI runs. */
  changeset_review?: boolean | undefined;
  /** Enable Haiku auto-classification for memory scope selection. Default: true when >1 scope active. */
  memory_auto_scope?: boolean | undefined;
  /** Show auto-greeting on session start (web UI / HTTP API). Default: true */
  greeting?: boolean | undefined;
  /** Managed hosting: when an escalation (a scheduled workflow failed, or a watch found
   *  something) reaches nobody, the control plane mails the owner from a lynox sender, with a
   *  fixed text and nothing from the run. Default: true. Only the owner can change it
   *  (`PUT /api/config` is owner-only). No effect on self-host, which has no control plane. */
  escalation_mail?: boolean | undefined;
  /** Deprecated 2026-05-24 — Tavily backend retired. Field retained as
   *  `string | undefined` for migration-import compatibility with older
   *  config.json snapshots; the engine no longer reads it. */
  search_api_key?: string | undefined;
  /** Deprecated 2026-05-24 — Tavily backend retired. Only `'searxng'` is
   *  meaningful; left in place for migration compatibility. */
  search_provider?: 'searxng' | undefined;
  /** SearXNG instance URL (e.g. http://localhost:8888). Default web search provider when configured. */
  searxng_url?: string | undefined;
  /** Google OAuth client ID (from GCP Console) */
  google_client_id?: string | undefined;
  /** Google OAuth client secret (from GCP Console) */
  google_client_secret?: string | undefined;
  /** Maximum daily spending cap (USD). Enforced across sessions via run history. */
  max_daily_cost_usd?: number | undefined;
  /** Maximum monthly spending cap (USD). Enforced across sessions via run history. */
  max_monthly_cost_usd?: number | undefined;
  /**
   * Preferred maximum context-window size in tokens. UI options: 200_000
   * (Standard), 500_000 (Extended), 1_000_000 (Maximum). The agent clamps
   * its message-history trim window to this hint when the underlying model
   * supports a larger native window than the user wants to pay for. Default:
   * provider/model's native context window (see types/models.ts).
   */
  max_context_window_tokens?: number | undefined;
  /**
   * L1 cost-aware compaction (PRD engine-context-cost). Absolute carried-token
   * budget at which compaction is OFFERED (auto-compaction at budget × 1.125);
   * the trigger fires on `min(this, % of the context window)`, so on a large
   * (e.g. 1M) window a thread compacts at this budget instead of ~800K —
   * bounding the cache-read floor that dominates heavy-thread cost. CP-tuned
   * (not in the managed-user allowlist). Default: 150_000 (`DEFAULT_COMPACTION_TOKEN_BUDGET`).
   */
  compaction_token_budget?: number | undefined;
  /**
   * Model tier the compaction SUMMARIZER run resolves against — independent of
   * the live session's own tier (`resolveTierModel`, provider-agnostic: Haiku
   * on Anthropic, the small Mistral model under BYOK/hybrid). The summary is
   * one internal, tools-suppressed turn per compaction; running it on a cheap
   * tier instead of the session's real (often `deep`/`balanced`) tier cuts its
   * cost roughly 4x with no accuracy requirement beyond faithfully condensing
   * the transcript. CP-tunable (not in the managed-user allowlist, mirrors
   * `compaction_token_budget`). Default: `'fast'`.
   */
  compaction_model?: ModelTier | undefined;
  /** Max HTTP requests per hour (across sessions). */
  max_http_requests_per_hour?: number | undefined;
  /** Max HTTP requests per day (across sessions). */
  max_http_requests_per_day?: number | undefined;
  /** Max mail sends per hour, per tool (mail_send / mail_reply). Default 50. */
  max_mail_sends_per_hour?: number | undefined;
  /** Max mail sends per day, per tool (mail_send / mail_reply). Default 200. */
  max_mail_sends_per_day?: number | undefined;
  /** Per-recipient dedup window in seconds — same (recipients, subject) within this window is rejected. Default 60. */
  mail_dedup_window_sec?: number | undefined;
  /** Enable automatic memory extraction from responses. Default: true */
  memory_extraction?: boolean | undefined;
  /** Memory temporal decay half-life in days. Default: 90 */
  memory_half_life_days?: number | undefined;
  /** Pipeline step context truncation limit in chars. Default: 16000 */
  pipeline_context_limit?: number | undefined;
  /** Pipeline step result truncation limit in bytes. Default: 51200 */
  pipeline_step_result_limit?: number | undefined;
  /** Per-pipeline-run interactive prompt budget (ask_user / ask_secret). Default: 5, at most 10. */
  pipeline_prompt_budget?: number | undefined;
  /** Memory extraction input truncation limit in chars. Default: 16000 */
  memory_extraction_limit?: number | undefined;
  /** HTTP response body size limit in bytes. Default: 100000 */
  http_response_limit?: number | undefined;
  /**
   * Extract large `text/html` responses to text (title, meta/OG tags, headings,
   * visible text) instead of returning raw markup. Default: true. Set false when
   * you need the markup itself — scraping attributes, inspecting a page's HTML.
   */
  http_html_extract?: boolean | undefined;
  /** Max chars for a single tool result before truncation. Default: 80000 */
  max_tool_result_chars?: number | undefined;
  /**
   * Phase 2 Context Hygiene: minimum tool-result payload size in chars for
   * eviction into the recall blob store at compaction. A result above this
   * size is preserved (recallable via `recall_tool_result`) instead of being
   * lost when `compact()` resets the message history. Default: 4096.
   */
  tool_result_blob_threshold_chars?: number | undefined;
  /**
   * Context-cost Slice 0: when true, the agent appends one per-turn context
   * composition snapshot to `~/.lynox/context-cost.jsonl` (best-effort). Gives
   * ground-truth context breakdown for the cost-cut investigation without a
   * thread export (which is rendered display text, not the billed context).
   * Default: false — zero overhead when unset.
   */
  context_cost_log?: boolean | undefined;
  /**
   * Memory Foundation Wave 0 — retrieval shadow mode. When true, each retrieve()
   * appends one JSONL record per call to `~/.lynox/retrieval-shadow.jsonl` (the raw
   * cosine, tier, subject and would-pass verdict of every scored candidate) so an
   * operator can measure the per-tier admission distribution on the real corpus and
   * pick the Wave-2 FLOOR from data, never a guess. Filters NOTHING — pure
   * telemetry. Ships WITH Wave 0 because Wave 0 widens admission, so the floor must
   * be measured on the corpus customers actually generate. The sink records
   * threadId/subjectId in plaintext (per-container, outside backups/export): bound
   * its retention before enabling fleet-wide on customer data. Default: false — zero
   * overhead when unset.
   */
  retrieval_shadow_log?: boolean | undefined;
  /** Enable Knowledge Graph for entity-aware memory. Default: true */
  knowledge_graph_enabled?: boolean | undefined;
  /**
   * Foundation Rework v2 (S1b): mirror the agent's knowledge extraction into the
   * engine.db subject-graph (subjects + relationships + cooccurrences + a memory
   * provenance stub) ADDITIVELY, alongside the legacy agent-memory.db writes.
   * Default: false — prod stays legacy-only until the S2 data migration flips it.
   * Staging/local set `true` to populate + verify the new graph in place. The
   * legacy stores remain the read/retrieval authority through S1 regardless.
   * Requires `knowledge_graph_enabled` (the mirror feeds off KG extraction): on a
   * KG-disabled tenant, or one with no embedding provider, this flag is inert.
   */
  subject_graph_enabled?: boolean | undefined;
  /**
   * Anthropic-direct only: defer heavy/long-tail tool schemas via the tool-search
   * tool so the cached prefix shrinks. Default off; per-tenant flip like
   * subject_graph_enabled.
   */
  lazy_tools_enabled?: boolean | undefined;
  /**
   * Foundation Rework v2 (S5b): re-point the memory RECALL reads (vector search +
   * graph-expand + the no-query recency list) from the legacy agent-memory.db onto
   * the engine.db subject-graph `memories`. Default: false — recall stays on the
   * legacy store until a per-tenant cutover. CO-GATED on `subject_graph_enabled`:
   * engine.db `memories` is only populated (dual-write + the s5-backfill) when the
   * mirror is on, so recall over an unpopulated store would under-return — the read
   * path treats this flag as inert unless `subject_graph_enabled` is also true. The
   * legacy store stays the WRITE authority (dual-write) through S5b'; a failed
   * engine.db read falls back to legacy per-read, so flipping this can never fail a
   * recall. Requires the s5-backfill to have run on the tenant first.
   */
  memory_graph_reads?: boolean | undefined;
  /**
   * Memory Foundation Wave 0 — the self-reinforcement "emergency stop". When true,
   * retrieval scoring drops the `confMult`/`confirmDecay` terms (the laundered
   * retrieval-tally that gated admission), stops rendering `confidence=` into the
   * `<fact>` the model reads, and stops every confirmation-count WRITE (the
   * auto-confirm-on-success loop, the write-time dedup confirm, and consolidation's
   * confirmation transfer). Zero rows are mutated — the columns go inert, not
   * corrected. Default: false — a tenant stays on the legacy scoring/write path
   * until a per-tenant flip. Both scoring branches are retained until the flag is
   * soaked fleet-wide (dual-scorer sunset: 2026-08-31).
   */
  memory_scoring_v2?: boolean | undefined;
  /**
   * Memory Foundation Wave 2 — the write-trust gate. When true, a strictly-lower-trust
   * write can no longer retire a higher-trust memory: a contradiction demotes
   * `superseded → coexist`, consolidation's keeper-sort is tier-first, both retire
   * primitives backstop-refuse a downgrade, and a higher-trust re-assert of a near-dup
   * RAISES the stored fact (supersede-not-mutate). Default false → the write path is
   * byte-identical. The would-be decision is measured independently under
   * `retrieval_shadow_log` (shadow-first). Per-tenant flip (a canary instance first);
   * intentionally NOT in PROJECT_SAFE_KEYS (operator-only, never agent-settable).
   */
  memory_write_trust_gate?: boolean | undefined;
  /**
   * Durable Knowledge Substrate (DK.1). When true, the memory pillar is rebuilt as
   * a user-owned substrate: agent-authored `memory_blocks` (profile/playbook) + an
   * archival `knowledge_entries` store, captured via the `remember` tool (direct
   * insert, decoupled from the extraction minting channel) and surfaced through a
   * per-turn derived `focus` block on the ephemeral uncached tail. Replaces the six
   * legacy `memory_*` tools with `remember`/`recall`/`memory_block_edit`, kills the
   * per-turn `knowledgeLayer.retrieve` default-injection, and stands down the
   * end-of-turn extraction. Default false → BYTE-IDENTICAL (legacy extraction +
   * injection + `memory_*` tools; the v9 tables exist but are never read/written on
   * the hot path). Operator-only per-tenant flip (a canary instance first); intentionally
   * NOT in PROJECT_SAFE_KEYS — never agent-settable.
   */
  durable_memory_enabled?: boolean | undefined;
  /**
   * Calendar reading from a subscribed ICS feed (`calendar_read`). When false the tool is not
   * registered at all — the agent's decision space is byte-identical to a build without it,
   * which also means it costs nothing in the always-on prefix.
   *
   * Ships OFF so a production tenant can be switched back without a release: a calendar feed
   * is externally authored, endlessly varied, and only a real one proves the read is right.
   * Operator-only per-tenant flip; intentionally NOT in PROJECT_SAFE_KEYS — an agent-settable
   * flag would let injected content switch on a tool that reads external text into context.
   */
  calendar_enabled?: boolean | undefined;
  /**
   * Keyword lists from a connected store's catalog (`keyword_card_propose`). When false the tool
   * is not registered: decision space and always-on prefix byte-identical to a build without it.
   * Ships OFF until approving a card works end to end. Operator-only; intentionally NOT in
   * PROJECT_SAFE_KEYS — an agent-settable flag would let injected content switch on a tool that
   * reads a store's catalog.
   */
  keyword_cards_enabled?: boolean | undefined;
  /**
   * Bulk runs (`bulk_plan`, `bulk_status`; PRD bulk-changes-reversible). When false the
   * tools are not registered — decision space and always-on prefix byte-identical to a
   * build without them. Ships OFF while only the dry run exists: an agent offered a tool
   * whose runs can never be applied would promise the user something the build cannot do.
   * Operator-only, and intentionally NOT in PROJECT_SAFE_KEYS. config.json only for now:
   * an env bridge is a wire-contract entry (`src/contract/env-registry.ts`), which belongs
   * with the slice that makes the flag worth turning on.
   */
  bulk_runs_enabled?: boolean | undefined;
  /**
   * Extended debug capture (operator surface). When true, the engine persists a
   * REDACTED per-turn {@link import('../core/wire-capture.js').WireSnapshot} — the
   * fully-assembled outbound request (system-prompt hash, the FULL last user message
   * incl. the ephemeral tail with the `<secrets>` catalog scrubbed, the offered tool
   * names/count, tool_choice/temperature/max_tokens) — to `history.db`, and the debug
   * chat export bundles it per run. Surfaces "what the model actually SAW" so a
   * behaves-differently-than-expected report becomes a read, not an instrumentation
   * dig (see pro `docs/internal/prd/extended-debug-capture.md`). Snapshots are kept
   * for `WIRE_CAPTURE_RETENTION_MS`; the engine prunes them at boot and hourly. Default false =
   * capture off, byte-identical hot path. THIS is the owner-consent gate for the
   * operator path (the DEV file-sink of Step 1 is a separate, DEV-only switch).
   * Owner-scoped, per-instance: the instance owner can write it with consent (it is
   * in MANAGED_USER_WRITABLE_CONFIG, same class as `bugsink_enabled`), and the CP can
   * pin it per-tenant via `LYNOX_DEBUG_WIRE_CAPTURE`, which OVERRIDES the on-disk value
   * at load. Intentionally NOT in PROJECT_SAFE_KEYS — never agent-settable (an injected
   * agent must not be able to turn on content capture).
   */
  debug_wire_capture?: boolean | undefined;
  /** Embedding model for ONNX provider. Default: 'multilingual-e5-small' */
  embedding_model?: 'all-minilm-l6-v2' | 'multilingual-e5-small' | 'bge-m3' | undefined;
  /** Google OAuth scopes to request. Defaults to read-only. Add write scopes as needed. */
  google_oauth_scopes?: string[] | undefined;
  /** Block plain HTTP requests (except localhost). Default: false */
  enforce_https?: boolean | undefined;
  /**
   * Outbound egress policy for the agent's GENERAL-PURPOSE network tools —
   * `http_request`, the `api_setup` probe, and `web_research` (both the search
   * query AND the page/content fetch) — AND for the connected-integration
   * surface: every authenticated Google Workspace call made on behalf of your
   * grant, plus a managed instance's calls to its own control plane. Default
   * 'allow-all' = today's behaviour, unchanged. 'deny-all' = none of them can
   * reach the network. 'allow-list' = they may reach ONLY the hosts in
   * `network_allowed_hosts`.
   *
   * 'guarded' = surface-aware lockdown: the full-control surfaces (`http_request`
   * any method, `api_setup fetch_token`) may reach ONLY baseline vetted hosts ∪
   * the `network_allowed_hosts` operator floor ∪ the hosts a connected api_profile
   * was human-accepted for (`custom_endpoint_ack`); the discovery surfaces
   * (`web_research` read/search, `api_setup` bootstrap) stay open (still SSRF- and
   * enforce_https-gated); and a connected integration reaches ONLY its own
   * provider's fixed host set ∪ the operator floor — never the vetted baseline,
   * which is a data-processing-agreement list, and never another integration's
   * hosts. Blocks credential-free active egress to off-baseline hosts a
   * prompt-injected agent could steer, without breaking "connect any API" and
   * without taking away an integration the user connected themselves.
   *
   * SCOPE — this is NOT a full process air-gap, and the scope WIDENED: Google
   * Workspace and the Drive backup upload used to be outside it and are now
   * inside. It does NOT gate: the LLM provider call (separate client), push
   * notifications, error reporting, IMAP/SMTP mail, voice transcribe/TTS, or
   * a shell command outside sidecar mode (in sidecar mode with the egress
   * proxy, a shell command reaches only what src/shell-sidecar/egress.ts
   * registers: under allow-all and no policy every host, until a tool round
   * starts after the conversation took in foreign content; then, and under
   * guarded, exact host names this policy names plus hosts the owner typed,
   * and under guarded before that round a connected API's host;
   * under allow-list the list; under deny-all none) — each is its own
   * separately-configured egress surface. A cross-integration air-gap is a separate control.
   *
   * ⚠ What that costs you if you have already set 'deny-all': a connected
   * Google account stops working, INCLUDING Gmail read/send over OAuth, which
   * an earlier version of this comment named as out of scope. Under
   * 'deny-all' there is no lever — switch to 'guarded', which admits a
   * connected integration to its own provider while still gating the surfaces a
   * prompt-injected agent can aim.
   *
   * Under 'allow-list' you restore it by listing the Google API hosts — AND, on
   * a lynox-hosted instance, the control plane's own hostname. 'allow-list' is
   * uniform across surfaces: it consults only this list, never an integration's
   * own host set. A hosted instance refreshes its Google token through the
   * control plane rather than through Google, so a list carrying only the
   * Google hosts works until the access token expires and then stops, with a
   * network-policy error rather than an auth one. The refresh fails before the
   * response is read, so the grant is not touched.
   *
   * The allow-list is AUTHORITATIVE: it is NOT auto-extended by configured API
   * profiles, because `api_setup` is agent-callable and auto-trusting profile
   * hosts would let the agent self-authorise egress and defeat the gate. An
   * operator who opts into allow-list lists the hosts they want reachable.
   *
   * Operator/CP security control — deliberately NOT in
   * `MANAGED_USER_WRITABLE_CONFIG` and not agent-writable (a tenant/agent must
   * not be able to widen its own egress).
   */
  network_policy?: NetworkPolicy | undefined;
  /**
   * Hosts reachable when `network_policy` is 'allow-list'. Exact hostnames plus
   * `*.example.com` wildcards (matches the apex + any subdomain). Ignored for
   * 'allow-all'/'deny-all'. See `applyNetworkPolicy` in tool-context.ts.
   */
  network_allowed_hosts?: string[] | undefined;
  /** Bugsink DSN for opt-in error reporting. No data sent unless configured. */
  bugsink_dsn?: string | undefined;
  /** Toggle for the error-reporting pipe. Default true when DSN is set. */
  bugsink_enabled?: boolean | undefined;
  /** Tool names disabled by the user in Settings. Hidden from the agent at session start (server-side enforcement). */
  disabled_tools?: string[] | undefined;
  /** Directory for backup storage. Default: ~/.lynox/backups */
  backup_dir?: string | undefined;
  /** Read by nothing. The backup plan is the trigger the Backups page writes (`backup-schedule.ts`);
   *  the key stays only so a config file that still carries it loads. */
  backup_schedule?: string | undefined;
  /** Days to retain old backups. Default: 30. Set 0 to disable auto-deletion. */
  backup_retention_days?: number | undefined;
  /** Encrypt backups with vault key. Default: true when LYNOX_VAULT_KEY is set. */
  backup_encrypt?: boolean | undefined;
  /** Upload backups to Google Drive. Default: true when Google auth is configured with drive.file scope. */
  backup_gdrive?: boolean | undefined;
  /** Experience level: controls output style. 'business' (default) = UI-focused, no CLI/env hints. 'developer' (experimental) = technical details, CLI commands, config snippets. */
  experience?: 'business' | 'developer' | undefined;
  /** Model ID for OpenAI-compatible providers (e.g. 'mistral-large-2512'). Required when provider is 'openai'. */
  openai_model_id?: string | undefined;
  /**
   * Native context window (tokens) for a self-host openai-compat model whose
   * id is not in the capability registry (e.g. a self-hosted Ministral on a
   * custom host). Without it the engine assumes the 200k fallback and trims
   * history / shows context usage against the wrong size. Ignored for managed
   * (registry-known) and Anthropic. Self-host / BYOK only — this field is not
   * in `MANAGED_USER_WRITABLE_CONFIG` (http-api.ts), so a managed tenant PUT to
   * it is rejected; managed Mistral is registry-known and never needs it.
   */
  openai_context_window?: number | undefined;
  /** Named model profiles for non-Claude providers (Mistral, Gemini, Grok, etc.). */
  model_profiles?: Record<string, ModelProfile> | undefined;
  /** Model profile to use for background tasks (WorkerLoop, Cron). Uses Claude if unset. */
  worker_profile?: string | undefined;
  /**
   * The user's choice of model for background tasks (WorkerLoop standard runs and
   * watch analyses), written through `PUT /api/config` (not on a managed pool tier, whose
   * config gate refuses it). It beats `worker_profile`, which stays the
   * operator's default (managed: the control plane's Mistral worker). Unlike that
   * default it is held to the same bounds as any user model choice: the blocklist,
   * the `max_tier` ceiling and, on managed, the provider allowlist with the
   * control plane's key (`admitBackgroundModel`). A choice that fails them is
   * dropped in memory at load, so the run falls back to `worker_profile` — never
   * further up. Written only when the user picks one; a config without it loads
   * exactly as before. Mirrors a `tier_set` slot, but is read in every routing mode.
   */
  background_model?: TierSlot | null | undefined;
  /**
   * LLM mode for managed instances. 'standard' (default) uses Claude Sonnet 4.6 via Anthropic Direct.
   * 'eu-sovereign' switches the main LLM to Mistral Large 3 via the OpenAI adapter on
   * Mistral's EU regional endpoint. Toggleable in the Web UI under Settings → LLM Mode.
   * Engine.init() reads this and overrides provider/api_key/api_base_url at runtime.
   */
  llm_mode?: 'standard' | 'eu-sovereign' | undefined;
  /**
   * Audio transcription provider.
   *   'mistral' → Mistral Voxtral Mini Transcribe v2 (requires MISTRAL_API_KEY)
   *   'whisper' → local whisper.cpp (requires whisper-cli + ggml models)
   *   'auto'    → Mistral if MISTRAL_API_KEY is set, else whisper.cpp
   * Env var `LYNOX_TRANSCRIBE_PROVIDER` overrides this.
   */
  transcription_provider?: 'mistral' | 'whisper' | 'auto' | undefined;
  /**
   * Text-to-speech provider.
   *   'mistral' → Mistral Voxtral TTS (requires MISTRAL_API_KEY)
   *   'auto'    → Mistral if MISTRAL_API_KEY is set, else none
   * Env var `LYNOX_TTS_PROVIDER` overrides this.
   */
  tts_provider?: 'mistral' | 'auto' | undefined;
  /**
   * TTS voice slug (e.g. 'en_paul_neutral'). When unset, the provider falls
   * back to its DEFAULT_VOICE. The Web UI populates the picker from the live
   * Mistral voices catalog (`GET /v1/audio/voices`) so new voices show up
   * without a code change.
   */
  tts_voice?: string | undefined;
  /**
   * The owner's country (DataForSEO location code) and language for keyword searches; a keyword
   * card's decision binds them. Closed lists (`KEYWORD_LOCATION_CODES`, `KEYWORD_LANGUAGE_CODES`).
   */
  keyword_settings?: { location_code: number; language_code: string } | undefined;
}

// === DataStore ===

export type DataStoreSchemaType = 'string' | 'number' | 'date' | 'boolean' | 'json' | 'subject';

/**
 * Subject kinds a `subject`-typed DataStore column may link its rows to. Limited
 * to the NAME-DEDUPED kinds because a subject column resolves rows by NAME —
 * `engagement` (composite identity) and `other` (unstructured) are excluded, as
 * they would mint a fresh subject per insert. MUST stay in sync with
 * `NAME_DEDUPED_SUBJECT_KINDS` in `core/subject-store.ts` (the runtime source of
 * truth); duplicated here only to keep `src/types` a leaf with no import back
 * into `core`. A drift-guard test (`subject-store.test.ts`) asserts they match.
 */
export type DataStoreSubjectKind =
  | 'person' | 'organization' | 'product' | 'service';

/**
 * Optional semantic role for a column. The sole role today is `occurred_at`: it
 * marks WHICH `date` column records when the row's event actually happened (an
 * invoice's issue date, an appointment's time) — as opposed to `_created_at`
 * (insert time). At most one column per collection may carry it, and only a
 * `date` column. Stored + validated now; the per-subject timeline read (R2b)
 * consumes it to order records by occurrence. Deliberately a single optional
 * literal, NOT a general column-role system — widen the union only when a second
 * role earns its way in (anti-manie).
 */
export type DataStoreColumnRole = 'occurred_at';

export interface DataStoreColumnDef {
  name: string;
  type: DataStoreSchemaType;
  unique?: boolean | undefined;
  /**
   * For a `subject`-typed column ONLY: which subject kind to find-or-create the
   * linked subject as. The kind is part of the dedup IDENTITY — a `vendor`
   * column resolved as `person` would never merge with the real `organization`
   * subject (permanent spine pollution) — so `data_store_create` REQUIRES it on
   * any `subject` column. Ignored for every other column type.
   */
  subjectKind?: DataStoreSubjectKind | undefined;
  /**
   * Marks a `date` column as the record's OCCURRENCE time (when the event
   * happened) rather than `_created_at` (when it was inserted). At most one per
   * collection. Consumed by the per-subject timeline read; ignored otherwise.
   */
  role?: DataStoreColumnRole | undefined;
}

export interface DataStoreCollectionInfo {
  name: string;
  scopeType: string;
  scopeId: string;
  columns: DataStoreColumnDef[];
  uniqueKey: string[] | null;
  recordCount: number;
  createdAt: string;
  updatedAt: string;
}

export type DataStoreAggFn = 'sum' | 'avg' | 'min' | 'max' | 'count' | 'count_distinct';

export interface DataStoreMetric {
  field: string;
  fn: DataStoreAggFn;
  alias?: string | undefined;
}

export interface DataStoreAggregation {
  groupBy?: string[] | undefined;
  metrics: DataStoreMetric[];
}

export interface DataStoreSort {
  field: string;
  order: 'asc' | 'desc';
}

// === Plugin System ===

export interface PluginContext {
  projectDir: string;
  config: LynoxUserConfig;
  log: (msg: string) => void;
}

export interface PluginHooks {
  onSessionStart?: (() => Promise<void>) | undefined;
  onRunComplete?: ((result: string) => Promise<void>) | undefined;
  onToolGate?: ((toolName: string, input: unknown) => Promise<boolean | undefined>) | undefined;
}

export type PluginExport = (ctx: PluginContext) => { tools?: ToolEntry[] | undefined; hooks?: PluginHooks | undefined };

// ── Capability-gating types (PRD-SETTINGS-REFACTOR Principle 6) ──

/** Lock entry for a setting that is read-only on the current tier.
 *  `upgrade_cta` points to a tier-upgrade path (rare — usually only
 *  shown for self-host → managed migration). `contact_cta` points to
 *  a quota-change channel (typical for managed → support@). */
export interface CapabilityLock {
  reason: 'managed-tier' | 'env-override' | 'capability-missing' | 'shopify-exchange';
  upgrade_cta?: { href: string; label: string } | undefined;
  contact_cta?: { href: string; label: string } | undefined;
}

/**
 * Map of locked setting → lock metadata. Empty on self-host / BYOK.
 *
 * `provider`: legacy hard-lock — set when the operator pinned a provider via
 *   `~/.lynox/config.json` and the UI must refuse all switches. NOT set on
 *   default Managed any more (P3-FOLLOWUP-HOTFIX, 2026-05-17); Managed now
 *   carries the narrower `custom_provider_endpoints` lock so curated
 *   providers (Anthropic, Mistral) stay switchable.
 * `custom_provider_endpoints`: free-text base_url tiles disabled (Managed).
 *   Mirror in code: catalog entries with `requires_base_url === true`.
 * `mistral_provider`: the Mistral tile disabled, on an instance connected to a Shopify store
 *   (`contained-providers.ts`: Mistral is off its provider list, and a pick of it goes back to
 *   Anthropic at boot, `exchange-provider-reset.ts`).
 */
export type CapabilityLocks = Partial<Record<'provider' | 'custom_provider_endpoints' | 'mistral_provider' | 'limits' | 'custom_endpoints' | 'context_window' | 'thinking_effort' | 'tier_preset', CapabilityLock>>;
