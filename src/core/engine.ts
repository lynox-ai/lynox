import { join } from 'node:path';
import { restoreQuiet } from './restore-quiet.js';
import type Anthropic from '@anthropic-ai/sdk';
import { createLLMClient, initLLMProvider, getActiveProvider } from './llm-client.js';
import type { RunFailure } from './provider-failure.js';
import { tokenFingerprint } from './oauth-refresh-failure.js';
import { pinTlsFloor } from './tls-floor.js';
import { resolveProviderApiKey, enrichTierSetCreds, enrichSlotCreds, poolSuppliesLLMKeys } from './llm/provider-keys.js';
import { hasAnthropicKeyShape, anthropicWireTargetsAnthropicApi, recordEngineAnthropicEnvCopy } from './llm/anthropic-key-shape.js';
import { resolveInboxMistralKey } from '../integrations/inbox/mistral-key.js';
import { evaluateEndpointBootGate, buildBootRefusalMessage, buildBootAcceptedWarning } from './llm/endpoint-allowlist.js';
import type {
  LynoxConfig,
  LynoxUserConfig,
  ToolEntry,
  BatchRequest,
  BatchResult,
  ModelTier,
  ContextSource,
} from '../types/index.js';
import { MODEL_MAP, getOpenAIModelMap, setOpenAIModelResolver, resolveBalancedModel, setBalancedModelResolver, clampTier, normalizeTier, mistralCommitsEuInference } from '../types/index.js';
import { setTierSetResolver, resolveDefaultChatTier, resolveAgentModel } from './tier-resolver.js';
import type { Memory } from './memory.js';
import { BatchIndex } from './batch-index.js';
import { ToolRegistry } from '../tools/registry.js';
import { loadConfig, getLynoxDir } from './config.js';
import { resetProviderOffList } from './exchange-provider-reset.js';
import { readEnvAlias } from './env.js';
import { RunHistory } from './run-history.js';
import { pruneWireSinks, isProvisionedInstance } from './wire-capture.js';
import { noticeLanguage } from './notice-language.js';
import { EngineDb } from './engine-db.js';
import { ApprovalStore, approvalQueueEnabled } from './approval-store.js';
import { ApprovalExecutor, type TickResult } from './approval-executor.js';
import { createApprovalNotifier } from './approval-notice.js';
import { createErasureNotifier, type ErasureNotifier } from './erasure-notice.js';
import { ExactClearance, controlPlaneFromEnv } from './exact-clearance.js';
import { Containment, restoreUnknownHosts } from './containment.js';
import { ContainmentErasure, sweepFlatFiles } from './containment-erasure.js';
import { ContainedSinkRegistry } from './contained-sinks.js';
import { durableStoreForRemoval, registerThreadContentSinks, retryChatCleanups } from './thread-erasure.js';
import { registerStoreErasureSinks } from './store-erasure-sinks.js';
import { registerContainedGapSinks } from './contained-gap-sinks.js';
import { registerContainedKnowledgeSinks } from './contained-knowledge-sink.js';
import { erasureBulkLedger } from './store-erasure-bulk.js';
import { TriggerStore } from './trigger-store.js';
import { WorkflowStore } from './workflow-store.js';
import { ContainmentMirror, ExactMirror, exactHeldAtBoot, exactMarkerOf, syncContainmentMirror, syncExactMarker } from './history-markers.js';
import { exactMarkerOnDisk, isExactHeld, refuseDebug } from './exact-debug-refusal.js';
import { OnboardingFlagStore } from './onboarding-flag-store.js';
import { AuditLog, recordMandateRevoked } from './audit-log.js';
import { afterBackupAgeSweep, backupRetentionState, BACKUP_AGE_FIRST_SWEEP_MS, BACKUP_AGE_SWEEP_MS, sweepBackupAge, type BackupAgeSweepState } from './backup-age-sweep.js';
import { auditRetentionState, sqliteErrorCode, sweepAuditLog, type AuditSweepRecord } from './audit-retention.js';
import type { AuditRetentionState, BackupRetentionState } from '../contract/http.js';
import { MandateEnds, liveIn } from './mandate-ends.js';
import { PluginDoorAllowStore } from './plugin-door-allow.js';
import { releasePluginDoorAllowSource, setPluginDoorAllowSource } from './outbound-write.js';
import { OwnerSessions, OWNER_SESSIONS_GENERATION_KEY } from './owner-sessions.js';
import { pauseEndedPlans } from './plan-pause.js';
import { isErrorTextReducedForProcess, processErrorText } from './error-egress.js';
import { tableInLog } from './data-store-boot-log.js';
import { fireBeforeRunGate } from './metered-request.js';
import type { RunAdmission } from './run-admission.js';
export type { RunAdmission } from './run-admission.js';
import { SecretReleases } from './secret-releases.js';
import { migrateVaultNameBindings, reconcileVaultNameBindings, VaultNameBindings } from './vault-name-bindings.js';
import { connectionTokenHolders, resolveGuardAllows } from './profile-secret-view.js';
import { initDebugSubscriber, shutdownDebugSubscriber } from './debug-subscriber.js';
import { saveManifest } from './project.js';
import { runOutsideGroup } from './run-group.js';
import { resolveContext } from './context.js';
import type { LynoxContext } from '../types/index.js';
import { setTenantWorkspace, ensureContextWorkspace } from './workspace.js';
import { closeWorkspaceBase } from './workspace-rel.js';
import { ensureWorkspaceRoot } from './workspace-root.js';
import { workspaceAccess } from './workspace-access.js';

import type { SecretStore } from './secret-store.js';
import type { SecretVault } from './secret-vault.js';
import type { EmbeddingProvider } from './embedding.js';
import type { KnowledgeLayer } from './knowledge-layer.js';
import { legacyMemoryReason, type LegacyMemoryReason } from './memory-tool-set.js';
import { collectOwnBlocks, compose, engineText, renderFence } from '../core/data-boundary.js';

import {
  bashTool,
  readFileTool,
  writeFileTool,
  editFileTool,
  memoryStoreTool,
  memoryRecallTool,
  memoryDeleteTool,
  memoryUpdateTool,
  memoryListTool,
  memoryPromoteTool,
  rememberTool,
  memoryRetireTool,
  memoryFocusTool,
  archiveSearchTool,
  recallTool,
  memoryBlockEditTool,
  spawnAgentTool,
  askUserTool,
  askSecretTool,
  batchFilesTool,
  httpRequestTool,
  runWorkflowTool,
  updateWorkflowTool,
  exportWorkflowTool,
  importWorkflowTool,
  diagnoseWorkflowTool,
  taskCreateTool,
  taskUpdateTool,
  taskListTool,
  planTaskTool,
  suggestFollowUpsTool,
  dataStoreCreateTool,
  dataStoreInsertTool,
  dataStoreQueryTool,
  dataStoreListTool,
  dataStoreDeleteTool,
  dataStoreDropTool,
  contactsSaveTool,
  contactsSearchTool,
  saveWorkflowTool,
  apiSetupTool,
  artifactSaveTool,
  artifactListTool,
  artifactDeleteTool,
  artifactHistoryTool,
  artifactRestoreTool,
  recallToolResultTool,
  calendarReadTool,
  setThreadContextTool,
  subjectsMergeTool,
  mediaProcessTool,
  bulkPlanTool,
  bulkStatusTool,
  keywordCardProposeTool,
} from '../tools/builtin/index.js';
import { BulkLedger, bulkRetentionEnabled } from './bulk-ledger.js';
import { setPersistentCaps } from './session-budget.js';
import { ERASURE_SWEEP_INTERVAL_MS, runConnectionErasureSweeps, type GoogleRemovalCause } from './connection-erasure.js';
import { googleMintHandler, googleProviderRevokedHandler, recordGoogleRemoval, runGoogleEpochBoot, type GoogleGrantHolder, type GoogleRemovalOutcome } from './google-epochs.js';
import { OWNER_PRINCIPAL, isOwnerPrincipal, type RequestPrincipal } from './request-principal.js';
import { chatsGone, chatsReaderCannotRead, planChatUnreadable } from './plan-chat-words.js';
import { WORKER_NOTICES } from './worker-notices.js';
import type { ToolContext } from './tool-context.js';
import { hostPolicyOf, createToolContext } from './tool-context.js';
import {
  configureBudgetAndRateLimits,
  budgetCapsFromConfig,
  applyEgressSettings,
  generateInitBriefing,
  initSecrets,
  renderSecretsBriefing,
  ensureVaultKey,
  assertVaultKeyOpensVault,
  initScopes,
  initMemoryInstance,
  initEmbeddingProvider,
  initKnowledgeLayer,
  setupMemoryStoreSubscription,
  knowledgeMask,
  runsOnManagedBraveKey,
  braveSearchKey,
} from './engine-init.js';
import { submitBatch, pollBatch } from './batch.js';
import { DataStore } from './data-store.js';
import { artifactsStampedSink, datastoreStampedSink } from './stamped-sinks.js';
import { isKeywordSettingsValue } from './dataforseo-endpoints.js';
import { KeywordCardStore, keywordCardsSink, type KeywordCardParams, type KeywordCardSettings } from './keyword-cards.js';
import { createKeywordLookupTool } from '../tools/builtin/keyword-lookup.js';
import { createKeywordExpandTool } from '../tools/builtin/keyword-expand.js';
import { stampedArtifactsDir } from './stamped-paths.js';
import { CRM_COLLECTIONS } from './crm-schema.js';
import { PluginManager } from './plugins.js';
import { BUILTIN_TOOL_NAMES } from './builtin-tool-names.js';
import { isFeatureEnabled } from './features.js';
import { bulkRunsOn, bulkRunsOffByOperator } from './bulk-switch.js';
import type { MemoryScopeRef, TriggerRecord } from '../types/index.js';
import { runMemoryGc, runGraphGc, runStartupReap } from './memory-gc.js';
import { NotificationRouter, type DeliveryDetail, type DeliverySummary } from './notification-router.js';
import type { EscalationNoticeKind } from '../contract/http.js';
import { escalateToUser as runEscalation, type EscalateOpts } from './escalation.js';
import { WorkerLoop } from './worker-loop.js';
import { Session, sessionInitialTier, resolveNamedProfile } from './session.js';
import type { SessionOptions } from './session.js';
import { resolveClientPair, isManagedBrokerPair, GOOGLE_CLIENT_PAIR, type ClientPairSource, type ClientPairSources } from './google-client-pair.js';
import { GOOGLE_OAUTH_TOKENS_KEY } from '../integrations/google/vault-keys.js';
import { DEFAULT_PER_JOB_TIMEOUT_MS } from '../integrations/inbox/classifier/queue.js';
import { inboxDisabledAccounts } from '../integrations/inbox/disabled-accounts.js';
import { InboundMailDeferred } from '../integrations/mail/inbound-deferred.js';

/** The pots a call can be paid from besides the customer's own budget: lynox's setup pot. */
export type CostPot = 'setup';

/**
 * Per-run metadata passed to lifecycle hooks.
 * Eliminates the need for global state (e.g. tenant ID closures).
 */
export interface RunContext {
  runId: string;
  contextId: string;
  modelTier: ModelTier;
  durationMs: number;
  source: ContextSource;
  /** Active tenant ID, set via Session.tenantId (Pro). */
  tenantId?: string | undefined;
  /** Set on the FAILURE path only: a classified provider billing/quota stop for
   *  this run's LLM call. The managed hook reports it to the control plane as an
   *  incident (see managed-hook.ts) — the failure class that today reaches a
   *  customer before it reaches us. `undefined` on success and on non-billing
   *  failures. */
  failure?: RunFailure | undefined;
  /** The run group this report belongs to (see `run-group.ts`). Absent: its own group. */
  runGroupId?: string | undefined;
  /**
   * Set on admission only, by a caller that cannot bound its spend while it runs (a single
   * model call, a saved workflow): the most the call may cost, in US cents. A hook that
   * admits runs only within a balance refuses the call unless this much is free. Absent: a
   * run whose spend the engine bounds itself, with the ceiling the hook hands back.
   */
  maxCostCents?: number | undefined;
  /**
   * Set when lynox, not the customer, pays for this call: the pot it was admitted on and
   * is reported against. Only `fireBeforeRunGate` sets it, and only when a hook stated it
   * funds that pot ({@link LynoxHooks.fundsPot}). Absent: the customer's own budget.
   */
  pot?: CostPot | undefined;
}

/**
 * Lifecycle hooks for extending the engine.
 * Pro packages register hooks to add tenant tracking, tool filtering, etc.
 */
export interface LynoxHooks {
  onInit?(engine: Engine): Promise<void>;
  /** Throwing refuses the run. Returning a {@link RunAdmission} bounds what the admitted run
   *  may spend and hands over what to give back when it ends; nothing admits it unchanged. */
  onBeforeRun?(runId: string, context: RunContext): void | RunAdmission | Promise<void | RunAdmission>;
  /** Whether lynox pays for calls on `pot` on this instance right now. A call is admitted
   *  on the pot only when a hook says so; otherwise it runs on the customer's own budget. */
  fundsPot?(pot: CostPot): boolean;
  onBeforeCreateAgent?(tools: ToolEntry[]): ToolEntry[];
  onAfterRun?(runId: string, costUsd: number, context: RunContext): void;
  onShutdown?(): Promise<void>;
  /** A wakeup to the owner has answered, an escalation's or a scheduled run's question:
   *  whether anyone was told, and which of the two it was (`kind`). Called through
   *  `Engine.escalationReporter`, after the caller's own `onReported`, each hook in its own
   *  try/catch, and only while the owner has not switched `escalation_mail` off, for either
   *  kind. The managed hook reports an undelivered one to the control plane, which may mail
   *  the owner the text for that kind. */
  onEscalationReported?(delivery: DeliverySummary, kind: EscalationNoticeKind): void;
}

export interface AccumulatedUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
}

const AUTO_GC_INTERVAL = 50; // Run GC every N runs
const INTELLIGENCE_INTERVAL = 10; // Run KPIs every N runs

/**
 * How long a migration restore's shutdown waits for the inbox. With the backlog dead-lettered it
 * only waits for the jobs already running, each meant to end at the classifier's per-job timeout
 * and not retried while draining: those of a runtime a rebootstrap is retiring, then those of the
 * live one. Twice that timeout covers jobs that keep their timeout, except the case where both
 * runtimes have a job running into its full timeout: the rebootstrap's bootstrap between the two
 * rounds then takes it past the bound, and the restore fails and has to be retried. A job that
 * ignores its timeout is what this bounds.
 */
export const RESTORE_INBOX_BOUND_MS = 2 * DEFAULT_PER_JOB_TIMEOUT_MS;

/**
 * How long a migration restore's shutdown waits for the shutdown hooks once its inbox bound has
 * run out. The managed hook bounds its own shutdown (`SHUTDOWN_FLUSH_BUDGET_MS`, 48 s); this is
 * above that while the managed hook is the only hook, as it is today; the bound covers all hooks
 * in turn. Nothing in the hook contract bounds other hooks, so a hook that has not finished by
 * then is no longer waited for, and the restore ends with a restart as it would without hooks.
 */
export const RESTORE_HOOKS_BOUND_MS = 50_000;

/**
 * How long the migration restore route waits for the engine's whole shutdown before it gives up,
 * restores nothing and restarts. The inbox and hook bounds above cover their own parts only; the
 * hooks of a shutdown whose inbox settled, and the closes after them, have no bound of their own.
 * Well above the two bounds together (110 s) plus the closes, so a healthy but slow shutdown still
 * restores: a 120 s watchdog over the whole shutdown would cut off such a one. Below the source's
 * wait for the restore (`TARGET_REQUEST_TIMEOUTS_MS.restore`, 15 min), so the source still gets
 * the failure, unless the migration's overall deadline ends first.
 */
export const RESTORE_SHUTDOWN_BOUND_MS = 3 * 60_000;

/**
 * A shutdown on a signal (SIGTERM, SIGINT) has until the container runtime kills the process:
 * 10 s by default, and no deploy path sets another grace. The inbox keeps classifying for
 * `SHUTDOWN_INBOX_CLASSIFY_MS` and surfaces what still waits unclassified; a job still running at
 * `SHUTDOWN_INBOX_CUTOFF_MS` is surfaced too. Both bound the inbox queues only.
 */
export const SHUTDOWN_INBOX_CLASSIFY_MS = 5_000;
export const SHUTDOWN_INBOX_CUTOFF_MS = 8_000;

/**
 * The inbox rebootstrap on a region switch (`_rebootstrapInboxOnProviderSwitch`) lets the old
 * runtime drain for at most `REBOOTSTRAP_INBOX_DRAIN_MS`, twice the classifier's per-job timeout,
 * while new mail is held back. Then the new runtime takes over: the old one's waiting jobs go to
 * it at once, and its running jobs get `REBOOTSTRAP_INBOX_HANDOVER_MS` more before they are cut
 * off and go to it too. After both, nothing is classified in the old region any more.
 */
export const REBOOTSTRAP_INBOX_DRAIN_MS = 2 * DEFAULT_PER_JOB_TIMEOUT_MS;
export const REBOOTSTRAP_INBOX_HANDOVER_MS = 5_000;

/** Await `work` for at most `ms`; true when it settled in time. A rejection of `work` in time rejects. */
export async function settlesWithinMs(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // run-group-starter: a single timeout, cleared below whichever way this ends; its callback
  // only settles a local promise and reports no spend.
  const timedOut = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try {
    return await Promise.race([work.then(() => true as const), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** Await `work` for at most `ms`; running out of time throws. */
async function settleWithin(work: Promise<void>, ms: number, what: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // run-group-starter: a single timeout, cleared below whichever way this ends; its callback
  // only settles a local promise and reports no spend.
  const timedOut = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), ms); });
  try {
    const outcome = await Promise.race([work.then(() => 'settled' as const), timedOut]);
    if (outcome === 'timeout') throw new Error(`${what} did not settle within ${String(ms / 1000)} s`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Default the inbox classifier's LLM region from the user's main provider
 * choice. Env override `LYNOX_INBOX_LLM_REGION` always wins (explicit
 * override path for managed-EU tenants who want hard-pinning regardless
 * of UI). When the user picked Mistral in Settings (api.eu.mistral.ai), the
 * classifier inherits 'eu' automatically — pre-this-fix the classifier
 * always defaulted to 'us' (Anthropic) regardless of the UI choice,
 * leaking mail snippets + reply-draft bodies to Anthropic-US.
 *
 * 'eu' only for the endpoint Mistral commits to EU/EFTA inference for
 * (`mistralCommitsEuInference`, exact hostname `api.eu.mistral.ai`). The global
 * `api.mistral.ai` commits to no location, so it counts as 'us': the warning and
 * the production gate stay on. A substring match would also let
 * `api.eu.mistral.ai.evil.com` pass as EU.
 */
export function resolveInboxLlmRegion(opts: {
  envOverride: string | undefined;
  provider: import('../types/index.js').LLMProvider | undefined;
  apiBaseURL: string | undefined;
}): 'us' | 'eu' {
  if (opts.envOverride === 'eu') return 'eu';
  if (opts.envOverride === 'us') return 'us';
  if (opts.provider !== 'openai' || !opts.apiBaseURL) return 'us';
  return mistralCommitsEuInference(opts.apiBaseURL) ? 'eu' : 'us';
}

/**
 * A Google credential could not be built because a revoke of the stored token is still running.
 * Answered as 503 with this sentence; nothing was built.
 */
export class GoogleConnectionBusyError extends Error {
  constructor() {
    super('The Google connection is busy with a disconnect. Try again in a moment.');
    this.name = 'GoogleConnectionBusyError';
  }
}

/**
 * Engine — shared singleton per process.
 * Owns all expensive, long-lived resources (KG, Memory, DataStore, Secrets, Config).
 * Creates lightweight Sessions for per-conversation state.
 */
export class Engine {
  readonly config: LynoxConfig;
  private userConfig: LynoxUserConfig;

  /**
   * The three tiers `resolveClientPair` reads, in ONE place.
   *
   * The config KEYS are Google's and the resolver is not, so the caller has to
   * name them — but naming them at each call site meant two hand-written copies
   * of the same two-key mapping, and only the first was covered: swapping or
   * deleting the copy in `reloadGoogle` left the pair suites green. One copy,
   * so one mutation reaches both call sites.
   *
   * The reload copy was reachable, contrary to the first version of this
   * comment: the config→vault migration is conditional, and the pair-atomic
   * case in engine-client-pair-boot.test.ts is a boot where it does not run.
   * That case now drives the reload. Deduplicating is still the right call —
   * two hand-written copies of a credential mapping is the shape this module
   * exists to prevent — but "untestable" was not the reason, and it was wrong.
   */
  private googleClientSources(): ClientPairSources {
    return {
      vault: this.secretVault,
      env: process.env,
      config: { id: this.userConfig?.google_client_id, secret: this.userConfig?.google_client_secret },
    };
  }
  readonly registry = new ToolRegistry();
  client: Anthropic;
  private readonly batchIndex = new BatchIndex();
  private memory: Memory | null = null;
  private runHistory: RunHistory | null = null;
  /**
   * Foundation Rework v2 (S0): the consolidated subject-graph store (engine.db).
   * Provisioned EMPTY alongside the legacy DBs — no store reads/writes it yet
   * (S1 re-points the read/write paths). Null when init fails (graceful degrade).
   */
  private engineDb: EngineDb | null = null;
  private _mandateEnds: MandateEnds | null = null;
  private _ownerSessions: OwnerSessions | null = null;
  /** The plugin doors the owner lets be treated like other writes (v111), and the source the readings take them from. */
  private _pluginDoorAllows: PluginDoorAllowStore | null = null;
  private _pluginDoorAllowSource: (() => ReadonlySet<string>) | null = null;
  /** The live generation of a boot without engine.db (see where it is set); null while the store is there. */
  private _ownerSessionsFallback: number | null = null;
  private securityAudit: import('./security-audit.js').SecurityAudit | null = null;
  private context: LynoxContext | null = null;
  private briefing: string | undefined = undefined;
  /** The blocks wrapped into {@link briefing} as it was built; see `collectOwnBlocks`. */
  private readonly briefingOwnBlocks: string[] = [];
  /** The vault's `<secrets>` listing at boot, apart from the briefing: an owner's turn only. */
  private secretsBriefing: string | undefined = undefined;
  private currentManifest: Map<string, number> | null = null;
  private pluginManager: PluginManager | null = null;
  private embeddingProvider: EmbeddingProvider | null = null;
  private knowledgeLayer: KnowledgeLayer | null = null;
  private secretVault: SecretVault | null = null;
  private secretStore: SecretStore | null = null;
  private userId: string | null = null;
  private activeScopes: MemoryScopeRef[] = [];
  private _pipelinesEnabled = false;
  private _dataStoreEnabled = false;
  /**
   * Monotonic counter incremented every time the LLM client is rebuilt via
   * `_recreateClient` — covers `reloadUserConfig`, `reloadCredentials`,
   * `setApiKey`, and any other path that swaps the underlying client — and by
   * `reloadUserConfig` on any other config change, since the Session builds its
   * Agent from the config as well (tool toggles among it). Long-
   * lived Sessions snapshot this at Agent-build time and re-create their
   * Agent on the next `run()` if the engine's version has advanced. Without
   * it, a provider/credential change propagates to the engine but the
   * Session keeps an Agent bound to the stale key — empty assistant replies
   * + footer stays on the previous provider until logout (2026-05-27).
   */
  private _configVersion = 0;
  /** Tracks which web-search provider (if any) is wired into the registry.
   *  - 'configured' — Brave Search API or SearXNG registered, full quality.
   *  - 'fallback'   — embedded DuckDuckGo HTML-scrape fallback (best-effort).
   *  - 'none'       — no provider registered; `web_research` tool absent.
   *  Session reads this to append the right honesty-fallback prompt suffix
   *  so the agent doesn't silently fabricate search results when search
   *  is unavailable. */
  private _webSearchStatus: 'configured' | 'fallback' | 'none' = 'none';
  /**
   * Why the boot did not use the configured SearXNG URL, by its code (`searxngUrlProblem`) or the
   * egress rule that refused it (`policy-<rule>`), with the URL it was found for, or null. The
   * settings status reads this, not a live check: until a restart the engine keeps what the boot
   * decided, and only for that URL.
   */
  private _searxngBootRefusal: { readonly url: string; readonly code: string } | null = null;
  /** The web-search provider that landed in the registry (Brave with its fallback, SearXNG or
   *  the DDG fallback), kept for direct non-agent callers (e.g. onboarding domain derive). */
  private _searchProvider: import('../integrations/search/index.js').SearchProvider | null = null;
  private _dataStore: DataStore | null = null;
  private _taskManager: import('./task-manager.js').TaskManager | null = null;
  /** The subscriptions of the webhook triggers (`webhook-subscriptions.ts`), built on first use. */
  private _webhookSubscriptions: import('./webhook-subscriptions.js').WebhookSubscriptions | null = null;
  /** Stands in for the store in tests; null sends to the store. */
  private _webhookSubscriptionApi: import('./webhook-subscriptions.js').WebhookSubscriptionApi | null = null;
  private _hooks: LynoxHooks[] = [];
  private _toolContext: ToolContext;
  /**
   * The connection registry, when there is an `engineDb` to hold it. `null` on
   * an engine without one, and every consumer must no-op rather than assume.
   */
  private _connectionStore: import('./connection-store.js').ConnectionStore | null = null;
  private _googleAuth: import('../integrations/google/google-auth.js').GoogleAuth | null = null;
  /**
   * The one creation of `_googleAuth` under way. The process holds ONE Google credential: the
   * engine's tools, the mail context and the routes all read the same object, and a later
   * configuration change reaches it through `reconfigure` instead of a second instance. Two
   * callers that both find none share this creation instead of building two.
   */
  private _googleAuthCreating: Promise<import('../integrations/google/google-auth.js').GoogleAuth | null> | null = null;
  /**
   * Set while a revoke runs on a credential built for it alone (`withGoogleAuthToRevoke`). Every
   * creation in the slot waits for it, so no credential is built that could take the token the
   * revoke is removing.
   */
  private _googleRevoking: Promise<void> | null = null;
  /**
   * Set when the credential was built or handed to the claim path, cleared by a reload, which
   * re-reads the vault; see `getGoogleAuth`.
   */
  private _googleAuthHeld = false;
  /** Which source supplied the Google client pair — the UI routes the card on it. */
  private _googleClientSource: ClientPairSource | null = null;

  /**
   * Which source supplied the Google client pair.
   *
   * Read by `GET /api/google/status` — but only AFTER that route returns early
   * on a null GoogleAuth, so it is not the surface where a stale value shows.
   * That is `GET /api/secrets/status`, whose `configured.google` is this value
   * being non-null: a source left standing after the credentials are gone
   * reports Google as configured on an engine that resolves nothing.
   */
  getGoogleClientSource(): ClientPairSource | null {
    return this._googleClientSource;
  }

  /**
   * True when an ENV-supplied pair sits on a provisioned instance.
   *
   * ⚠ It no longer answers "is this tenant on the shared broker", which is
   * what it used to be called and used for. PRD Stage 1 §3.2 decided a
   * brokered tenant holds NO pair at all, so this predicate is false exactly
   * where that question is asked. The live one is
   * `integrations/google/broker-mode.ts › isBrokerMode`.
   *
   * ⚠ And it has no production caller since W3 replaced the `managed_broker`
   * field's source. It stays because removing a public Engine method and
   * re-cutting the six assertions in `engine-client-pair-boot.test.ts` is
   * §3.2's cleanup, not this wave's.
   */
  isGoogleManagedBroker(): boolean {
    return isManagedBrokerPair(this._googleClientSource);
  }
  private _mailContext: import('../integrations/mail/context.js').MailContext | null = null;
  private _scheduledSendPoller: import('../integrations/mail/mail-scheduled-poller.js').ScheduledSendPoller | null = null;
  private _inboxRuntime: import('../integrations/inbox/bootstrap.js').InboxRuntime | null = null;
  private _mailStateDb: import('../integrations/mail/state.js').MailStateDb | null = null;
  private _inboxLlmRegion: 'us' | 'eu' | null = null;
  private _inboxRebootstrapInflight: Promise<void> | null = null;
  /** The runtime a rebootstrap is draining, so a restore's shutdown can drain it the short way. */
  private _inboxRetiringRuntime: import('../integrations/inbox/bootstrap.js').InboxRuntime | null = null;
  /**
   * H-012 follow-up — drain-window privacy guard. While the engine is
   * mid-rebootstrap on a cross-region provider switch (e.g. Anthropic-US
   * → Mistral-EU), `await old.shutdown()` can take seconds. New mail
   * arriving via the MailContext watcher during that window would
   * otherwise still fire into the OLD US runtime's hook closure —
   * GDPR Art. 44+ transfer if the user explicitly switched to EU
   * residency. Suspension flips on BEFORE the shutdown await and clears
   * AFTER the new runtime is wired (or in the `finally` on bootstrap
   * failure). While it is on, the hook throws `InboundMailDeferred`, so the
   * watcher leaves the mail unseen and the next polling cycle hands it to the
   * NEW runtime. (Returning instead would count as handled: the watcher would
   * mark the mail seen, and it would never be classified.)
   */
  private _inboxClassifierSuspended: boolean = false;
  /**
   * Provider switches waiting for a running rebootstrap (`_propagateProviderSwitch`). While one
   * waits, new mail is held back as under the suspension: the region it leaves is the one the
   * live runtime classifies in. The waiting run counts itself off when it starts, in the same
   * turn in which it sets the suspension.
   */
  private _inboxSwitchesWaiting = 0;
  /** Set when `shutdown` begins, never cleared: a rebootstrap that starts afterwards does nothing. */
  private _inboxShutdownBegun = false;
  /**
   * Set when a migration restore's shutdown begins, never cleared: the process ends next. From
   * then on every inbound mail is deferred, so a rebootstrap still finishing behind a restore
   * that gave up on it cannot hand a mail to a runtime the exit then kills.
   */
  private _inboxIntakeClosed: boolean = false;
  private _lastBatchParentId: string | null = null;
  private runCount = 0;
  private _notificationRouter = new NotificationRouter();
  private _workerLoop: WorkerLoop | null = null;
  private _backupManager: import('./backup.js').BackupManager | null = null;
  /**
   * The pure consent decision, cached when `init()` loads the Drive module.
   *
   * `null` until then, and `null` forever if that module fails to load — which is why
   * `_driveUploadAllowed` fails CLOSED on it. It exists because the decision has to be
   * available SYNCHRONOUSLY at upload time, while the module must stay a dynamic import so
   * a load failure in an optional feature cannot make `init()` throw.
   */
  private _driveGate: {
    driveUploadOptedIn: (c: { backup_gdrive?: boolean | undefined }) => boolean;
  } | null = null;
  private _apiStore: import('./api-store.js').ApiStore | null = null;
  /** What this start goes by for the import of the API profile files (`mapFlatImportState`), or null when there is nothing to import. */
  private _flatImportState: import('./api-store.js').FlatImportStart | null = null;
  /** Set once every stored API profile is loaded, never on a boot without engine.db; until then {@link resolveGuard} cannot tell which vault names hold a connection's token. */
  private _profilesKnown = false;
  private _artifactStore: import('./artifact-store.js').ArtifactStore | null = null;
  private _crm: import('./crm.js').CRM | null = null;
  private _subjectStore: import('./subject-store.js').SubjectStore | null = null;
  /** Durable Knowledge Substrate (DK.1) — the user-owned Know store. Null unless
   *  `durable_memory_enabled` is on (+ engine.db present). */
  private _knowledgeStore: import('./knowledge-store.js').KnowledgeStore | null = null;
  private _containedSinks: ContainedSinkRegistry | null = null;
  /** Read by the mandate lock; until the tools are registered it refuses, as `dk_off` would. */
  private _legacyMemory: LegacyMemoryReason | null = 'dk_off';
  /** Onboarding Wave 1 — the server-side onboarding-flag store. Present whenever
   *  engine.db is (unconditional, NOT DK-gated); null only when engine.db failed to
   *  open (→ HTTP/flow layer fails open: onboarding counts as done, AC-1.7). */
  private _onboardingFlagStore: OnboardingFlagStore | null = null;
  private _subjectFootprintReader: import('./subject-footprint-reader.js').SubjectFootprintReader | null = null;
  private _threadStore: import('./thread-store.js').ThreadStore | null = null;
  private _promptStore: import('./prompt-store.js').PromptStore | null = null;
  private _promptCleanupTimer: ReturnType<typeof setInterval> | null = null;
  private _bulkSweepTimer: ReturnType<typeof setInterval> | null = null;
  /** The bulk ledger, built at boot whenever engine.db is on, whether bulk runs are on or not:
   *  `_applyBulkSwitch` hands it to the tool context when they go on. */
  private _bulkLedgerIfOn: BulkLedger | null = null;
  /** history.db's copy of the thread containment (`history-markers.ts`); `null` without history.db. */
  private _containmentMirror: ContainmentMirror | null = null;
  /** The bulk sweep (ended mandates, judged-run retention), run again when bulk runs go on. */
  private _bulkSweep: (() => void) | null = null;
  private _erasureSweepTimer: ReturnType<typeof setInterval> | null = null;
  /** The timed search probe (`search-probe.ts`); null without a search backend of its own, and under tests. */
  private _searchProbe: import('../integrations/search/search-probe.js').SearchProbeRunner | null = null;
  private _runSweepTimer: ReturnType<typeof setInterval> | null = null;
  /** The approval queue's sweep and executor ticks; see `_startApprovalQueue`. */
  private _approvalSweepTimer: ReturnType<typeof setInterval> | null = null;
  private _approvalExecutorTimer: ReturnType<typeof setInterval> | null = null;
  /** When `init` began: the approval sweep counts an approved entry's claim window from the
   *  later of its decision and this, so a restart does not expire an approved mail. */
  private _startedAt = Date.now();
  /** Hourly debug-capture retention sweep; see `_pruneWireCaptures`. */
  private _wireRetentionTimer: ReturnType<typeof setInterval> | null = null;
  /** Hourly actor-trail retention sweep; see `_sweepAuditLog`. */
  private _auditRetentionTimer: ReturnType<typeof setInterval> | null = null;
  /** The hourly age check of local backups, on an instance the hosting provisioned; null elsewhere. */
  private _backupAgeTimer: ReturnType<typeof setInterval> | null = null;
  private _backupAgeFirst: ReturnType<typeof setTimeout> | null = null;
  private _backupAge: BackupAgeSweepState | null = null;
  /** The owner's pushes about a store connection's erasure that failed; built at first use. */
  private _erasureNotifierOnce: ErasureNotifier | null = null;
  /** The last actor-trail sweep, for the health word; null before the first. */
  private _auditSweep: AuditSweepRecord | null = null;
  private _runRegistry: import('./run-registry.js').RunRegistry | null = null;
  private _runBufferManager: import('./run-buffer.js').RunBufferManager | null = null;
  private _runExecutor: import('./run-executor.js').RunExecutor | null = null;
  /**
   * True when the ctor derived `config.model` from `default_tier` (vs. an
   * explicit caller-supplied value) — init() may then re-derive it once the
   * hybrid tier-set resolver is configured (model-blocklist correctness).
   */
  private _modelDerivedFromDefaultTier = false;

  constructor(config: LynoxConfig) {
    // Before the first load: with the Shopify exchange on, a Mistral pick goes back to Anthropic
    // (`exchange-provider-reset.ts`). A failed write leaves the pick, which the provider list refuses.
    try {
      if (resetProviderOffList() !== null) process.stderr.write('[lynox] Shopify exchange is on: the provider pick went from Mistral back to Anthropic.\n');
    } catch (err: unknown) {
      process.stderr.write(`[lynox] Could not move the provider pick off Mistral: ${processErrorText(err)}\n`);
    }
    this.userConfig = loadConfig();
    // Apply user config defaults if not already set in LynoxConfig. The
    // main-chat tier comes from `default_tier` (the "Main chat model" picker),
    // clamped to `max_tier` (G3) so a user pick can never exceed the CP cost
    // ceiling. normalizeTier accepts legacy brand names in an old config.json.
    if (!config.model) {
      // `resolveDefaultChatTier` = the historical clampTier(normalizeTier(...))
      // + the model-blocklist check (`blocked_model_ids`): a default tier whose
      // model is blocked falls back to `fast`. NOTE: the hybrid tier-set
      // resolver is not configured yet at ctor time, so this judges the base
      // provider mapping; init() re-derives after _configureOpenAIResolver so
      // an allowed hybrid slot is not left falsely downgraded.
      config.model = resolveDefaultChatTier(this.userConfig);
      this._modelDerivedFromDefaultTier = true;
    }
    if (!config.effort && this.userConfig.effort_level) {
      config.effort = this.userConfig.effort_level;
    }
    if (!config.thinking && this.userConfig.thinking_mode) {
      config.thinking = this.userConfig.thinking_mode === 'disabled'
        ? undefined
        : { type: 'adaptive' };
    }
    // Haiku does not support extended thinking — auto-disable
    const resolvedModel = MODEL_MAP[config.model ?? 'balanced'];
    if (resolvedModel && resolvedModel.includes('haiku')) {
      config.thinking = undefined;
    }
    this.config = config;
    // Always create standard Anthropic client in constructor.
    // For non-Anthropic providers (vertex / openai-compat / Mistral) init()
    // rebuilds the client with the right SDK once user config is loaded.
    //
    // Defensive try/catch (added 2026-05-27 after meridian-demo crash-loop):
    // even though llm-client.ts is now lenient at boot, ANY future strict
    // boot-time check that fires here would crash-loop the container and
    // prevent BYOK customers from reaching SetupBanner. Belt + suspenders:
    // fall back to a placeholder Anthropic client if construction throws.
    try {
      this.client = createLLMClient({
        apiKey: this.userConfig.api_key,
        apiBaseURL: this.userConfig.api_base_url,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // eslint-disable-next-line no-console
      console.warn(`[engine] LLM client init failed: ${msg} — booting in browse-only mode until user configures via SetupBanner`);
      this.client = createLLMClient({ provider: 'anthropic', apiKey: '' });
    }

    this._toolContext = createToolContext(this.userConfig);
    // The Engine is the managed credit host: in-run tool helpers that spend the
    // pool key on a separate stream (rerank / plan_task / api_setup) debit their
    // marginal cost through it. No-op on self-host / BYOK (no hooks registered).
    this._toolContext.meteredHost = this;
  }

  getUserConfig(): LynoxUserConfig {
    return this.userConfig;
  }

  /**
   * The model and serving provider a WorkerLoop run will use — for the budget
   * admission, which prices a run before its session exists. Resolved exactly as
   * that run's own session will resolve it, through the same helpers: the session's
   * initial tier (`sessionInitialTier`; a watch analysis asks for `fast`), the user's
   * `worker_profile` applied the way the loop applies it, and `resolveAgentModel`.
   * An unknown profile throws here, as it would in the run. `triggerTier` is the
   * trigger's own `model_tier`, passed as the loop passes it.
   *
   * Not for "the model of this agent now": a running agent carries what it sends
   * (`agent.model`), and a spawned child's model is decided in spawn.ts — read those.
   */
  resolveWorkerRunModel(kind: 'standard' | 'watch', triggerTier?: ModelTier | undefined): { modelId: string; provider: ReturnType<typeof resolveAgentModel>['provider'] } {
    const userConfig = this.userConfig;
    const pick = this.workerRunModelOverride(kind, triggerTier);
    const profile = 'profile' in pick && pick.profile !== undefined ? resolveNamedProfile(userConfig, pick.profile) : undefined;
    const { modelId, provider } = resolveAgentModel({
      tier: sessionInitialTier(this, triggerTier ?? (kind === 'watch' ? 'fast' : undefined)),
      baseProvider: getActiveProvider(),
      profile,
      configProvider: userConfig.provider,
      backgroundSlot: 'backgroundSlot' in pick ? pick.backgroundSlot : undefined,
    });
    return { modelId, provider };
  }

  /**
   * What a WorkerLoop run hands `_recreateAgent` to choose its model — the ONE place
   * the choice is made, read by the loop and by {@link resolveWorkerRunModel} alike.
   *
   * 1. the user's `background_model`, admitted at config load (`getBackgroundSlot`);
   * 2. else the operator's `worker_profile` — a standard run passes it as given (an
   *    empty name throws there), a watch analysis only when it is set;
   * 3. else nothing, and the session's tier decides, as it always has.
   *
   * A trigger with its own `model_tier` skips all three: the loop creates that run's
   * session at the trigger's tier, which `sessionInitialTier` holds to `max_tier` and
   * the blocklist, and nothing here may then replace the model it resolves to.
   */
  workerRunModelOverride(kind: 'standard' | 'watch', triggerTier?: ModelTier | undefined):
    | { backgroundSlot: import('../types/index.js').TierSlot }
    | { profile: string | undefined }
    | Record<string, never> {
    if (triggerTier) return {};
    const backgroundSlot = this.getBackgroundSlot();
    if (backgroundSlot) return { backgroundSlot };
    const name = this.userConfig.worker_profile;
    if (kind === 'standard') return { profile: name };
    return name ? { profile: name } : {};
  }

  /** Reload config from disk, update cached reference, and recreate API client if credentials/provider changed. */
  async reloadUserConfig(): Promise<void> {
    const oldKey = this.userConfig.api_key;
    const oldBase = this.userConfig.api_base_url;
    const oldProvider = this.userConfig.provider;
    // Snapshot Bugsink active-state under the OLD config before swapping —
    // see `_reconcileBugsink` for why both sides matter.
    const oldDsn = process.env['LYNOX_BUGSINK_DSN'] ?? this.userConfig.bugsink_dsn;
    const oldBugsinkActive = !!oldDsn && this.userConfig.bugsink_enabled !== false;
    // Validate-before-commit: install the candidate, run the endpoint gate, and
    // roll back to the prior config if it refuses — a rejected `api_base_url`
    // must NOT leave the engine holding the poisoned config (the gate reads
    // `this.userConfig`, so we assign first, then restore on throw).
    const candidateConfig = loadConfig();
    const prevConfig = this.userConfig;
    this.userConfig = candidateConfig;
    // Wave 5d BYOK liability gate — defense-in-depth: re-evaluate the
    // allowlist BEFORE the LLM client is recreated against the new config.
    // The HTTP PUT /api/config handler pre-checks via `evaluateEndpointBootGate`
    // so it can 400 without exception-as-control-flow, but if any other
    // mutation path (config.json edit + SIGHUP, vault rotation, future admin
    // tooling) installs a non-allowlisted `api_base_url`, this gate still
    // catches it before the client swap. Throws on `refuse`; caller catches.
    try {
      this._enforceEndpointAllowlist();
    } catch (e) {
      this.userConfig = prevConfig;
      throw e;
    }
    // The egress settings live on the ToolContext, which boot fills once. Without this a
    // `network_policy`, host floor or `enforce_https` changed at runtime is stored and
    // reported back while the tools keep enforcing the boot value until a restart.
    applyEgressSettings(this.userConfig, this._toolContext);
    // The same for the session/daily/monthly caps: a cap raised or lowered under
    // Settings → Limits holds from the next admission or budget check on, not after
    // the next restart. An env value still wins over the config, as at boot.
    setPersistentCaps(budgetCapsFromConfig(this.userConfig));
    // Bulk runs follow the config live: no restart, and a run under way when they go
    // off is stopped as by its owner.
    this._applyBulkSwitch(bulkRunsOn(this.userConfig, readEnvAlias('LYNOX_BILLING_TIER')));
    const newProvider = this.userConfig.provider;
    // Re-sync the provider resolvers (openai tier-map + the hybrid tier_set) on
    // EVERY reload — a routing_mode/tier_set-only change carries no credential
    // delta but must still take effect. Idempotent; safe to call always; runs
    // before the client swap below.
    this._configureOpenAIResolver();
    // G1: `config.model` (the main-chat tier) is assigned from `default_tier`
    // in the ctor ONLY — re-sync it here so a runtime "Main chat model" change
    // (PUT /api/config { default_tier }) takes effect WITHOUT a process restart.
    // Clamped to `max_tier` (G3) so a user pick can't exceed the CP cost ceiling.
    // New sessions pick this up via `session._model`; open sessions keep their
    // persisted per-thread tier (no cache-prefix churn).
    this.config.model = resolveDefaultChatTier(this.userConfig);
    // Recreate API client if credentials or provider changed
    if (this.userConfig.api_key !== oldKey || this.userConfig.api_base_url !== oldBase || newProvider !== oldProvider) {
      // Provider switch: load new SDK if needed
      if (newProvider && newProvider !== oldProvider) {
        await initLLMProvider(newProvider);
      }
      this._recreateClient();
    } else if (JSON.stringify(candidateConfig) !== JSON.stringify(prevConfig)) {
      // Any other change still has to reach open sessions. A Session builds its Agent from this
      // config — the tools it may use (`disabled_tools`), its prompt, its context window — and
      // rebuilds only when `_configVersion` moves, which `_recreateClient` does for credential
      // changes alone. Without this, switching a tool off in Tool Toggles left it usable in every
      // open thread until something else rebuilt the agent. Compared as a whole rather than by a
      // list of fields: a field the build starts reading later is covered without an edit here.
      this._configVersion++;
    }
    // Tear down / bring up Bugsink on toggle transition. Without this, the
    // GDPR opt-out the Settings → Privacy toggle promises wouldn't hold —
    // Sentry would keep flushing breadcrumbs + the uncaughtException handler
    // would survive until process restart.
    await this._reconcileBugsink(oldBugsinkActive);
  }

  /**
   * Force-refresh the LLM client + openai tier resolver from the live config
   * + vault. Used by `/api/secrets/:slot` writes where only the vault changed
   * — `reloadUserConfig` skips `_recreateClient` because no config.json field
   * differs, so without this path the engine's `this.client` (used by KG
   * init + batch) would keep a stale key after a BYOK rotation.
   */
  async reloadCredentials(): Promise<void> {
    // Validate-before-commit (symmetric with `reloadUserConfig`): install the
    // candidate, gate it, roll back on refuse so a rejected endpoint never
    // survives in `this.userConfig`.
    const candidateConfig = loadConfig();
    const prevConfig = this.userConfig;
    this.userConfig = candidateConfig;
    // Wave 5d BYOK liability gate — defense-in-depth re-check (symmetric with
    // `reloadUserConfig` and the engine-boot gate). A vault rotation that
    // changes the resolved provider's base_url, or any code-path that lands
    // a non-allowlisted endpoint into `loadConfig()` output without going
    // through PUT /api/config, must still be blocked before the new LLM
    // client is built. Throws on `refuse`; caller catches.
    try {
      this._enforceEndpointAllowlist();
    } catch (e) {
      this.userConfig = prevConfig;
      throw e;
    }
    // This path installs a freshly loaded config as well, so the tools must read its egress
    // settings too (see `reloadUserConfig`).
    applyEgressSettings(this.userConfig, this._toolContext);
    setPersistentCaps(budgetCapsFromConfig(this.userConfig));
    // The fresh config may switch bulk runs too (a config.json edited by hand, then a secret
    // written): the tools and the ledger follow it here as in `reloadUserConfig`.
    this._applyBulkSwitch(bulkRunsOn(this.userConfig, readEnvAlias('LYNOX_BILLING_TIER')));
    if (this.userConfig.provider && this.userConfig.provider !== 'anthropic') {
      await initLLMProvider(this.userConfig.provider);
    }
    this._configureOpenAIResolver();
    this._recreateClient();
  }

  /** Toggle Bugsink based on the new config — extracted so `_initBootstrap` and `reloadUserConfig` share the bring-up path. */
  private async _initBugsink(): Promise<void> {
    const errorDsn = process.env['LYNOX_BUGSINK_DSN'] ?? this.userConfig.bugsink_dsn;
    const bugsinkEnabled = this.userConfig.bugsink_enabled !== false;
    if (!errorDsn || !bugsinkEnabled) return;
    // This runs before engine.db is open. An instance that holds an exact connection never
    // starts error reporting; `refuseDebug` turns it off for good once the marker is read.
    if (exactMarkerOnDisk()) return;
    try {
      const { initErrorReporting, installGlobalHandlers } = await import('./error-reporting.js');
      const errorReportingActive = await initErrorReporting(errorDsn);
      if (errorReportingActive) {
        installGlobalHandlers();
        // Subscribe to tool:end channel for automatic breadcrumbs
        const { channels: obsChannels } = await import('./observability.js');
        const { addToolBreadcrumb } = await import('./error-reporting.js');
        obsChannels.toolEnd.subscribe((msg: unknown) => {
          const data = msg as { name?: string; success?: boolean; duration?: number } | undefined;
          if (data?.name) {
            addToolBreadcrumb(String(data.name), Boolean(data.success), typeof data.duration === 'number' ? data.duration : 0);
          }
        });
      }
    } catch {
      // Bugsink init failed — non-critical, continue without it
    }
  }

  /** Compare desired Bugsink state against the prior active state and reconcile. */
  private async _reconcileBugsink(oldActive: boolean): Promise<void> {
    const newDsn = process.env['LYNOX_BUGSINK_DSN'] ?? this.userConfig.bugsink_dsn;
    const newActive = !!newDsn && this.userConfig.bugsink_enabled !== false;
    if (oldActive === newActive) return;
    if (newActive) {
      await this._initBugsink();
    } else {
      const { shutdownErrorReporting } = await import('./error-reporting.js');
      await shutdownErrorReporting();
    }
  }

  /** Update API key at runtime (e.g. after saving via web UI) and recreate the client. */
  setApiKey(key: string): void {
    this.userConfig.api_key = key;
    this._recreateClient();
  }

  private _recreateClient(): void {
    // Provider-aware key resolution: openai → MISTRAL_API_KEY slot, custom
    // → CUSTOM_API_KEY, anthropic → ANTHROPIC_API_KEY (+ legacy config.api_key
    // fallback). Vertex returns undefined — its auth is GCP OAuth.
    //
    // The pre-1.5.2 code always read the ANTHROPIC_API_KEY slot regardless
    // of provider, so a Mistral switch on a host without an Anthropic env
    // fallback authenticated the OpenAI adapter with an empty / wrong key
    // (production incident 2026-05-18).
    const apiKey = resolveProviderApiKey({
      provider: this.userConfig.provider,
      // The endpoint decides the slot. Without it, every `provider:'openai'`
      // endpoint (Mistral, Groq, Together, a local Ollama) would draw from the
      // same vault slot — i.e. a Mistral key would be bearer-tokened to Groq.
      apiBaseURL: this.userConfig.api_base_url,
      secretStore: this.secretStore,
      userConfig: this.userConfig,
    });
    // Mirror the resolved Anthropic key into process.env so secondary SDK
    // instances (llm-helper's `callForStructuredJson` for the api_setup
    // docs_url bootstrap, etc.) pick it up. Only for Anthropic — for
    // openai/custom the adapter consumes the key directly via constructor,
    // and we must NOT leak a Mistral/custom key into ANTHROPIC_API_KEY.
    // Those instances take no base URL of ours: they go to `ANTHROPIC_BASE_URL`, else to
    // api.anthropic.com. A key cleared for the configured proxy goes there only when it is
    // an Anthropic key. A copy the engine writes is recorded, so the resolver checks it as the
    // stored value it is and does not take it for a key the user set in the environment.
    if (
      apiKey && this.userConfig.provider === 'anthropic' &&
      (hasAnthropicKeyShape(apiKey) || !anthropicWireTargetsAnthropicApi(undefined)) &&
      process.env['ANTHROPIC_API_KEY'] !== apiKey
    ) {
      process.env['ANTHROPIC_API_KEY'] = apiKey;
      recordEngineAnthropicEnvCopy(apiKey);
    }
    // Vertex AI: resolve GCP credentials from env > vault > config
    const gcpProjectId = process.env['GCP_PROJECT_ID']
      ?? process.env['ANTHROPIC_VERTEX_PROJECT_ID']
      ?? this.secretStore?.resolve('GCP_PROJECT_ID')
      ?? this.userConfig.gcp_project_id;
    const gcpRegion = process.env['CLOUD_ML_REGION']
      ?? this.userConfig.gcp_region;
    this.client = createLLMClient({
      provider: this.userConfig.provider,
      apiKey,
      apiBaseURL: this.userConfig.api_base_url,
      gcpProjectId,
      gcpRegion,
      openaiModelId: this.userConfig.openai_model_id,
    });
    // Mirror of the registry-version pattern (see Session._registryVersion).
    // Long-lived Sessions check this at run() to decide whether their cached
    // Agent (which captured apiKey/baseURL/provider at construction) is stale.
    this._configVersion++;
    this._propagateProviderSwitch(apiKey);
  }

  /**
   * Snapshot Sessions compare against to detect a client swap or a config
   * change that happened after their Agent was built.
   * See `_configVersion` for the full rationale.
   */
  getConfigVersion(): number {
    return this._configVersion;
  }

  /**
   * Push the freshly created LLM client into Memory + KnowledgeLayer + the
   * unified-inbox classifier so any client recreation (UI provider-switch,
   * BYOK key rotation, vault reload) propagates instead of leaving stale
   * clients on the old provider — a GDPR / EU-residency leak path: Memory
   * consolidation + KG entity-extraction + HyDE retrieval + inbox classifier
   * all embed user content in LLM prompts.
   *
   * Inbox path (H-012): when the effective region (resolveInboxLlmRegion of
   * the new provider) differs from the bound region, the runtime is torn
   * down and re-bootstrapped — InboxRuntime closes over a region-pinned
   * LLMCaller at bootstrap time, so swapping the inner client in place is
   * not possible. The rebootstrap is async + fire-and-forget; tests +
   * shutdown await `_inboxRebootstrapInflight` for determinism.
   *
   * Setters are null-guarded for the pre-init case (early reloadCredentials
   * before `_initMemoryAndKnowledge` / `_initIntegrations`).
   */
  private _propagateProviderSwitch(apiKey: string | undefined): void {
    if (this.memory) {
      this.memory.setClient({
        apiKey,
        apiBaseURL: this.userConfig.api_base_url,
        provider: this.userConfig.provider,
        openaiModelId: this.userConfig.openai_model_id,
      });
    }
    if (this.knowledgeLayer) {
      this.knowledgeLayer.setAnthropicClient(this.client);
    }
    // Inbox classifier — gated on `_inboxRuntime` so the pre-`_initIntegrations`
    // path (constructor's _recreateClient via _initContextAndIdentity) is a
    // no-op. Once initialised, defer to the async helper so the await chain
    // doesn't leak into this sync method's signature.
    // One rebootstrap at a time: a switch while one runs (its drain, or its handover, when the new
    // runtime is already live) waits for it and then reads the region again. Two at once would
    // each lift the suspension and clear the in-flight mark the other still needs.
    const prev = this._inboxRebootstrapInflight;
    if (this._inboxRuntime || prev) {
      if (prev) this._inboxSwitchesWaiting += 1;
      const run = prev
        ? prev.catch(() => { /* logged by the rebootstrap */ }).then(() => {
          this._inboxSwitchesWaiting -= 1;
          return this._rebootstrapInboxOnProviderSwitch();
        })
        : this._rebootstrapInboxOnProviderSwitch();
      // run-group-starter: only clears the in-flight mark and reports no spend; the classifier
      // jobs a rebootstrap starts run outside any group (`ClassifierQueue._tryStart`).
      const inflight: Promise<void> = run.finally(() => {
        if (this._inboxRebootstrapInflight === inflight) this._inboxRebootstrapInflight = null;
      });
      this._inboxRebootstrapInflight = inflight;
    }
  }

  /**
   * The inbox classifier's Mistral key, and whether its spend is debited to the instance, for
   * the cold boot and the rebootstrap alike. The managed credit gate and debit apply to the
   * pool's spend only: on a pool tier, the US classifier (the pool's Anthropic client) and the
   * EU one on the pool's Mistral key. A classifier on the user's own key is not debited, as the
   * user already pays the provider for it and would pay twice.
   *
   * And the instance's language, for the reminder poller's title (`notice-language.ts`): set here
   * so the cold boot and the rebootstrap cannot hand the inbox different ones.
   */
  /**
   * What the inbox reads through the mail registry. `confirmAutoReply`: an envelope from Graph's
   * watch carries no headers, so for every follow-up from someone else the hook asks for the full
   * message, whose envelope reads the automatic-mail headers. Looked up at call time, so a provider
   * added or replaced later is the one asked. No provider: throw, and the hook reopens.
   */
  private _applyInboxMailLookups(bootOpts: Parameters<typeof import('../integrations/inbox/bootstrap.js').bootstrapInbox>[0]): void {
    bootOpts.confirmAutoReply = async (accountId, env) => {
      const provider = this._mailContext?.registry.get(accountId);
      if (!provider) throw new Error(`no mail provider for ${accountId}`);
      const message = await provider.fetch({ uid: env.uid, folder: env.folder });
      return message.envelope.isAutoReply;
    };
  }

  private _applyInboxKeyAndMeter(bootOpts: Parameters<typeof import('../integrations/inbox/bootstrap.js').bootstrapInbox>[0]): void {
    const { key, poolPays } = resolveInboxMistralKey(this.secretStore, process.env, poolSuppliesLLMKeys());
    if (key !== undefined) bootOpts.mistralApiKey = key;
    if (poolSuppliesLLMKeys() && (bootOpts.llmRegion !== 'eu' || poolPays)) bootOpts.meteredHost = this;
    bootOpts.language = () => this.config.language;
  }

  /**
   * Rebuild the inbox classifier runtime when a UI provider-switch crosses
   * the us/eu region boundary. Idempotent + region-gated: a same-region
   * rotation (BYOK refresh, Anthropic→Anthropic) short-circuits to avoid
   * the queue.drain() + reminder-poller restart cost. When the region
   * crosses, the old runtime is drained via `shutdown()` and a fresh one
   * is bootstrapped against the same MailStateDb + the current secret /
   * env config.
   *
   * Best-effort: any failure (mistral key missing post-switch, bootstrap
   * exception, etc.) is logged and leaves the engine without an inbox
   * runtime rather than crashing the whole engine — matching the
   * `_initIntegrations` posture for the cold-boot path.
   */
  /**
   * The inbound-mail hook around an inbox runtime. While a rebootstrap has the classifier
   * suspended, or a restore has closed the intake, it defers the mail instead of handing it to
   * the runtime (`InboundMailDeferred`): the watcher leaves it unseen for the next tick.
   */
  private _inboundMailHook(
    runtime: import('../integrations/inbox/bootstrap.js').InboxRuntime,
  ): (accountId: string, envelope: import('../integrations/mail/provider.js').MailEnvelope) => Promise<void> {
    return async (accountId, envelope) => {
      if (this._inboxIntakeClosed) throw new InboundMailDeferred('the engine is shutting down for a restore');
      if (this._inboxClassifierSuspended || this._inboxSwitchesWaiting > 0) throw new InboundMailDeferred('the inbox classifier is switching regions');
      // Discard the hook's outcome — the MailContext contract is
      // Promise<void>; only the inbox-internal cold-start path reads it.
      await runtime.hook(accountId, envelope);
    };
  }

  private async _rebootstrapInboxOnProviderSwitch(): Promise<void> {
    // A switch that waited for an earlier rebootstrap can start after a shutdown began: the
    // shutdown drains what it found, and a new runtime now would outlive it.
    if (this._inboxShutdownBegun) return;
    if (!this._inboxRuntime || !this._mailStateDb) return;
    const newRegion = resolveInboxLlmRegion({
      envOverride: process.env['LYNOX_INBOX_LLM_REGION'],
      provider: this.userConfig.provider,
      apiBaseURL: this.userConfig.api_base_url,
    });
    if (newRegion === this._inboxLlmRegion) return;
    // Privacy guard: suspend classification BEFORE we touch the old
    // runtime so any mail that lands during `await old.shutdown()` is
    // not fired into the US-bound closure. The wrapper installed below
    // (and in `_initIntegrations`) honors this flag by deferring the mail:
    // it stays unseen and the next polling cycle hands it to the NEW
    // EU-bound runtime.
    this._inboxClassifierSuspended = true;
    const old = this._inboxRuntime;
    // Whether the old runtime finished its drain within `REBOOTSTRAP_INBOX_DRAIN_MS`. If not, what
    // it still holds goes to the new runtime once that is wired (`_retireInboxRuntime`).
    let drained = false;
    try {
      // Detach the live runtime first so any concurrent mail arrival
      // doesn't see a half-disposed instance.
      this._inboxRuntime = null;
      this._inboxRetiringRuntime = old;
      drained = await settlesWithinMs(old.shutdown().catch(() => { /* best-effort drain */ }), REBOOTSTRAP_INBOX_DRAIN_MS);
      if (drained) this._inboxRetiringRuntime = null;
      // Re-wire the MailContext hook (only present when a vault exists)
      // — without this, the watcher would keep firing into the disposed
      // runtime's hook closure. exactOptionalPropertyTypes forbids `=
      // undefined`, so `delete` is the correct idiom here.
      // The inbound hook is not removed but replaced by one that defers: without any hook the
      // watcher would count a mail arriving now as handled and mark it seen.
      if (this._mailContext) {
        this._mailContext.hooks.onInboundMail = async () => {
          throw new InboundMailDeferred('the inbox classifier is being replaced');
        };
        delete this._mailContext.hooks.onAccountAdded;
      }
      const { bootstrapInbox } = await import('../integrations/inbox/bootstrap.js');
      const rawMode = process.env['LYNOX_INBOX_SENSITIVE_MODE'];
      const sensitiveMode = rawMode === 'mask' || rawMode === 'allow' ? rawMode : 'skip';
      const folderBlacklistRaw = process.env['LYNOX_INBOX_FOLDER_BLACKLIST'] ?? '';
      const folderBlacklist = new Set(
        folderBlacklistRaw.split(',').map((s) => s.trim()).filter(Boolean),
      );
      const disabledAccounts = inboxDisabledAccounts();
      const bootOpts: Parameters<typeof bootstrapInbox>[0] = {
        mailStateDb: this._mailStateDb,
        anthropicClient: this.client,
        crm: this._crm,
        sensitiveMode,
        llmRegion: newRegion,
        requireUsAck: process.env['LYNOX_INBOX_REQUIRE_PRIVACY_ACK'] === '1',
        privacyAck: process.env['LYNOX_INBOX_PRIVACY_ACK'] === '1',
      };
      if (folderBlacklist.size > 0) bootOpts.folderBlacklist = folderBlacklist;
      if (disabledAccounts.size > 0) bootOpts.disabledAccounts = disabledAccounts;
      bootOpts.notificationRouter = this._notificationRouter;
      const runHistoryForInbox = this.getRunHistory();
      if (runHistoryForInbox) bootOpts.runHistory = runHistoryForInbox;
      this._applyInboxKeyAndMeter(bootOpts);
      this._applyInboxMailLookups(bootOpts);
      const runtime = bootstrapInbox(bootOpts);
      if (this._mailContext) {
        this._mailContext.hooks.onInboundMail = this._inboundMailHook(runtime);
        this._mailContext.hooks.onAccountAdded = runtime.onAccountAdded;
        // Mark an inbox item `replied` when the user answers it in chat.
        this._mailContext.hooks.onOutboundSent = runtime.onOutboundReconcile;
        // What the classifier made of each mail, for mail_triage.
        this._mailContext.hooks.inboxLabelOf = runtime.inboxLabelOf;
        // The store as the inbox view reads it, for inbox_read.
        this._mailContext.hooks.inboxReader = runtime.inboxReader;
        // Waiting rules for inbox_rule_propose.
        this._mailContext.hooks.inboxRuleProposer = runtime.inboxRuleProposer;
      }
      this._inboxRuntime = runtime;
      this._inboxLlmRegion = newRegion;
      // New mail goes to the new runtime from here on; what the old one still holds follows it.
      this._inboxClassifierSuspended = false;
      if (!drained) await this._retireInboxRuntime(old, (payload) => runtime.queue.enqueue(payload));
    } catch (err) {
      // Same posture as the cold-boot path — surface but don't crash. Without a runtime there is
      // no hook, as on a cold boot whose inbox failed: the deferring one would hold the mail back
      // until the next restart.
      if (this._mailContext) delete this._mailContext.hooks.onInboundMail;
      console.error(
        '[lynox] Inbox classifier rebootstrap on provider-switch failed — '
        + 'classifier disabled until next restart:',
        processErrorText(err, true),
      );
      // No runtime to hand over to: what the old one still holds is surfaced as a failed
      // classification, still within the bound.
      if (!drained) await this._retireInboxRuntime(old, () => false);
    } finally {
      // Always clear: a mid-flight bootstrap failure must not leave the
      // engine with suspension stuck on (mail would silently pile up).
      this._inboxClassifierSuspended = false;
    }
  }

  /**
   * End a runtime the rebootstrap replaced that did not finish its drain in time: its waiting jobs
   * go to `handOver` at once, its running jobs get `REBOOTSTRAP_INBOX_HANDOVER_MS` and are then
   * cut off and go there too (`HandedOverError`). A shutdown meanwhile finds it as the retiring
   * runtime and drains it its own way.
   */
  private async _retireInboxRuntime(
    old: import('../integrations/inbox/bootstrap.js').InboxRuntime,
    handOver: (payload: import('../integrations/inbox/runner.js').InboxQueuePayload) => boolean,
  ): Promise<void> {
    const now = Date.now();
    try {
      await old.shutdown({ within: { classifyUntil: now, cutOffAt: now + REBOOTSTRAP_INBOX_HANDOVER_MS }, handOver });
    } catch { /* best-effort */ }
    if (this._inboxRetiringRuntime === old) this._inboxRetiringRuntime = null;
  }

  async init(): Promise<this> {
    this._startedAt = Date.now();
    // Before anything opens a connection: no launch flag may lower the TLS floor (tls-floor.ts).
    pinTlsFloor();
    await this._initBootstrap();
    await this._initPersistence();
    await this._initContextAndIdentity();
    await this._initKnowledge();
    await this._initCoreTools();
    await this._initIntegrations();
    await this._initPipelineAndBackup();
    this._scheduleStartupReap();
    return this;
  }

  /**
   * Reap deactivated/retired rows once per process start, in addition to the
   * every-{@link AUTO_GC_INTERVAL}-runs trigger in {@link incrementRunCount}.
   *
   * That trigger is `runCount % 50`, and `runCount` is an in-memory field that resets
   * to 0 on every restart. An instance that does fewer than fifty runs between restarts
   * therefore never reaps anything — measured on a production instance: 288 rows sat
   * deactivated in `agent-memory.db` (28% of the table) with the file untouched for
   * nine days. Making a restart itself a trigger closes the hole exactly where it
   * opened: the counter resets on restart, so the restart has to do the work.
   *
   * Reap only — deliberately NOT `runGraphGc`, which also runs cross-scope memory
   * CONSOLIDATION. Merging a user's memories is not something a reboot should do
   * silently; that stays on the run-count path where it is today.
   */
  private _scheduleStartupReap(): void {
    void runStartupReap(this.knowledgeLayer).then(({ error }) => {
      // Reported rather than swallowed. A maintenance step whose failure is invisible is
      // exactly how the original gap survived unnoticed for as long as it did.
      if (error !== null) process.stderr.write(`[lynox] startup reap failed: ${String(error)}\n`);
    });
  }

  /** Debug logging, LLM provider SDK, Bugsink error reporting. Extracted from `init()` so each phase reads as a discrete bring-up step instead of one 622 LoC method. */
  private async _initBootstrap(): Promise<void> {
    // Activate debug logging early (before any channel publishing)
    initDebugSubscriber();

    // Wave 5d BYOK liability gate: when the active config (env-driven boot
    // path included) points the LLM at a host outside lynox's vetted
    // sub-processor list, refuse to start unless the operator explicitly
    // accepts controller responsibility via LYNOX_CUSTOM_ENDPOINT_ACCEPTED.
    // Implementation note: we treat *any* configured `api_base_url` as the
    // surface to police (covers ANTHROPIC_BASE_URL env, eu-sovereign Mistral
    // override, BYOK custom providers). Allowlisted endpoints (the Mistral
    // host bound by the eu-sovereign toggle, localhost, RFC1918 LAN, the
    // curated provider set) pass silently.
    this._enforceEndpointAllowlist();

    // Initialize LLM provider SDK if using vertex/custom/openai
    const provider = this.userConfig.provider;
    if (provider && provider !== 'anthropic') {
      await initLLMProvider(provider);
      if (provider === 'vertex') {
        // Recreate client after Vertex SDK is loaded
        this._recreateClient();
      }
    }
    // Register the openai tier→model resolver. Without this, code paths that
    // resolve a `ModelTier` via `getModelId(tier, 'openai')` emit Anthropic
    // IDs that downstream endpoints (Mistral, OpenAI, …) reject.
    this._configureOpenAIResolver();
    // Re-derive the default main-chat tier now that the hybrid tier-set
    // resolver is configured: the ctor derivation ran before setTierSetResolver,
    // so under a model blocklist it judged the BASE provider mapping and could
    // conservatively downgrade a tier whose hybrid slot model is actually
    // permitted. Only when the ctor derived the tier itself — an explicit
    // caller-supplied `config.model` is never clobbered. No blocklist → same
    // value as the ctor (byte-identical default path).
    if (this._modelDerivedFromDefaultTier) {
      this.config.model = resolveDefaultChatTier(this.userConfig);
    }

    // Initialize Bugsink error reporting. Gated by:
    //   - bugsink_enabled config flag (UI toggle; default unset = legacy
    //     DSN-only behaviour, opt-in on self-host)
    //   - LYNOX_BUGSINK_DSN env var OR config.bugsink_dsn (sink endpoint)
    // Managed deployments pre-configure the DSN; the toggle still honours
    // GDPR Art. 21 opt-out for managed users.
    await this._initBugsink();
  }

  /**
   * Wave 5d BYOK liability gate — shared between engine boot AND runtime
   * config-reload paths (`reloadUserConfig` / `reloadCredentials`).
   *
   * Refuses to proceed when `userConfig.api_base_url` points at a host outside
   * lynox's vetted sub-processor allowlist UNLESS the operator has set
   * `LYNOX_CUSTOM_ENDPOINT_ACCEPTED=true`. When the flag is set we emit a
   * one-time stderr warning carrying the host + the canonical disclosure text
   * so the acceptance leaves an audit trail.
   *
   * No-ops when the config has no `api_base_url` — that's the standard
   * Anthropic-via-default-host case (covered by the lynox DPA without
   * disclosure capture).
   *
   * Self-host vs Managed scope:
   *  - Self-host (BYOK / unmanaged): the operator IS the controller so this
   *    gate captures their acceptance of the third-party-processor relationship.
   *  - Managed: the control plane only injects allowlisted hosts
   *    (api.anthropic.com / api.mistral.ai under the eu-sovereign toggle), so
   *    the gate evaluates to `allowlisted` and the warning never fires for
   *    paying managed tenants.
   *
   * Defense-in-depth: also invoked from `reloadUserConfig` + `reloadCredentials`
   * to plug the bypass surface where a non-UI mutation path (config.json edit
   * + SIGHUP, vault rotation, future admin tooling) could install a
   * non-allowlisted `api_base_url` without re-evaluating the gate. The HTTP
   * `PUT /api/config` handler additionally pre-checks via `evaluateEndpointBootGate`
   * so it can return a clean 400 without exception-as-control-flow — but if
   * any future caller bypasses that pre-check, this gate still catches it
   * before the LLM client is rebuilt.
   *
   * Both call-sites (init + reload) handle the throw differently:
   *  - init(): the throw bubbles out of `_initBootstrap` and aborts startup;
   *    `cli/start.ts` converts init() rejections to a non-zero exit code.
   *  - reload paths: the throw bubbles to whoever called the reload (HTTP
   *    handler, admin API, SIGHUP path) which is expected to catch + surface
   *    a controlled response without crashing the engine process.
   *
   * Decision logic + message wording live in `llm/endpoint-allowlist.ts` so
   * `endpoint-boot-gate.test.ts` can pin the contract without instantiating
   * an Engine.
   */
  /**
   * True if `baseUrl`'s host has a server-persisted disclosure acceptance in
   * the user config (`accepted_custom_endpoints`). Such a host was explicitly
   * accepted through the PUT /api/config gate (the sole path that can ADD an
   * entry — it requires `confirm_custom_endpoint`), so it counts as accepted
   * at reload/boot too, NOT only when the `LYNOX_CUSTOM_ENDPOINT_ACCEPTED`
   * env flag is set. This is what makes a UI/API custom-endpoint save reload
   * cleanly instead of throwing; the gate that guards ADDING a host is
   * unchanged, so this cannot be used to bypass acceptance.
   */
  private _isPersistedAcceptedEndpoint(baseUrl: string | undefined): boolean {
    if (!baseUrl) return false;
    const accepted = this.userConfig.accepted_custom_endpoints;
    if (!accepted || accepted.length === 0) return false;
    try {
      const host = new URL(baseUrl).hostname;
      return accepted.some((e) => e.host === host);
    } catch {
      return false;
    }
  }

  private _enforceEndpointAllowlist(): void {
    const baseUrl = this.userConfig.api_base_url;
    const acceptedFlag = this._isPersistedAcceptedEndpoint(baseUrl)
      ? 'true'
      : process.env['LYNOX_CUSTOM_ENDPOINT_ACCEPTED'];
    const decision = evaluateEndpointBootGate(baseUrl, acceptedFlag);
    if (decision === 'skip' || decision === 'allowlisted') return;
    if (decision === 'refuse') {
      const msg = buildBootRefusalMessage(baseUrl ?? '');
      process.stderr.write(msg + '\n');
      // Throw rather than process.exit(1) so test harnesses can intercept
      // the boot refusal without slaughtering the test runner; production
      // bootstrappers (cli/start.ts) already convert init() rejections to
      // a non-zero exit. Reload-path callers catch this and convert it
      // into a 400 response (see http-api.ts PUT /api/config).
      throw new Error(msg);
    }
    // decision === 'accepted'
    process.stderr.write(buildBootAcceptedWarning(baseUrl ?? '') + '\n');
  }

  /**
   * Bring the global openai-compat tier→model resolver in sync with the
   * active user config. Called from `_initBootstrap` and `reloadUserConfig`
   * so a UI-toggled provider switch (e.g. standard ↔ eu-sovereign) takes
   * effect without a process restart.
   */
  private _configureOpenAIResolver(): void {
    const map = this.userConfig.provider === 'openai'
      ? getOpenAIModelMap(this.userConfig.api_base_url)
      : null;
    const fallback = this.userConfig.provider === 'openai'
      ? this.userConfig.openai_model_id ?? null
      : null;
    setOpenAIModelResolver({ map, fallbackModelId: fallback });
    // Sync the config-aware `balanced` Sonnet override (default Sonnet 4.6 →
    // opt-in Sonnet 5). resolveBalancedModel returns a validated served Sonnet
    // id (or the 4.6 default), so an unset/invalid config is a no-op. Same
    // bootstrap+reload seam so a UI/CP flip takes effect without a restart.
    setBalancedModelResolver(resolveBalancedModel(this.userConfig));
    // Sync the hybrid Tier-Set resolver too, so a routing_mode/tier_set change
    // takes effect at bootstrap + reload without a restart (same hook). For
    // hybrid we enrich each slot with its provider's vault key at this seam so
    // a cross-provider slot authenticates WITHOUT the key ever being persisted
    // to config.json (keys stay in the vault).
    const tierSet = this.userConfig.routing_mode === 'hybrid' && this.userConfig.tier_set
      ? this._enrichTierSetCreds(this.userConfig.tier_set)
      : this.userConfig.tier_set;
    setTierSetResolver({
      routingMode: this.userConfig.routing_mode,
      tierSet,
    });
  }

  /**
   * The user's background-task model as a run will use it: admitted at config load
   * (`admitBackgroundModel` — a refused choice is already gone) and, when it names a
   * provider other than the base, given that provider's key from env > vault, in
   * memory only, the way a `tier_set` slot is. `undefined` when the user has not
   * chosen one, and background runs then use `worker_profile` as before.
   */
  getBackgroundSlot(): import('../types/index.js').TierSlot | undefined {
    const slot = this.userConfig.background_model;
    if (!slot) return undefined;
    const base = this.userConfig.provider ?? 'anthropic';
    return enrichSlotCreds(slot, base, (provider, apiBaseURL) =>
      resolveProviderApiKey({ provider, apiBaseURL, secretStore: this.secretStore, userConfig: this.userConfig }),
    );
  }

  /**
   * Resolve per-slot credentials for a hybrid Tier-Set from the vault (env >
   * vault), in-memory only. A SAME-provider slot is left untouched so
   * `clientForTierSnapshot` keeps reusing the ambient client + its key
   * (byte-parity). A CROSS-provider slot with no explicit key gets the target
   * provider's vault key injected (e.g. a `fast→Mistral` slot picks up
   * `MISTRAL_API_KEY`), so the UI never has to store API keys in config.json —
   * it persists only `{provider, model_id, api_base_url}` and the key lives in
   * the vault under its canonical per-provider slot.
   */
  private _enrichTierSetCreds(
    tierSet: import('../types/index.js').TierSet,
  ): import('../types/index.js').TierSet {
    const base = this.userConfig.provider ?? 'anthropic';
    return enrichTierSetCreds(tierSet, base, (provider, apiBaseURL) =>
      resolveProviderApiKey({ provider, apiBaseURL, secretStore: this.secretStore, userConfig: this.userConfig }),
    );
  }

  /** RunHistory, ThreadStore, PromptStore, SecurityAudit, persistent budget + HTTP rate limits. Extracted from `init()` so each phase reads as a discrete bring-up step instead of one 622 LoC method. */
  private async _initPersistence(): Promise<void> {

    // Load the vault key into the env BEFORE constructing the persistence stores.
    // RunHistory + EngineDb derive their at-rest encryption key once, at
    // construction; initSecrets (which used to be the first caller) runs AFTER
    // this phase, so on self-hosted (key in ~/.lynox/vault.key, not exported)
    // both stores would otherwise capture no key and write plaintext. Idempotent.
    ensureVaultKey();
    // A key that does not open the vault on disk stops the start here, before any store below
    // opens or writes under it (`assertVaultKeyOpensVault`).
    assertVaultKeyOpensVault();

    // Initialize run history (optional — fails gracefully)
    try {
      // The boot alone sets a corrupt store aside and starts on an empty one; every other opener
      // keeps the file and throws (the stores' default).
      this.runHistory = new RunHistory(undefined, undefined, { onCorruption: 'recreate' });
      this._toolContext.runHistory = this.runHistory;
    } catch (err) {
      process.stderr.write(`[lynox] RunHistory init failed: ${err instanceof Error ? err.message : String(err)} — history, threads, and tasks will be unavailable\n`);
      this.runHistory = null;
    }

    // Debug-capture retention: once now and then hourly, whatever the capture setting says.
    // Capture is switched on for one report and off again, so a prune that waited for the next
    // capture would never come. Not tied to the PromptStore timer below, which only exists when
    // that store initialises.
    this._pruneWireCaptures();
    this._wireRetentionTimer = setInterval(() => this._pruneWireCaptures(), 60 * 60_000);
    this._wireRetentionTimer.unref();

    // Foundation Rework v2: open the consolidated engine.db store alongside the
    // legacy DBs. A failure here must not break engine BOOT (chat/browse still
    // run) — but post-S3f engine.db is the SOLE authority for the verb layer
    // (trigger + workflow definitions), so on failure that automation surface is
    // unavailable (verb reads degrade to empty, writes throw — see setVerbGraph
    // wiring below). The subject-graph reads it also backs stay flag-gated.
    try {
      this.engineDb = new EngineDb(undefined, undefined, { onCorruption: 'recreate' });
    } catch (err) {
      process.stderr.write(`[lynox] EngineDb init failed: ${err instanceof Error ? err.message : String(err)} — subject-graph store unavailable\n`);
      this.engineDb = null;
    }
    // Where the one-shot import of the API profile files stands, mapped directly after the open:
    // whether this open replaced a corrupt engine.db is known only now, and a start stopped before
    // the import must not leave the next one to take files as new that were imported into the
    // database that was lost. Recorded in engine.db; the import reads it (`_initCoreTools`).
    if (this.engineDb !== null) {
      const { mapFlatImportState } = await import('./api-store.js');
      this._flatImportState = mapFlatImportState(getLynoxDir(), join(getLynoxDir(), 'apis'), this.engineDb);
    }

    // Onboarding Wave 1: the flag store rides engine.db unconditionally (it does NOT
    // gate on `durable_memory_enabled` — onboarding runs regardless of DK). Null only
    // when engine.db is unavailable, in which case the HTTP/flow layer fails open.
    this._onboardingFlagStore = this.engineDb ? new OnboardingFlagStore(this.engineDb) : null;
    // The actor trail rides engine.db as well (v22), for the same reason: it is always opened.
    this._toolContext.auditLog = this.engineDb ? new AuditLog(this.engineDb.getDb()) : null;
    // How long the trail keeps a row (audit-retention.ts): once now and then hourly, so the first
    // row is deleted on the day it turns 365 days old, whether or not anyone acts on the instance.
    if (this.engineDb !== null) {
      this._sweepAuditLog();
      // run-group-starter: boot code, before any run exists; the sweep reports no spend.
      this._auditRetentionTimer = setInterval(() => this._sweepAuditLog(), 60 * 60_000);
      this._auditRetentionTimer.unref();
    }
    // And the end of each mandate (v24), which a later reader checks without a request.
    this._mandateEnds = this.engineDb ? new MandateEnds(this.engineDb.getDb()) : null;
    // And the plugin doors the owner lets be treated like other writes (v111): every reading of a
    // write takes them from here (`setPluginDoorAllowSource`). Without engine.db none is allowed.
    this._pluginDoorAllows = this.engineDb ? new PluginDoorAllowStore(this.engineDb.getDb()) : null;
    if (this._pluginDoorAllows !== null) {
      const doors = this._pluginDoorAllows;
      this._pluginDoorAllowSource = () => doors.snapshot();
      setPluginDoorAllowSource(this._pluginDoorAllowSource);
    }
    this._toolContext.mandateEnds = this._mandateEnds;
    // And the live generation of the owner's sessions (v74). Published for the web UI, which runs in
    // this process on a managed instance and checks the same generation (`readSessionToken`).
    const ownerMirror = join(getLynoxDir(), 'owner-sessions-generation');
    this._ownerSessions = this.engineDb ? new OwnerSessions(this.engineDb.getDb(), { mirrorPath: ownerMirror }) : null;
    if (this._ownerSessions !== null) {
      const sessions = this._ownerSessions;
      // A recreated engine.db starts again at generation 0, and a cookie of an earlier generation
      // could match it by chance. Raised past every generation an end could have reached (a counter
      // of ends, far below the clock in milliseconds), every session from before this boot ends.
      if (this.engineDb?.recreated === true) sessions.raiseTo(Date.now());
      // Reads engine.db on each call; once it is closed the call throws, and the web UI refuses.
      (globalThis as Record<symbol, unknown>)[OWNER_SESSIONS_GENERATION_KEY] = () => sessions.generation();
    } else {
      // engine.db failed to open: a generation of this boot alone, kept in memory: the clock in
      // milliseconds, which no cookie from before carries short of the same millisecond. Every cookie
      // from before is refused and a login mints this one, in the engine and, published the same, in
      // the web UI; the next boot without engine.db asks for one more login. A web UI in a process of
      // its own sees nothing published and mints 0, so it cannot sign in on such a boot.
      const bootGeneration = Date.now();
      this._ownerSessionsFallback = bootGeneration;
      (globalThis as Record<symbol, unknown>)[OWNER_SESSIONS_GENERATION_KEY] = () => bootGeneration;
      process.stderr.write('[lynox] engine.db is unavailable: an end of the owner sessions cannot be stored or read on this boot\n');
    }
    // And the owner's releases of vault names to profiles a mandate wrote (v27).
    this._toolContext.secretReleases = this.engineDb ? new SecretReleases(this.engineDb.getDb()) : null;
    // The exact (Shopify) clearance: asked of the control plane once per boot, recorded in
    // engine.db's marker (v38). Not provisioned (no managed env) means it never clears.
    // Its debug paths close for good at the first set and, on every later boot, here (S3, E4).
    // Both markers are kept in history.db as well (cut S3-E, `history-markers.ts`), with the
    // threads, so an engine.db set aside on corruption or older than history.db does not open
    // what it held. The exact copy only on a provisioned instance: on a self-hosted one the
    // marker is never set, and a copy found there came from elsewhere. With the control-plane env
    // incomplete this boot it is read (any row holds) and not written.
    const historyDb = this.runHistory?.getDb() ?? null;
    const containmentMirror = historyDb ? new ContainmentMirror(historyDb) : null;
    this._containmentMirror = containmentMirror;
    const controlPlane = controlPlaneFromEnv();
    const exactMirror = historyDb && isProvisionedInstance() ? new ExactMirror(historyDb, controlPlane?.instanceId ?? null) : null;
    if (this.engineDb) {
      const db = this.engineDb;
      syncExactMarker(db, exactMirror);
      const marker = exactMarkerOf(db, exactMirror);
      this._toolContext.exactClearance = new ExactClearance(controlPlane, marker, { onMarkerSet: () => { refuseDebug(); } });
      this._toolContext.storeBindingDigest = (id, origin, value) => db.storeBindingDigest(id, origin, value);
      // And which threads and bulk runs a store connection was attached for (v40). A chat the copy
      // holds and engine.db lost comes back first, at the unknown store host (v98), before the copy
      // is brought up to date from engine.db.
      restoreUnknownHosts(containmentMirror, db.getDb());
      syncContainmentMirror(containmentMirror, db.getDb());
      const containment = new Containment(db.getDb(), containmentMirror, () => this._runExecutor);
      this._toolContext.containment = containment;
      // And the erasure of one store connection's contained data (v93), resumed below at boot.
      this._toolContext.containmentErasure = new ContainmentErasure({
        db: db.getDb(),
        mirror: containmentMirror,
        apiStore: () => this._apiStore,
        // An entry the import could not read is still a file there; the profiles are in engine.db.
        apisDir: () => join(getLynoxDir(), 'apis'),
        containment: () => containment,
        secretStore: () => this.secretStore,
        runs: () => this._runExecutor,
        planRuns: () => this._workerLoop,
        bulk: () => (this.engineDb ? {
          triggers: new TriggerStore(this.engineDb),
          ledger: this._bulkLedgerIfOn ? erasureBulkLedger(this._bulkLedgerIfOn) : null,
        } : null),
        historyDb: () => this.runHistory?.getDb() ?? null,
        sinks: () => this.getContainedSinks(),
        // The owner hears of an erasure that failed without opening anything.
        onFailed: (id) => this._erasureNotifier().failed(id),
      });
      if (exactHeldAtBoot(isExactHeld(marker), exactMirror)) refuseDebug();
    } else {
      this._toolContext.exactClearance = null;
      this._toolContext.storeBindingDigest = null;
      // Reads only: without engine.db nothing can be contained, but history.db's copy still answers.
      this._toolContext.containment = containmentMirror ? new Containment(null, containmentMirror) : null;
      this._toolContext.containmentErasure = null;
      // No engine.db, no readable marker: fail-closed.
      if (isExactHeld(null)) refuseDebug();
    }
    // And where each of the owner's vault secrets may go (v41).
    this._toolContext.vaultNameBindings = this.engineDb ? new VaultNameBindings(this.engineDb.getDb()) : null;

    // Foundation Rework v2 (S3f): wire the engine.db verb-layer stores onto
    // RunHistory (built above, before engine.db — hence a setter, not a ctor arg).
    // engine.db is now the SOLE authority for trigger + workflow definitions (the
    // legacy history.db path was dropped in mig v44). If engine.db failed to open,
    // the stores stay null: verb READS degrade to empty/undefined (a read
    // under-fires the money-path, the safe direction) while verb WRITES throw a
    // clear "engine.db unavailable" error rather than silently no-op'ing into
    // false success. The automation surface is honestly unavailable, not a silent
    // black hole. Tasks still mirror additively (legacy-authoritative until S4).
    if (this.runHistory && this.engineDb) {
      // Wrap the wiring like the EngineDb/RunHistory inits above: a throw while
      // constructing the stores must not break engine boot. On failure the stores
      // stay inert (setVerbGraph never reassigns _workflowStore, so it stays null).
      try {
        // S4a: pass the subject-graph flag so the task read-cutover + the mirror's
        // assignee→subject resolution activate only when the tenant is flag-ON.
        this.runHistory.setVerbGraph(this.engineDb, this.userConfig.subject_graph_enabled === true);
      } catch (err) {
        process.stderr.write(`[lynox] verb-graph wiring failed: ${err instanceof Error ? err.message : String(err)} — verb stores inert\n`);
      }

      // B1 self-heal — copy the legacy history.db verb DEFINITIONS (saved workflows +
      // triggers + tasks) into engine.db. mig v44 is now non-destructive (the legacy
      // rows stay dormant), so on a v1.22.0→v2.0.0 upgrade this boot copy is the ONLY
      // thing that carries the pre-cutover automation surface forward — reads were cut
      // to engine.db (S3f trigger/workflow, S4a tasks), which is still empty on the
      // upgrade boot. Gated exactly-once by the engine.db marker so a definition
      // DELETED after the upgrade is never resurrected from the still-present legacy
      // rows; it also re-runs after an engine.db recreate (self-heal). A failure must
      // NOT break boot — the marker stays 0 and the next boot retries.
      if (!this.engineDb.isVerbBackfillDone()) {
        try {
          const { VerbGraphBackfill } = await import('./verb-graph-backfill.js');
          const counts = new VerbGraphBackfill(this.engineDb, this.runHistory.getDb())
            .run({ resolveAssignee: this.userConfig.subject_graph_enabled === true });
          this.engineDb.markVerbBackfillDone();
          if (counts.workflows + counts.triggers + counts.tasks > 0) {
            process.stderr.write(
              `[lynox] verb-graph backfill: migrated ${counts.workflows} workflow(s), ` +
              `${counts.triggers} trigger(s), ${counts.tasks} task(s) legacy→engine.db\n`,
            );
          }
        } catch (err) {
          process.stderr.write(`[lynox] verb-graph backfill failed: ${err instanceof Error ? err.message : String(err)} — legacy verb defs NOT migrated; retry next boot\n`);
        }
      }

      // Move 1 (PRD §4.1): forward-migrate every stored workflow-definition blob
      // to the current content-schema version. Runs AFTER the verb backfill so
      // legacy defs just copied from history.db are migrated too. Unlike the
      // backfill this needs NO exactly-once marker — it is per-blob version-gated
      // (the version stamp lives inside each blob), so a re-run is a cheap no-op
      // scan and it self-heals after an engine.db recreate. A failure must NOT
      // break boot; the next boot retries (idempotent).
      try {
        const migrated = this.runHistory.migrateWorkflowContentSchema();
        if (migrated.migrated > 0) {
          process.stderr.write(`[lynox] workflow content-schema: migrated ${migrated.migrated}/${migrated.scanned} definition(s)\n`);
        }
      } catch (err) {
        process.stderr.write(`[lynox] workflow content-schema migration failed: ${err instanceof Error ? err.message : String(err)} — retry next boot\n`);
      }

      // The workflow stamps from before the digest get theirs, once per engine.db (marker v69),
      // AFTER the backfill and the content migration so it sees the definitions as they run.
      // A failure leaves the marker at 0 and every stamp without a digest not holding: those
      // workflows wait for the owner (fail closed) until a later boot passes.
      try {
        const stamped = this.runHistory.stampExistingWorkflows();
        if (stamped !== null && stamped > 0) process.stderr.write(`[lynox] workflow stamps: ${stamped} definition(s) bound to their steps\n`);
      } catch (err) {
        process.stderr.write(`[lynox] workflow stamp pass failed: ${processErrorText(err)} — retry next boot\n`);
      }
    }

    // Initialize thread store (shares DB connection with RunHistory)
    if (this.runHistory) {
      try {
        const { ThreadStore } = await import('./thread-store.js');
        this._threadStore = new ThreadStore(this.runHistory.getDb());
        // Wired whatever the subject-graph flag says: the memory-writing tools read a chat's
        // private flag through it, and without a store they cannot see that a chat is private.
        // The tools that act on threads through it register only with the flag on (below).
        this._toolContext.threadStore = this._threadStore;
      } catch (err) {
        process.stderr.write(`[lynox] ThreadStore init failed: ${err instanceof Error ? err.message : String(err)}\n`);
        this._threadStore = null;
      }
    }

    // Provenance recovery backfill. The v47
    // `model_tier_source` column starts every pre-column thread at 'unknown'; this
    // one-shot pass labels a thread whose tier differs from the instance default as
    // a likely deliberate pick ('user'), recovering the real historical picks the
    // composer made before the column existed. It CANNOT be migration SQL — it needs
    // the per-instance `default_tier` (clamped like config.model at :362) + legacy
    // brand-name normalisation. Gated exactly-once by a history.db marker
    // (flag-independent — unlike the verb backfill it never touches engine.db). A
    // failure must NOT break boot: the marker stays 0 and the next boot retries.
    if (this.runHistory && !this.runHistory.isModelProvenanceBackfillDone()) {
      try {
        const defaultTier = clampTier(normalizeTier(this.userConfig.default_tier) ?? 'balanced', this.userConfig.max_tier);
        const labelled = this.runHistory.backfillModelTierSourceFromDefault(defaultTier);
        this.runHistory.markModelProvenanceBackfillDone();
        if (labelled > 0) {
          process.stderr.write(`[lynox] model-provenance backfill: labelled ${labelled} pre-column thread(s) as 'user'\n`);
        }
      } catch (err) {
        process.stderr.write(`[lynox] model-provenance backfill failed: ${err instanceof Error ? err.message : String(err)} — retry next boot\n`);
      }
    }

    // Initialize prompt store (shares DB connection with RunHistory)
    if (this.runHistory) {
      try {
        const { PromptStore } = await import('./prompt-store.js');
        this._promptStore = new PromptStore(this.runHistory.getDb());
        // Expire prompts left pending from a previous engine run — except the
        // ones a trigger is parked on, which are exactly the questions whose
        // answers are allowed to arrive in a later process (§0 A1/A2).
        this._promptStore.expireUnparked();
        // A mandate's question ends with its grant (§3.13 B4): on every sweep for a grant that
        // ran out, at once for a revoke. With no store of ends, every mandate counts as ended.
        // The sweep reads engine.db as well; it fails on its own, so a failure there leaves the
        // questions working and is tried again on the next sweep.
        const promptStore = this._promptStore;
        const mandateLive = (mandateId: string): boolean => liveIn(this._mandateEnds)(mandateId);
        const sweepEnded = (): void => {
          try {
            promptStore.expireEndedMandates(mandateLive);
          } catch (err: unknown) {
            process.stderr.write(`[lynox] closing ended mandates' questions failed: ${processErrorText(err)}\n`);
          }
        };
        sweepEnded();
        this._mandateEnds?.onRevoke(sweepEnded);
        // Periodic cleanup every 5 minutes
        this._promptCleanupTimer = setInterval(() => {
          this._promptStore?.expireOld();
          sweepEnded();
        }, 5 * 60_000);
      } catch (err) {
        process.stderr.write(`[lynox] PromptStore init failed: ${err instanceof Error ? err.message : String(err)}\n`);
        this._promptStore = null;
      }
    }

    // Initialize run registry (shares DB connection with RunHistory). On a clean
    // boot, any run still marked live in a previous process was killed by the
    // restart — sweep it to 'interrupted' so the client shows a banner + Retry
    // instead of going blind (no cross-restart resume).
    if (this.runHistory) {
      try {
        const { RunRegistry } = await import('./run-registry.js');
        this._runRegistry = new RunRegistry(this.runHistory.getDb());
        const swept = this._runRegistry.sweepInterrupted();
        if (swept > 0) process.stderr.write(`[lynox] run-registry: swept ${swept} interrupted run(s) from a previous process\n`);
      } catch (err) {
        process.stderr.write(`[lynox] RunRegistry init failed: ${err instanceof Error ? err.message : String(err)}\n`);
        this._runRegistry = null;
      }
      // Cost-history counterpart to the run-registry sweep above: flip any
      // orphaned 'running' rows in the runs table to 'failed' so their partial
      // spend counts and they stop showing as perpetually in-flight. Separate
      // try — a failure here must not blank out the registry sweep or boot.
      try {
        const sweptRuns = this.runHistory.sweepStuckRuns();
        if (sweptRuns > 0) process.stderr.write(`[lynox] run-history: swept ${sweptRuns} orphaned running run(s) to failed\n`);
      } catch (err) {
        process.stderr.write(`[lynox] run-history sweep failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
      // The erasure sweep (PRD source-connection R8-3, and a deleted chat's cleanup): at boot,
      // after the runs a crash left `running` are ended, so they hold no record open; then every
      // 5 minutes, and from the delete that writes a record. Fails on its own, like the sweeps
      // above. The connection part needs engine.db and skips itself without it.
      this.sweepConnectionErasures();
      // run-group-starter: started once from init, outside any run; each pass only reads and
      // writes engine.db and history.db, records an audit row, withdraws deleted chats'
      // questions and unlinks their capture files, so it reaches no metered report.
      this._erasureSweepTimer = setInterval(() => this.sweepConnectionErasures(), ERASURE_SWEEP_INTERVAL_MS);
      this._erasureSweepTimer.unref?.();
      if (this.engineDb) this._toolContext.connectionErasureSweep = () => this.sweepConnectionErasures();
      // 2a/B4: the pipeline_runs counterpart — flip any workflow run still
      // 'running' at boot to the terminal 'interrupted' (its finalize never ran).
      // Separate try so a failure here can't blank the runs sweep above.
      try {
        const sweptPipelines = this.runHistory.sweepStuckPipelineRuns();
        if (sweptPipelines > 0) process.stderr.write(`[lynox] run-history: swept ${sweptPipelines} orphaned running workflow run(s) to interrupted\n`);
      } catch (err) {
        process.stderr.write(`[lynox] pipeline-run sweep failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
      // The run claims of `POST /api/workflows/:id/run` (PRD idempotency-bulk-first §3.1).
      // A claim with no `started_at` was held by a request that died before its run began,
      // and no such request can be alive at boot — without this sweep its key answers 409
      // for good, and a client that persisted the key could never run that workflow again.
      //
      // A claim WITH `started_at` is left standing on purpose, and the asymmetry is the
      // design: its run spent money, so the route must be able to READ that and answer from
      // it — replay a completed run, refuse one still running, refuse one whose outcome was
      // never recorded, and restart one that ended definitively. A release would be
      // indistinguishable from "nothing was spent".
      //
      // ⚠ "reads it and refuses" is what this said, and it is not what the route does: for
      // `failed` and `interrupted` it restarts and runs the workflow again. The sweep cannot
      // make that distinction anyway — it decides at boot, when the same claim could just as
      // well become the `completed` whose replay keeping it is what makes possible.
      //
      // Deliberately NOT ordered against the pipeline sweep above — this one reads only
      // `started_at`, so no run status that one rewrites can change the outcome.
      //
      // ⚠ "No such request can be alive at boot" holds for THIS process, and the premise is
      // worth naming: the sibling sweep reasons explicitly about one engine per DB. A second
      // process opening the same `history.db` would delete the first one's in-flight
      // unstarted claims, and then two requests could run under one key. Unreachable in the
      // shipped topology — the HTTP server listens only after `init()` returns, and there is
      // one production Engine — but it is a premise, not a property. Separate try, like its
      // siblings.
      try {
        const sweptClaims = this.runHistory.sweepUnstartedWorkflowRunClaims();
        if (sweptClaims > 0) process.stderr.write(`[lynox] run-history: released ${sweptClaims} run claim(s) that had spent nothing\n`);
      } catch (err) {
        process.stderr.write(`[lynox] run-claim sweep failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }

    // Initialize the resumable run-event buffer manager (pure in-memory, no DB).
    // Bridges the live gap between eager-persist checkpoints and "now" so a
    // reconnecting client can replay-then-tail in-flight activity (Tier 2).
    try {
      const { RunBufferManager } = await import('./run-buffer.js');
      this._runBufferManager = new RunBufferManager();
    } catch (err) {
      process.stderr.write(`[lynox] RunBufferManager init failed: ${err instanceof Error ? err.message : String(err)}\n`);
      this._runBufferManager = null;
    }

    // Initialize the run executor — the engine-owned concurrency cap + abort
    // registry for chat runs (Tier 2). Bounds how many runs execute at once
    // (cost/memory blast) and lets a run be aborted by id from any connection
    // (DELETE /api/runs/:runId). Execution itself stays in the HTTP handler
    // (headless after disconnect, PR-C); this is the global accounting seam.
    try {
      const { RunExecutor, DEFAULT_MAX_CONCURRENT_RUNS } = await import('./run-executor.js');
      const cap = this.userConfig.max_concurrent_runs;
      this._runExecutor = new RunExecutor(
        typeof cap === 'number' && cap > 0 ? cap : DEFAULT_MAX_CONCURRENT_RUNS,
      );
    } catch (err) {
      process.stderr.write(`[lynox] RunExecutor init failed: ${err instanceof Error ? err.message : String(err)}\n`);
      this._runExecutor = null;
    }

    // What a mandate is running ends with its grant (§3.13 B8): its chat runs, the worker runs it
    // started or whose question it answered, and the run tails it follows. Every 5 minutes for a
    // grant that ran out, at once when a revoke is recorded. Nothing runs at boot, so there is no
    // boot sweep. Each part fails on its own and is tried again on the next sweep.
    // A plan with a proven ended member pauses (`plan-pause.ts`) — at boot as well, before the
    // worker starts and before the server listens, so a plan from before the upgrade whose mandate
    // ended meanwhile is paused before anything can start it. And inside the login that extends an
    // ended grant, before that login commits: otherwise the extension would make the plan live again.
    this.pausePlansOfEndedMandates();
    this._mandateEnds?.onExtendAfterEnd((mandateId, before, nowS, email) => {
      const db = this.engineDb?.getDb();
      if (db === undefined) return;
      pauseEndedPlans({ db, endOf: (id) => (id === mandateId ? before : undefined), onlyMandate: mandateId, onlyMandateEmail: email, nowS, closedPromptOf: (id) => this.closedPromptOf(id) });
      // A run of a plan paused here would go on until the next sweep, up to 5 minutes, with its
      // member live again and its connections open to it. So the parts that end runs follow at
      // once, outside the login's transaction, as on a revoke. They read what was committed: when
      // the login's transaction fails, the pause is gone with it and so is the reason to stop.
      // Outside any run group, as the sweeps are: ending runs belongs to no run.
      runOutsideGroup(() => queueMicrotask(() => this.endEndedMandateRuns()));
    });
    this._mandateEnds?.onRevoke(() => this.endEndedMandateRuns());
    // The revoke in the revoked person's trail. A throw is logged by `MandateEnds.revoke` and
    // undoes nothing: the end is already written and every later request is refused by it.
    this._mandateEnds?.onRevoke((mandateId) => {
      const log = this.getAuditLog();
      if (log !== null) recordMandateRevoked(log, mandateId);
    });
    this._runSweepTimer = setInterval(() => this.endEndedMandateRuns(), 5 * 60_000);
    this._runSweepTimer.unref?.();

    // Initialize security audit trail (subscribes to guard/security channels).
    // Started with or without RunHistory: it opens its own connection and creates its
    // table itself, so a RunHistory that failed for a reason of its own must not take it along.
    // When it cannot start, say so — running without it is not something to do in silence.
    try {
      const { SecurityAudit } = await import('./security-audit.js');
      this.securityAudit = new SecurityAudit();
    } catch (err) {
      process.stderr.write(`[lynox] Security audit trail unavailable: ${err instanceof Error ? err.message : String(err)}\n`);
      this.securityAudit = null;
    }

    // Configure persistent budget caps, HTTP rate limits and the egress policy.
    // Called with or without RunHistory. Without it the daily/monthly caps cannot be
    // checked and refuse every run (session-budget.ts), and the send-rate limits that
    // count against it refuse rather than send uncounted; the egress policy is applied regardless.
    // History subscriptions (toolEnd → recordToolCall) are set up per-Session in the constructor.
    configureBudgetAndRateLimits(this.runHistory, this.userConfig, this._toolContext);
  }

  /** Context resolution, workspace, briefing, secrets, API client recreate, user ID + scopes. Extracted from `init()` so each phase reads as a discrete bring-up step instead of one 622 LoC method. */
  private async _initContextAndIdentity(): Promise<void> {

    // Resolve context (CLI: project detection, others: explicit)
    // In sidecar mode the context's workspace is the label (D0); the mode was built with the tool context.
    this.context = resolveContext(this.config, this._toolContext.shellIsolation);

    // Non-CLI sources always get isolated workspace. A root or context directory the engine
    // cannot use stops the boot here, naming the path, instead of every upload quietly falling
    // back to inline text later.
    if (this.context && this.context.source !== 'cli') {
      ensureWorkspaceRoot();
      // Held from boot: backup, migration and the erasure reach the workspace only through it.
      // Opened before the context directory, so a root it refuses gets nothing made in it.
      workspaceAccess();
      const wsDir = ensureContextWorkspace(this.context);
      setTenantWorkspace(wsDir);
    }

    // Generate session briefing
    if (this.context) {
      const briefingResult = await generateInitBriefing(this.context, this.runHistory, this.activeScopes, this._toolContext.containment);
      this.briefing = briefingResult.briefing;
      this.currentManifest = briefingResult.manifest;
    }

    // Initialize secrets
    const secretResult = initSecrets(this.userConfig);
    this.secretVault = secretResult.vault;
    this.secretStore = secretResult.store;
    // From the moment the store exists, a token of a connection whose mandate has ended is not
    // handed out, to anyone. Set here, not after the profiles load: a guard set at the end of that
    // block is never set when the block throws.
    this.secretStore?.setResolveGuard((name) => this.resolveGuard(name));
    this.secretsBriefing = secretResult.secretsBriefing;
    for (const part of secretResult.briefingParts) {
      this.briefing = compose(
        this.briefing ? [engineText(this.briefing), part] : [part], '\n\n');
    }

    // Recreate API client now that secrets are available (vault may hold ANTHROPIC_API_KEY)
    this._recreateClient();

    // Resolve user ID and active scopes
    const scopeResult = initScopes(this.userConfig, this.context, this.runHistory, this.memory);
    this.userId = scopeResult.userId;
    this.activeScopes = scopeResult.scopes;

    // First-turn task overview (overdue / due tasks) is NOT frozen into the static
    // briefing here — it is recomputed per-Session via `getTaskBriefing()` (called
    // from the Session constructor). Freezing it at init served the boot-time snapshot
    // to every new thread for the container's lifetime: completed tasks stayed flagged
    // overdue and later-overdue tasks never appeared, and the agent (told to trust the
    // briefing) acted on stale data. The compute is pure SQL (<10ms, no LLM), so a
    // per-Session recompute is cheap and always current.
  }

  /** Memory, embedding provider, knowledge graph, DataStore↔KG bridge, KPI briefing injection, memory:store subscriber. Extracted from `init()` so each phase reads as a discrete bring-up step instead of one 622 LoC method. */
  private async _initKnowledge(): Promise<void> {

    // Initialize memory
    this.memory = await initMemoryInstance(
      this.config, this.userConfig, this.activeScopes,
      this.context?.id, this.secretStore,
    );
    // Route the per-turn auto-extraction pool-key spend through the managed gate
    // + debit (same onBeforeRun/onAfterRun lifecycle as the KG extractor and
    // chat/voice). No-op on self-host.
    this.memory?.setMeteredHost(this);

    // Initialize embedding provider + knowledge graph
    this.embeddingProvider = initEmbeddingProvider(this.userConfig, this.runHistory);
    this.knowledgeLayer = await initKnowledgeLayer(this.userConfig, this.embeddingProvider, this.client, this.runHistory, this.engineDb);
    this._toolContext.knowledgeLayer = this.knowledgeLayer;
    // Route pool-key KG-extraction spend through the managed gate + debit (same
    // onBeforeRun/onAfterRun lifecycle as chat/voice). No-op on self-host.
    this.knowledgeLayer?.setMeteredHost(this);

    // Inject KPI context into briefing (now that KnowledgeLayer is available)
    if (this.knowledgeLayer) {
      try {
        const perfParts: string[] = [];
        const metrics = this.knowledgeLayer.getMetrics();
        if (metrics.length > 0) {
          const kpiLines = metrics
            .filter(m => !m.metricName.startsWith('tool_usage.'))
            .map(m => `${m.metricName}: ${typeof m.value === 'number' && m.value < 1 ? (m.value * 100).toFixed(0) + '%' : String(Math.round(m.value))}`)
            .slice(0, 5);
          if (kpiLines.length > 0) perfParts.push(`KPIs: ${kpiLines.join(', ')}`);
        }
        if (perfParts.length > 0) {
          const perfBlock = renderFence('agent_performance', perfParts.join('\n'));
          this.briefing = compose(
            this.briefing ? [engineText(this.briefing), perfBlock] : [perfBlock], '\n\n');
        }
      } catch { /* non-critical */ }
    }

    // Subscribe to memory:store for automatic knowledge graph storage
    setupMemoryStoreSubscription(
      this.knowledgeLayer, this.embeddingProvider, this.runHistory,
      this.context?.id ?? '',
      // Read per write, not captured: the store and the flag can change after boot.
      (threadId) => this._threadStore?.getThread(threadId)?.skip_extraction === 1,
      // The log a mandate's derived entry is recorded in (660a-3); read per write, like the
      // flag above.
      () => this._toolContext.auditLog,
      // The flat file's mask, read per write.
      knowledgeMask(() => this.secretStore),
    );

    // Durable Knowledge Substrate (DK.1): construct the KnowledgeStore + expose it to the
    // remember/recall/memory_block_edit tools. Gated on `durable_memory_enabled` + engine.db
    // → zero standing surface when off. Independent of `subject_graph_enabled`: the substrate
    // anchors on subjects, but SubjectStore is a thin per-call wrapper over engine.db, so it
    // works whether or not the legacy subject-graph mirror is on (a fresh subjects table just
    // grows deliberate findOrCreate anchors — H1).
    //
    // This MUST run before `_initCoreTools` registers the tools, and it is why it lives here
    // rather than in `_initPipelineAndBackup` where it started. With the wiring two phases
    // LATER, the registration gate could only ever PREDICT the store from its inputs, and this
    // try/catch is the gap in any such prediction: whatever makes it fire leaves the six durable
    // tools registered over a null store — each answering "not enabled" — with the legacy
    // else-branch skipped, so the tenant has no memory at all and nothing says so.
    // Today the only genuinely reachable throw is the dynamic `import()` (a broken build); both
    // constructors just take the open handle. The ordering is not about how likely that is — it
    // is so the gate reads the store INSTEAD of re-deriving it, and therefore cannot drift from
    // it again. Two earlier versions of that condition drifted, each in a different direction.
    if (this.userConfig.durable_memory_enabled === true && this.engineDb) {
      try {
        const { SubjectStore } = await import('./subject-store.js');
        const { KnowledgeStore } = await import('./knowledge-store.js');
        const subjectStore = this._subjectStore ?? new SubjectStore(this.engineDb);
        const knowledgeStore = new KnowledgeStore(this.engineDb, subjectStore, this.secretStore ?? null);
        this._knowledgeStore = knowledgeStore;
        this._toolContext.knowledgeStore = knowledgeStore;
        // memory_focus's manual override resolves subjects via toolContext.subjectStore. The
        // subject_graph block wires it, but the durable substrate is independent of that flag —
        // so wire it here too, or a durable-only tenant's memory_focus set-path is dead
        // ("subject lookup is not available").
        //
        // NOT idempotent any more, and the comment used to claim it was: this now runs BEFORE
        // the subject_graph block, so `_subjectStore` is always null here and a fresh instance
        // is always built. When both flags are on, the KnowledgeStore holds this instance and
        // `_toolContext.subjectStore` ends up holding the subject_graph block's. Harmless only
        // because SubjectStore is a stateless wrapper over the one engine.db handle — if it
        // ever gains a cache, these two stop being interchangeable and this is where it breaks.
        this._toolContext.subjectStore = this._toolContext.subjectStore ?? subjectStore;
      } catch (err) {
        process.stderr.write(`[lynox] durable-memory wiring failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
  }

  /** API profile loading, builtin tool registration, TaskManager wiring, DataStore + ArtifactStore. Extracted from `init()` so each phase reads as a discrete bring-up step instead of one 622 LoC method. */
  private async _initCoreTools(): Promise<void> {

    try {
      const { ApiStore } = await import('./api-store.js');
      this._apiStore = new ApiStore();
      // A profile that goes or moves takes the destinations it alone held from its names' bindings.
      const nameBindings = this._toolContext.vaultNameBindings;
      if (nameBindings) this._apiStore.narrowBindings = (before, after, remaining) => { nameBindings.narrowAfterChange(before, after, remaining); };
      // A shop is not connected under an id whose earlier store connection's data is still held.
      const containment = this._toolContext.containment;
      if (containment) this._apiStore.setContainedNames((id) => containment.namesConnection({ kind: 'api', connectionId: id }));
      const apisDir = join(getLynoxDir(), 'apis');
      let loaded: number;
      if (this.engineDb) {
        // S4b single-authority: engine.db `connections` is the source of truth
        // for api profiles. Import the legacy flat-JSON profiles once (only while
        // engine.db records the import `open`), project them into the in-memory store, and wire the
        // ConnectionStore so future save/remove persist to engine.db. The import deletes no
        // file: the cleanup pass after it (`flatFilesPass`, below) removes each flat JSON file
        // that is a copy of a stored or a removed connection, and keeps and lists the rest.
        const { ConnectionStore } = await import('./connection-store.js');
        const connStore = new ConnectionStore(this.engineDb);
        // Retained on the engine, not only handed to the api-store. It used to
        // be a local `const` that went out of scope the moment this block
        // ended, so §3.10's token-change handler had nothing to call — the
        // estimate that said "the store is already on the engine" was measuring
        // a reachability that did not exist.
        this._connectionStore = connStore;
        // Every API profile row without its opaque id gets one, on every boot (660a-1c S-2): the
        // migration ran once, and a row an older binary wrote after a pin back has none. In its own
        // catch: a failure costs a row's id, never the profiles or engine.db.
        try {
          connStore.fillApiTrailIds();
        } catch (err: unknown) {
          process.stderr.write(`[lynox] API profile id fill failed: ${processErrorText(err)}\n`);
        }
        this._apiStore.importFromDirectoryIfNeeded(apisDir, connStore, this._flatImportState);
        loaded = this._apiStore.loadFromConnections(connStore);
        this._apiStore.setConnectionStore(connStore);
        // The cleanup of the profile files: what the import skipped as stored or removed is deleted
        // now, each file on the evidence of its own content; the import itself deleted nothing. Then
        // again first in every erasure sweep (`sweepConnectionErasures`). Never throws.
        this._apiStore.configureFlatFilePass({
          apisDir,
          dataDir: getLynoxDir(),
          startState: this._flatImportState,
          engine: { path: this.engineDb.path, openedIno: this.engineDb.openedIno },
        });
        this._apiStore.flatFilesPass();
        // The grant ledger (PRD connection-attribution A1), its boot backfill and the credential
        // comparison (A2(5)): every connection the store registered leaves the boot with a grant
        // the ledger knows, recording the credentials it reads now. A failure here costs
        // attribution, not the connections, so it is reported and the boot goes on.
        const { GrantLedger } = await import('./grant-ledger.js');
        this._apiStore.setGrantLedger(new GrantLedger(this.engineDb.getDb()));
        // The row of each cancelled provider erasure, written in the cancel's transaction.
        this._apiStore.setAuditLog(this._toolContext.auditLog);
        // Keyed under a subkey of the vault key (`EngineDb.keyedHash`), so a stored fingerprint of
        // a weak credential — a password, a short key — cannot be attacked from a copy of the row.
        // Without a vault key that hash is plain SHA-256, so no fingerprints are taken at all.
        // The foreign tokens are plain token fingerprints, so a new vault key keeps them.
        const fingerprintStore = this.secretStore;
        const engineDb = this.engineDb;
        if (fingerprintStore && engineDb.hashIsKeyed) {
          const ofValue = (value: string): string => (value === '' ? '' : engineDb.keyedHash(['lynox-grant-fingerprint', value]).slice(0, 32));
          const tokenOfValue = (value: string): string => (value === '' ? '' : tokenFingerprint(value));
          this._apiStore.setFingerprinter({
            keyCheck: engineDb.keyedHash(['lynox-grant-fingerprint-key']).slice(0, 32),
            ofValue,
            tokenOfValue,
            read: (name, hash) => fingerprintStore.fingerprint(name, hash),
          });
        }
        try {
          this._apiStore.backfillGrants();
          this._apiStore.checkFingerprints();
        } catch (err: unknown) {
          process.stderr.write(`[lynox:api-store] Grant backfill failed, retried next boot: ${err instanceof Error ? err.message : String(err)}\n`);
        }
        // Store connections made before their connect recorded the shop get it now. Its own try:
        // a failure leaves them as they were until the next boot.
        try {
          this._apiStore.backfillBoundShops();
        } catch (err: unknown) {
          process.stderr.write(`[lynox:api-store] Bound shop backfill failed, retried next boot: ${processErrorText(err)}\n`);
        }
        // Its own try: like the backfill, a failure here costs attribution, not the connections.
        try {
          this._apiStore.recomputeGrantHosts();
        } catch (err: unknown) {
          process.stderr.write(`[lynox:api-store] Grant host recompute failed, retried next boot: ${err instanceof Error ? err.message : String(err)}\n`);
        }
      } else {
        // Degraded (engine.db unavailable): no profile is loaded. The files in the profile
        // directory are from before the move to engine.db, and what they hold is no longer what
        // the owner kept (a profile removed since would come back), so they are not read here.
        loaded = 0;
        // What a person changes from here on would land nowhere the next boot reads: refused with
        // a plain reason instead.
        this._apiStore.refuseChangesWithoutStore();
      }
      // Wire the in-memory store into tool context unconditionally — otherwise
      // a fresh install (zero profiles) leaves toolContext.apiStore undefined, so
      // api_setup `create` persists the new profile but can't register it in
      // memory, and GET /api/api-profiles keeps returning [] until the next
      // engine restart re-projects it.
      this._toolContext.apiStore = this._apiStore;
      // The `<secrets>` briefing was rendered before any profile was known; now that they are,
      // the names that hold a connection's token are listed apart, as used through their profile.
      if (this.secretStore && this.secretsBriefing !== undefined) {
        const apiStore = this._apiStore;
        this.secretsBriefing = renderSecretsBriefing(this.secretStore, (n) => connectionTokenHolders(apiStore, n));
      }
      // Once per database, at the first start at which the import of API profile files waits on no file and holds no profile it could not store:
      // each vault secret whose profiles agree on where it goes is bound there. A failure leaves the names unbound, which refuses
      // their sends rather than letting them go anywhere, and the next boot tries again.
      const bindings = this._toolContext.vaultNameBindings;
      if (bindings) {
        try {
          migrateVaultNameBindings(bindings, this._apiStore);
        } catch (err: unknown) {
          process.stderr.write(`[lynox:vault-bindings] Migration failed, retried next boot: ${err instanceof Error ? err.message : String(err)}\n`);
        }
        // Each start: what profiles that went or moved before a change narrowed its bindings left
        // bound. A failure leaves them as they were, and the next start tries again.
        try {
          reconcileVaultNameBindings(bindings, this._apiStore);
        } catch (err: unknown) {
          process.stderr.write(`[lynox:vault-bindings] Narrowing failed, retried next boot: ${processErrorText(err)}\n`);
        }
      }
      // The stored profiles are loaded: the guard set with the secret store answers by them, and by
      // the entries it could not read (`resolveGuardAllows`). Not without engine.db: the stored
      // profiles are in it, so which vault names hold a connection's token is not known on this boot,
      // and only the environment's names, the platform's slots (the LLM keys among them) and the
      // Vertex project id go out.
      this._profilesKnown = this.engineDb !== null;
      if (!this._profilesKnown) process.stderr.write("[lynox:api-store] API profiles could not be loaded without engine.db; until the next start only the environment's and the platform's own secrets are handed out\n");
      // The LLM client was built before this, when the guard handed out only the environment's and
      // the platform's names: a Vertex project id kept in the vault is read now.
      if (this.secretStore?.holds('GCP_PROJECT_ID') === true) this._recreateClient();
      if (loaded > 0) {
        const store = this._apiStore;
        const apiContext = collectOwnBlocks(this.briefingOwnBlocks, () => store.formatForSystemPrompt());
        this.briefing = this.briefing ? `${this.briefing}\n\n${apiContext}` : apiContext;
      }
      // Inject the curated "bootstrap-suggestion" catalog regardless of how
      // many user-bootstrapped profiles are already loaded. On a fresh
      // install (loaded === 0) this is the only API context the agent has;
      // after the user has wired some APIs it sits alongside, showing what
      // else they can wire on demand. Real profiles are produced at bootstrap
      // time by `api_setup` so the endpoint schema comes from live docs, not
      // the model's training set.
      //
      // "Suggestions only" is no longer the whole of it: the block carries a
      // SECOND list the model is told not to suggest at all and to act on only
      // once the user names a provider (`suggested-apis.ts`,
      // `connect_when_user_asks`). Instruction, not enforcement — nothing here
      // or in `api_setup` checks who raised it.
      // Opt-out: LYNOX_SKIP_SUGGESTED_APIS=1.
      const suggestedContext = this._apiStore.formatSuggestedApisForSystemPrompt();
      if (suggestedContext) {
        this.briefing = this.briefing ? `${this.briefing}\n\n${suggestedContext}` : suggestedContext;
      }
    } catch (err: unknown) {
      this._apiStore = null;
      // From here on the guard hands out no vault name that could hold a connection's token: say so,
      // or the owner's own secrets look missing with no cause anywhere.
      process.stderr.write(`[lynox:api-store] API profiles could not be loaded; until the next start only the environment's and the platform's own secrets are handed out: ${processErrorText(err)}\n`);
    }

    // Register builtin tools
    this.registry
      .register(bashTool)
      .register(readFileTool)
      .register(writeFileTool)
      .register(editFileTool)
      .register(spawnAgentTool)
      .register(askUserTool)
      .register(askSecretTool)
      .register(batchFilesTool)
      .register(httpRequestTool)
      .register(apiSetupTool)
      .register(taskCreateTool)
      .register(taskUpdateTool)
      .register(taskListTool)
      .register(planTaskTool)
      .register(recallToolResultTool)
      .register(suggestFollowUpsTool)
      .register(mediaProcessTool);

    // Calendar reading, behind `calendar_enabled`. Registering it conditionally rather than
    // refusing inside the handler is what makes OFF byte-identical: an unregistered tool is
    // absent from the decision space AND from the always-on prefix every turn pays for.
    if (this.userConfig.calendar_enabled === true) {
      this.registry.register(calendarReadTool);
    }

    // A keyword list from a store's catalog, behind `keyword_cards_enabled` (default off) and
    // registered conditionally for the same byte-identical-when-OFF reason as the calendar. The
    // cards live in engine.db, so the tool also needs engine.db. Read here at boot only, like the
    // calendar: a change to the switch takes effect at the next start.
    const keywordCards = this.userConfig.keyword_cards_enabled === true ? this.getKeywordCardStore() : null;
    if (keywordCards !== null) {
      this._toolContext.keywordCards = keywordCards;
      this.registry.register(keywordCardProposeTool);
      // Sends a keyword list the owner approved on its card (`keyword-lookup.ts`), behind the same
      // switch: without the cards there is no list it could send.
      this.registry.register(createKeywordLookupTool({ cards: () => this.getKeywordCardStore() }));
      // Runs the further search rounds the owner approved with a list (`keyword-expand.ts`).
      this.registry.register(createKeywordExpandTool({ cards: () => this.getKeywordCardStore() }));
    }

    // Bulk runs' dry run, behind `bulkRunsOn` — registered conditionally for the
    // same byte-identical-when-OFF reason. The tools only: the system prompt says what a bulk
    // run is either way, and that they are off (`bulkRunsPromptSuffix`), since a model asked
    // about them while off otherwise has nothing to go by. Gated on the engine.db handle as well: the
    // ledger lives there, and a registered tool with no ledger would only ever refuse.
    // The switch can move at runtime (`reloadUserConfig` → `_applyBulkSwitch`), so nothing
    // below keeps a copy of it: the sweep asks the tool context on every pass.
    if (this.engineDb) {
      const ledger = new BulkLedger(this.engineDb, this._containmentMirror);
      this._bulkLedgerIfOn = ledger;
      this._applyBulkSwitch(bulkRunsOn(this.userConfig, readEnvAlias('LYNOX_BILLING_TIER')));
      // A run a mandate planned and nobody approved ends with its grant (§3.13 B7): at boot,
      // every 5 minutes, and when a revoke is recorded. Fails on its own, like the prompt sweep.
      // The same sweep ends a started judged run nobody approved within its retention (PRD
      // bulk-loop §3.1): its before-images went to a model, and the prune keeps it from a
      // newer plan — so it must not depend on a plan being made to end. Nor on the flag: a run
      // started before the flag went off is deleted on time all the same.
      let retentionBlockedSaid = false;
      const sweep = (): void => {
        if (this._toolContext.bulkLedger !== null) {
          try {
            ledger.expireEndedPlanners(this.getBulkOwnership());
          } catch (err: unknown) {
            process.stderr.write(`[lynox] ending bulk runs of ended mandates failed: ${err instanceof Error ? err.message : String(err)}\n`);
          }
        }
        try {
          ledger.expireStaleJudgedRuns();
        } catch (err: unknown) {
          process.stderr.write(`[lynox] ending judged bulk runs past their retention failed: ${err instanceof Error ? err.name : 'error'}\n`);
        }
        // Emptying a run family idle for 90 days, only while its switch is on. Not on the bulk
        // switch either: a run kept from before bulk runs went off is emptied on time all the same.
        if (bulkRetentionEnabled()) {
          try {
            // Without a vault key nothing is emptied (`retentionBlocked`): said once per process,
            // and on the run pages; the first pass after a key is set catches up.
            if (ledger.retentionBlocked() !== null) {
              if (!retentionBlockedSaid) process.stderr.write('[lynox] emptying idle bulk runs is on but has no effect: this instance has no vault key\n');
              retentionBlockedSaid = true;
            }
            ledger.purgeIdleRuns();
          } catch (err: unknown) {
            process.stderr.write(`[lynox] emptying idle bulk runs failed: ${err instanceof Error ? err.name : 'error'}\n`);
          }
        }
      };
      this._bulkSweep = sweep;
      // Held quiet after a restore: no bulk pass and no approved action runs.
      if (!restoreQuiet()) {
        sweep();
        this._mandateEnds?.onRevoke(sweep);
        this._bulkSweepTimer = setInterval(sweep, 5 * 60_000);
        this._bulkSweepTimer.unref?.();
        this._startApprovalQueue();
      }
    }

    // Memory tools — the Durable Knowledge Substrate (DK.1) REPLACES the six legacy `memory_*`
    // tools with `remember`/`recall`/`memory_block_edit` when `durable_memory_enabled` is on
    // (H9 — no partial swap: the six legacy tools are NOT registered when durable is on, and
    // the new three are NOT registered when it is off, so flag-OFF is byte-identical).
    //
    // The gate is `_knowledgeStore` — the store OBJECT, not the flag and not `engineDb`. That is
    // deliberate and it is the only version of this condition that cannot drift: `_initKnowledge`
    // has already run, so the store either exists or it does not, and asking the thing itself
    // beats re-deriving the two-or-three preconditions that produce it. Every earlier form of
    // this line predicted the store from an input and each was wrong for a different reason —
    // the flag alone missed an unopenable engine.db; `&& this.engineDb` missed a KnowledgeStore
    // constructor that throws. Both landed in the SAME state: six durable tools registered over
    // a null `toolContext.knowledgeStore`, every one answering "Durable memory is not enabled
    // for this agent", AND the else-branch skipped, so the six legacy tools were absent too. The
    // tenant had no memory at all and nothing said so: boot green, /api/health OK, one stderr line.
    //
    // That state used to need a deliberate operator flip on a watched instance, which is why it
    // was carried as dormant. The CP default flipped ON (pro migration 0048), so it is now the
    // path every newly provisioned tenant takes. Falling back to the legacy tools here is not a
    // silent downgrade over the alternative — the alternative was silence with nothing working.
    this._legacyMemory = legacyMemoryReason(this.userConfig.durable_memory_enabled, this._knowledgeStore);
    // The old tools here stand in for the durable ones, whose next boot with engine.db does not read
    // what these write: a change is refused with a plain reason instead. With durable memory off the
    // files are the memory, and they are written as before.
    if (this._legacyMemory === 'store_missing' && this.engineDb === null) this.memory?.refuseChangesWithoutStore();
    if (this._legacyMemory === null) {
      this.registry
        .register(rememberTool)
        .register(recallTool)
        .register(memoryBlockEditTool)
        .register(memoryRetireTool)
        .register(memoryFocusTool)
        .register(archiveSearchTool);
    } else {
      this.registry
        .register(memoryStoreTool)
        .register(memoryRecallTool)
        .register(memoryDeleteTool)
        .register(memoryUpdateTool)
        .register(memoryListTool)
        .register(memoryPromoteTool);
    }

    // Wire task manager if run history is available
    if (this.runHistory) {
      const { TaskManager, setPipelineModeLookup } = await import('./task-manager.js');
      this._taskManager = new TaskManager(this.runHistory);
      this._toolContext.beforeConnectionRemoved = (connectionId) => this.beforeConnectionRemoved(connectionId);
      this._toolContext.taskManager = this._taskManager;
      // Without engine.db a to-do lands in history.db only, which the next boot with engine.db may
      // not read: refused with a plain reason instead (`refuseTaskChangesWithoutStore`).
      if (this.engineDb === null) this._taskManager.refuseTaskChangesWithoutStore();
      // Wire the pipeline-mode lookup so TaskManager can refuse to schedule
      // pipelines it may not run. Lazy-imported to avoid a tools→core cycle.
      // Fail-closed: if the import or wiring fails, install a lookup that
      // marks every pipeline unschedulable so the scheduler refuses them all
      // rather than silently letting an asking pipeline onto the cron.
      const runHistoryRef = this.runHistory;
      try {
        const { getPipeline } = await import('../tools/builtin/pipeline.js');
        const { pipelineScheduleOf } = await import('../orchestrator/human-in-the-loop.js');
        setPipelineModeLookup((pipelineId: string) => {
          const planned = getPipeline(pipelineId, runHistoryRef);
          return planned ? pipelineScheduleOf(planned) : null;
        });
      } catch (err) {
        console.error('[engine] Failed to wire pipeline-mode lookup; refusing all scheduled pipelines:', err);
        setPipelineModeLookup(() => ({ mode: 'interactive', schedulable: false }));
      }
    }

    // Initialize DataStore (best-effort — never fail init)
    try {
      this._dataStore = new DataStore();
      this._toolContext.dataStore = this._dataStore;
      // The rule on stamped tables asks, at each write, whether the writing chat is contained.
      this._dataStore.setStampGate({
        containment: () => this._toolContext.containment ?? null,
        threadStore: () => this._threadStore,
        isolated: () => this._toolContext.shellIsolation.kind === 'sidecar',
      });
      // Drop empty CRM-shaped collections (`contacts` / `deals` / `interactions`
      // …) that are not in the CRM's current shape: the ones older agent sessions
      // left behind, which duplicate the dedicated CRM tab in the UI, and empty CRM
      // collections from an older build, which `CRM.ensureSchema` recreates later
      // in this boot. The CRM's own empty collections in their current shape are
      // kept, so an instance whose CRM is still empty logs nothing here.
      const droppedOverlaps = this._dataStore.dropEmptyCrmOverlaps(CRM_COLLECTIONS);
      if (droppedOverlaps.length > 0) {
        process.stderr.write(`[lynox] DataStore: dropped ${String(droppedOverlaps.length)} empty CRM-overlap collection(s) not in the CRM's current shape: ${droppedOverlaps.join(', ')}\n`);
      }
      // The source columns (PRD connection-attribution A5), here and not in the DataStore
      // constructor, which the operator scripts also run against a live store. A table
      // that fails stays readable but refuses inserts and upserts until a restart migrates
      // it; the rest of the store is unaffected.
      // On an instance with an exact connection these lines name no table, and the database's
      // text, which can quote one, is left out (data-store-boot-log.ts). `refuseDebug` has run by
      // now (`_initPersistence`), so the marker is read.
      const reducedLog = isErrorTextReducedForProcess();
      const sourceColumns = this._dataStore.ensureSourceColumns();
      for (const f of sourceColumns.failed) {
        process.stderr.write(`[lynox] DataStore: ${tableInLog(f.collection, reducedLog)} could not get its source columns and refuses writes until a restart migrates it${reducedLog ? '' : `: ${f.error}`}\n`);
      }
      if (sourceColumns.invalid.length > 0) {
        process.stderr.write(`[lynox] DataStore: skipped ${String(sourceColumns.invalid.length)} listed table name(s) that are not valid table names; they were left unchanged\n`);
      }
      if (sourceColumns.missing.length > 0) {
        process.stderr.write(reducedLog
          ? `[lynox] DataStore: ${String(sourceColumns.missing.length)} listed table(s) without a database table\n`
          : `[lynox] DataStore: listed table(s) without a database table: ${sourceColumns.missing.join(', ')}\n`);
      }
      // The opaque id a mandate's row in the instance trail names a table by. Every boot, so a
      // table created without one (by an older build on this file) gets it here. Never thrown:
      // a table without an id is named by its kind only.
      const collectionIds = this._dataStore.ensureCollectionIds();
      if (collectionIds.failed !== null) {
        process.stderr.write(`[lynox] DataStore: tables could not get their ids; a mandate's rows name them by their kind only until a restart assigns them${reducedLog ? '' : `: ${collectionIds.failed}`}\n`);
      }
      if (collectionIds.indexFailed !== null) {
        process.stderr.write(`[lynox] DataStore: the unique index on table ids could not be created${reducedLog ? '' : `: ${collectionIds.indexFailed}`}\n`);
      }
      for (const r of collectionIds.renumbered) {
        process.stderr.write(`[lynox] DataStore: ${tableInLog(r.name, reducedLog)} shared its id with another and got a new one: ${r.from} -> ${r.to}\n`);
      }
      // Registered as soon as the store exists — all six, unconditionally. This
      // used to wait for `listCollections().length > 0`, which an instance with
      // neither a table of its own nor a CRM record never reached: a fresh store is
      // empty here (the CRM creates its collections only later in boot,
      // `_initPipelineAndBackup` → `CRM.ensureSchema`), and until the drop above
      // spared the CRM's current shape it removed them again on every later boot.
      // So the tool that creates a table was offered only once a table already
      // existed, and no agent on a new instance could create its first one. The
      // count is no signal either way: it must not gate the registration.
      //
      // All six at once, not create first and the rest later: an agent keeps the
      // tool list it was built with for the whole turn, so a table created
      // mid-turn could not be filled in the same turn. The prompt suffix follows
      // this registration (the session keys it on `getDataStoreEnabled()`).
      //
      // It must also run before `registerPipelineTools()` copies the registry
      // into `_toolContext.tools`: that copy is what workflow steps get when no
      // session has been built yet, e.g. a scheduled run right after a restart.
      this.registerDataStoreTools();
      // The always-injected `<data_collections>` briefing block was removed
      // 2026-07-18: `listCollections()` is UNSCOPED, so it dumped EVERY project's
      // tables (one tenant's unrelated collections from several projects, …) into
      // every thread's first turn — cross-project bleed, and the specific fake-
      // "project" contents the model confabulated under the "http-api" label. The
      // agent enumerates tables on demand via `data_store_list` instead (DK's
      // default-injection-dies / retrieve-on-demand principle).
    } catch (err) {
      process.stderr.write(`[lynox] DataStore init failed: ${err instanceof Error ? err.message : String(err)}\n`);
      this._dataStore = null;
    }
    // The orphan-subject reap needs the record store to answer "does a table row
    // still link this subject?". Handed over HERE — after the DataStore init block succeeded
    // (a store whose init threw is null by then, so the reap stays fail-closed) and not in
    // _initKnowledge(): that step runs BEFORE this one, so `this._dataStore` does not exist
    // there yet. A guard on it in `_initKnowledge` can therefore never fire — which is exactly
    // how the DataStore→KG bridge stayed dead from 2026-05-14 until it was removed. The reap
    // must not sit on that side of the split.
    if (this._dataStore) this.knowledgeLayer?.setRecordStore(this._dataStore);
    // Private mode's subject cleanup on the durable store asks the same two questions.
    if (this._knowledgeStore) {
      const { makeSubjectExternalRefs } = await import('./subject-store.js');
      this._knowledgeStore.setSubjectRefs(makeSubjectExternalRefs(this._threadStore, this._dataStore));
    }

    // Initialize ArtifactStore (best-effort)
    try {
      const { ArtifactStore } = await import('./artifact-store.js');
      this._artifactStore = new ArtifactStore();
      this._toolContext.artifactStore = this._artifactStore;
      // The rule on stamped reports asks, at each save, whether the saving chat is contained.
      this._artifactStore.setStampGate({
        containment: () => this._toolContext.containment ?? null,
        threadStore: () => this._threadStore,
        isolated: () => this._toolContext.shellIsolation.kind === 'sidecar',
      });
      this.registry
        .register(artifactSaveTool)
        .register(artifactListTool)
        .register(artifactDeleteTool)
        .register(artifactHistoryTool)
        .register(artifactRestoreTool);
    } catch (err) {
      process.stderr.write(`[lynox] ArtifactStore init failed: ${err instanceof Error ? err.message : String(err)}\n`);
      this._artifactStore = null;
    }
  }

  /** Web search provider, Google Workspace, Mail (IMAP/SMTP + OAuth-Gmail), Inbox classifier (Phase 1a). Extracted from `init()` so each phase reads as a discrete bring-up step instead of one 622 LoC method. */
  private async _initIntegrations(): Promise<void> {

    // Web search tool (conditional)
    // Provider priority: Brave Search API (key set) > SearXNG (sidecar or self-hosted URL)
    // > DDG HTML-scrape fallback. With a Brave key, a search Brave fails is retried on the
    // healthy SearXNG, else on DDG. Tavily was removed 2026-05-24.
    const braveKey = braveSearchKey();
    const searxngUrl = process.env['SEARXNG_URL'] ?? this.userConfig.searxng_url;
    // Default to 'none' — flipped to 'configured' / 'fallback' below
    // depending on which provider lands in the registry. Session reads
    // this via `getWebSearchStatus()` to append the honesty-fallback or
    // fallback-quality prompt suffix so the agent never silently
    // fabricates search results when search is unavailable.
    this._webSearchStatus = 'none';
    // A URL the boot refuses (`searxngUrlProblem`), as against one that is not reachable.
    let searxngRefused = false;
    let healthySearxng: import('../integrations/search/index.js').SearXNGProvider | null = null;
    if (searxngUrl) {
      try {
        const { SearXNGProvider, searxngUrlProblem, searxngPolicyRefusal } = await import('../integrations/search/index.js');
        const problem = searxngUrlProblem(searxngUrl);
        searxngRefused = problem !== undefined;
        this._searxngBootRefusal = problem === undefined ? null : { url: searxngUrl, code: problem.code };
        const searxng = new SearXNGProvider(searxngUrl);
        // The egress settings every `web_research` runs under (set above, `configureBudgetAndRateLimits`):
        // a URL they refuse for every search is not search set up either.
        const policy = searxngPolicyRefusal(searxngUrl, this._toolContext);
        if (policy !== undefined) {
          searxngRefused = true;
          this._searxngBootRefusal = { url: searxngUrl, code: policy.rule === 'policy' ? 'policy' : `policy-${policy.rule}` };
          throw new Error(`SearXNG URL ${new URL(searxngUrl).origin} is refused for every search by this instance's network settings: ${policy.message}`);
        }
        let healthy = await searxng.healthCheck();
        if (!healthy) {
          // SearXNG may still be starting (Docker Compose race) — retry with backoff
          for (const delay of [3000, 5000, 10000]) {
            await new Promise(r => setTimeout(r, delay));
            healthy = await searxng.healthCheck();
            if (healthy) break;
          }
        }
        if (healthy) {
          healthySearxng = searxng;
        } else {
          process.stderr.write(`[lynox] SearXNG not reachable at ${searxngUrl} — falling back to DuckDuckGo HTML scrape. Check if SearXNG is running.\n`);
        }
      } catch (err) {
        process.stderr.write(`[lynox] SearXNG init failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }

    if (braveKey) {
      try {
        const { BraveSearchProvider, DuckDuckGoProvider, FallbackSearchProvider, createWebSearchTool } = await import('../integrations/search/index.js');
        const { DailyQuota, MANAGED_BRAVE_DAILY_SEARCHES } = await import('../integrations/search/daily-quota.js');
        // Country and language are optional, with no default: unset means Brave decides.
        // lynox's managed key is shared by every managed instance, so each gets a daily bound on
        // it; an operator's or the owner's own key has none.
        const brave = new BraveSearchProvider(braveKey, {
          country: process.env['LYNOX_SEARCH_COUNTRY'],
          searchLang: process.env['LYNOX_SEARCH_LANG'],
          quota: runsOnManagedBraveKey()
            ? new DailyQuota(join(getLynoxDir(), 'search-quota.json'), MANAGED_BRAVE_DAILY_SEARCHES)
            : undefined,
        });
        const provider = new FallbackSearchProvider(brave, healthySearxng ?? new DuckDuckGoProvider());
        this.registry.register(createWebSearchTool(provider));
        this._searchProvider = provider;
        this._webSearchStatus = 'configured';
      } catch (err) {
        process.stderr.write(`[lynox] Brave Search init failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    if (this._webSearchStatus === 'none' && healthySearxng) {
      try {
        const { createWebSearchTool } = await import('../integrations/search/index.js');
        this.registry.register(createWebSearchTool(healthySearxng));
        this._searchProvider = healthySearxng;
        this._webSearchStatus = 'configured';
      } catch (err) {
        process.stderr.write(`[lynox] SearXNG init failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }

    // Embedded DuckDuckGo HTML-scrape fallback. Wired ONLY when SearXNG
    // didn't land — fixes the "agent silently fabricates arxiv IDs"
    // failure mode by giving the model a real (if best-effort) search
    // backend instead of nothing. The agent gets a separate
    // `WEB_SEARCH_FALLBACK_PROMPT_SUFFIX` so it knows to caveat results
    // and recommend SearXNG for high-stakes research.
    if (this._webSearchStatus === 'none') {
      try {
        const { DuckDuckGoProvider, createWebSearchTool } = await import('../integrations/search/index.js');
        // Registered even when the egress settings refuse it too (deny-all, an allow-list without
        // it): each call is then refused with the reason. Leaving `web_research` out instead would
        // hand the agent the provider-side web_search, which runs outside `network_policy`
        // (agent.ts, `builtinTools`).
        const ddg = new DuckDuckGoProvider();
        this.registry.register(createWebSearchTool(ddg));
        this._searchProvider = ddg;
        this._webSearchStatus = 'fallback';
        // A URL the boot refused is configured, just not usable, so the line says so.
        const lead = searxngRefused ? '[lynox] SearXNG URL refused, using' : '[lynox] No SearXNG configured — using';
        process.stderr.write(`${lead} DuckDuckGo HTML-scrape fallback (best-effort). Set SEARXNG_URL or run via \`docker compose up\` for higher-quality results.\n`);
      } catch (err) {
        process.stderr.write(`[lynox] DuckDuckGo fallback init failed: ${err instanceof Error ? err.message : String(err)}\n`);
        process.stderr.write('[lynox] No web search configured. Use docker-compose for built-in SearXNG, or set SEARXNG_URL.\n');
      }
    }

    // The search probe: a fixed query every few hours, so a backend that still answers but with
    // nothing useful shows in the health body (`engine.search`). Only on a backend of its own (the
    // DuckDuckGo scrape is the no-config fallback, not something an operator set up), and never
    // under tests: each run is a real query.
    if (this._webSearchStatus === 'configured' && this._searchProvider !== null && process.env['VITEST'] === undefined && !restoreQuiet()) {
      try {
        const { SearchProbeRunner, observeProbeEngines, probeTarget } = await import('../integrations/search/search-probe.js');
        const { channels: probeChannels } = await import('./observability.js');
        const provider = probeTarget(this._searchProvider);
        this._searchProbe?.stop();
        this._searchProbe = new SearchProbeRunner({
          provider,
          // The engine rule is for the sidecar, which names its engines; a backend that is one
          // engine itself is judged by its results alone.
          observeEngines: provider.name === 'searxng' ? observeProbeEngines(probeChannels.webSearch) : undefined,
          ctx: this._toolContext,
          // On lynox's shared key the probe spends the instance's daily bound: once a day is enough.
          oncePerUtcDay: provider.name === 'brave' && runsOnManagedBraveKey(),
        });
        this._searchProbe.start();
      } catch (err) {
        process.stderr.write(`[lynox] search probe init failed: ${err instanceof Error ? err.name : 'error'}\n`);
      }
    }

    // Google Workspace tools (conditional — requires client ID + secret)
    // Resolved as a PAIR, from ONE source — see google-client-pair.ts for why
    // resolving the halves independently produced a mixed credential.
    // Registration is UNCONDITIONAL and does not wait for a credential: a model
    // that can see the tool can tell the user the feature exists and how to
    // connect it (PRD Stage 1 §3.2). Each tool answers GOOGLE_NOT_CONNECTED
    // until there is something to resolve.
    //
    // It runs BEFORE the resolve, not after: "unconditional" that sits behind a
    // call which could one day throw is conditional on that call, and the
    // ordering is free to get right today.
    await this.registerGoogleTools();
    const googlePair = resolveClientPair(GOOGLE_CLIENT_PAIR, this.googleClientSources());
    this._googleClientSource = googlePair?.source ?? null;
    // Before the mail context below, whose boot migration reads the credential.
    if (googlePair) await this._googleAuthSlot(googlePair, 'any');
    else await this._brokeredGoogleAuthFromVault();
    // The Google epochs, after the credential is built and before the mail context's init, which
    // can refresh the token: a refresh before this could drop the token's grant, or be refused
    // with no grant to name.
    this._bootGoogleEpochs();

    // Provider-agnostic Mail integration (IMAP/SMTP + OAuth-Gmail).
    // Always initialised when a vault is available — the state DB is cheap
    // and supports zero accounts. Tools are registered when the context has
    // a vault to bind credentials to.
    //
    // There is no `reloadMail()`: IMAP accounts are added and removed through
    // `MailContext.addAccount` / `removeAccount`, and the Google mailbox
    // follows the credential at runtime — the token-change hook and
    // `reloadGoogle()` call `MailContext.detachGoogle()` / `syncGoogle()`.
    //
    // The credential is passed as a resolver, never as a value, so OAuth-Gmail
    // accounts coexist with IMAP in the same registry and always use the
    // credential the engine holds now (it can be created after mail, on a
    // brokered claim). MailContext.init() runs a boot migration that creates a
    // Gmail row when the user has an existing OAuth connection.
    let mailStateDb: import('../integrations/mail/state.js').MailStateDb | null = null;
    try {
      const { MailContext } = await import('../integrations/mail/context.js');
      const { MailStateDb } = await import('../integrations/mail/state.js');
      // MailStateDb is vault-independent — it just opens the SQLite file.
      // Created outside the vault guard so the inbox bootstrap below can
      // share the connection even when no vault is configured (e.g. CI,
      // test fixtures, browse-only mode).
      mailStateDb = new MailStateDb();
      // The owner's removal of the Google mailbox ends with the token it was made under.
      if (!this.googleTokenStored()) mailStateDb.setGoogleMailboxRemoved(false);
      // Retain on the engine so `_propagateProviderSwitch` can re-bootstrap
      // the inbox classifier without re-opening the SQLite file (and racing
      // the live MailContext that still holds the original connection).
      this._mailStateDb = mailStateDb;
      // Held quiet after a restore: no mailbox is attached, watched or sent from.
      if (this.secretVault && !restoreQuiet()) {
        const mailCtx = new MailContext(mailStateDb, this.secretVault, undefined, {}, () => this._googleAuth, {
          googleTokenHeld: () => this.googleTokenStored() || (this._googleAuth?.holdsGrant ?? false),
        });
        // Set before init: a token change while init looks up the Google profile then reaches the
        // context (it detaches, and queues a sync that runs after init on the same chain), instead
        // of finding no context and leaving init to attach the old account's mailbox.
        this._mailContext = mailCtx;
        try {
          await mailCtx.init();
        } catch (err: unknown) {
          this._mailContext = null;
          await mailCtx.close().catch(() => { /* nothing attached is left to close */ });
          throw err;
        }
        for (const tool of mailCtx.tools()) {
          this.registry.register(tool);
        }
        // v14 Send Later — start the scheduled-send poller so queued
        // mails fire at their scheduled time. Wired here (after MailContext
        // init so the registry is populated) and stopped on engine shutdown
        // via the mail-context lifecycle.
        const { startScheduledSendPoller } = await import('../integrations/mail/mail-scheduled-poller.js');
        const scheduledPoller = startScheduledSendPoller({
          state: mailStateDb,
          registry: mailCtx.registry,
          accounts: mailCtx,
        });
        this._scheduledSendPoller = scheduledPoller;
      }
    } catch {
      // Mail init failed — non-critical, continue without it
    }

    // PRD-UNIFIED-INBOX Phase 1a — wire the classifier hook on top of the
    // mail state DB (the MailContext is optional; without a vault we still
    // bootstrap the inbox so classification works as soon as a vault lands).
    // Gated on the `unified-inbox` feature flag so the foundation can ride
    // along in shipped binaries without surfacing until the UI lands in
    // Phase 1b.
    if (mailStateDb && isFeatureEnabled('unified-inbox') && !restoreQuiet()) {
      try {
        const { bootstrapInbox } = await import('../integrations/inbox/bootstrap.js');
        // Sensitive-content handling: skip / mask / allow. Default is
        // 'skip' — sensitive mails (OTP, secrets, IBAN, card) never
        // reach the LLM. Switch to 'mask' on EU/trusted providers to
        // get classification on a redacted copy; 'allow' opts out
        // entirely (only safe with a strict DPA / self-hosted LLM).
        const rawMode = process.env['LYNOX_INBOX_SENSITIVE_MODE'];
        const sensitiveMode = rawMode === 'mask' || rawMode === 'allow' ? rawMode : 'skip';
        // EU residency: default the inbox classifier provider from the
        // user's chosen main provider. When the user picked Mistral in
        // Settings (`userConfig.provider === 'openai'` against
        // api.eu.mistral.ai), the classifier inherits that choice and uses
        // Mistral's EU endpoint automatically — no env var required.
        //
        // `LYNOX_INBOX_LLM_REGION` remains an explicit override (e.g.
        // managed-EU tenants who want hard-pinning regardless of the UI
        // choice, or self-hosted Anthropic users who set `LYNOX_INBOX_LLM_REGION=eu`
        // to route just the classifier through Mistral while their chat
        // stays on Anthropic).
        //
        // Bug rationale: pre-this-fix the classifier always defaulted to
        // 'us' (Anthropic-Haiku) regardless of `userConfig.provider`, so
        // a user who switched to Mistral in Settings for EU-residency was
        // STILL leaking mail snippets + draft bodies to Anthropic-US.
        const llmRegion = resolveInboxLlmRegion({
          envOverride: process.env['LYNOX_INBOX_LLM_REGION'],
          provider: this.userConfig.provider,
          apiBaseURL: this.userConfig.api_base_url,
        });
        // Track the bound region so `_propagateProviderSwitch` can detect
        // a region transition (us<->eu) on a UI provider-switch and rebuild
        // the runtime — without this, switching the main provider to Mistral
        // would leave the classifier on Anthropic-US (the H-012 leak).
        this._inboxLlmRegion = llmRegion;
        // Folder blacklist: comma-separated env, case-insensitive match.
        // Use case: "Banking, Privat, Healthcare" — those folders' mails
        // never reach the inbox classifier path at all.
        const folderBlacklistRaw = process.env['LYNOX_INBOX_FOLDER_BLACKLIST'] ?? '';
        const folderBlacklist = new Set(
          folderBlacklistRaw.split(',').map((s) => s.trim()).filter(Boolean),
        );
        // Per-account opt-out: comma-separated mail_account ids.
        const disabledAccounts = inboxDisabledAccounts();
        const bootOpts: Parameters<typeof bootstrapInbox>[0] = {
          mailStateDb,
          anthropicClient: this.client,
          crm: this._crm,
          sensitiveMode,
          llmRegion,
          requireUsAck: process.env['LYNOX_INBOX_REQUIRE_PRIVACY_ACK'] === '1',
          privacyAck: process.env['LYNOX_INBOX_PRIVACY_ACK'] === '1',
        };
        if (folderBlacklist.size > 0) bootOpts.folderBlacklist = folderBlacklist;
        if (disabledAccounts.size > 0) bootOpts.disabledAccounts = disabledAccounts;
        // Wire the notification router so the reminder poller can fire
        // push when notify_on_unsnooze items wake up.
        bootOpts.notificationRouter = this._notificationRouter;
        // Bridge classifier spend into RunHistory so "$X today" reflects it.
        // Without this the classifier costs real money that never shows up
        // in the dashboard.
        const runHistoryForInbox = this.getRunHistory();
        if (runHistoryForInbox) bootOpts.runHistory = runHistoryForInbox;
        this._applyInboxKeyAndMeter(bootOpts);
        this._applyInboxMailLookups(bootOpts);
        const runtime = bootstrapInbox(bootOpts);
        // If a MailContext exists, wire the inbox hook into its hooks so
        // the watcher fires it per envelope. When no vault is configured
        // the MailContext is null — the runtime is still alive and the
        // hook can be invoked manually by other inbound-channel adapters.
        if (this._mailContext) {
          // Suspension-aware wrapper, the same one the rebootstrap installs.
          this._mailContext.hooks.onInboundMail = this._inboundMailHook(runtime);
          // Auto-trigger backfill on account-connect. The adapter gates
          // re-runs via `state.hasAnyItemForAccount`, so a re-credential
          // does not pull provider.list() again.
          this._mailContext.hooks.onAccountAdded = runtime.onAccountAdded;
          // Mark an inbox item `replied` when the user answers it in chat.
          this._mailContext.hooks.onOutboundSent = runtime.onOutboundReconcile;
          // What the classifier made of each mail, for mail_triage.
          this._mailContext.hooks.inboxLabelOf = runtime.inboxLabelOf;
          // The store as the inbox view reads it, for inbox_read.
          this._mailContext.hooks.inboxReader = runtime.inboxReader;
          // Waiting rules for inbox_rule_propose.
          this._mailContext.hooks.inboxRuleProposer = runtime.inboxRuleProposer;
          // Notify the user when a tracked mail follow-up's reminder falls due.
          // The hook is DECLARED (MailContext.checkDueFollowups fires it every
          // watcher tick, after marking the row reminded) but was never ASSIGNED —
          // the MailContext is built with `{}` hooks — so due follow-ups advanced
          // pending→reminded silently and the user was never told. This hook is
          // independent of the inbox runtime (it notifies directly), so it is set
          // ONCE here and survives a cross-region rebootstrap, which only re-wires
          // the runtime-bound hooks. checkDueFollowups marks-reminded BEFORE the
          // hook, so a slow/failed notify can't double-remind on the next tick.
          this._mailContext.hooks.onFollowupDue = async (followup) => {
            const { followupDuePush } = await import('../integrations/mail/context.js');
            await this._notificationRouter.notify(followupDuePush(followup));
          };
        }
        this._inboxRuntime = runtime;
      } catch (err) {
        // Surface the failure so a silently-disabled feature does not
        // become a debugging black hole. Mail integration still works.
        console.error('[lynox] Inbox bootstrap failed — feature disabled:', processErrorText(err, true));
      }
    }

  }

  /** Pipeline tools, MCP servers, plugins, CRM, backup manager, version-change auto-backup, Google Drive uploader, plugin session start, managed-hosting hook, orchestrator lifecycle hooks. Extracted from `init()` so each phase reads as a discrete bring-up step instead of one 622 LoC method. */
  private async _initPipelineAndBackup(): Promise<void> {

    // Pipeline tools registered conditionally
    this._pipelinesEnabled = false;

    // Load plugins (best-effort — never fail init, gated behind feature flag).
    // An instance the control plane provisioned loads none, whatever the flag
    // says: the control plane pins LYNOX_FEATURE_PLUGINS=0, and this still holds
    // where that value is missing or spelled in a form the flag does not read.
    // Any one marker of a provisioned instance is enough (`isProvisionedInstance`).
    if (isFeatureEnabled('plugins') && !isProvisionedInstance()) {
      try {
        this.pluginManager = new PluginManager(this.userConfig);
        await this.pluginManager.loadPlugins();
        // A plugin tool never takes a name of the engine's own: the registry would let it
        // replace the built-in, or inherit what the engine decides by that name.
        for (const tool of this.pluginManager.admitTools(BUILTIN_TOOL_NAMES, (msg) => console.warn(`[lynox] ${msg}`))) {
          this.registry.register(tool);
        }
      } catch {
        this.pluginManager = null;
      }
    }

    // Register pipeline tools and inject config
    this.registerPipelineTools();

    // Initialize CRM (auto-creates contacts/deals/interactions tables)
    if (this._dataStore) {
      try {
        const { CRM } = await import('./crm.js');
        // Foundation Rework v2 (S1c): hand the CRM the engine.db handle + flag so
        // a saved contact is additively mirrored into the subject-graph. Inert in
        // prod (flag OFF) and when engine.db failed to open (graceful degrade).
        this._crm = new CRM(this._dataStore, {
          engineDb: this.engineDb ?? undefined,
          subjectGraphEnabled: this.userConfig.subject_graph_enabled === true,
        });
        this._crm.ensureSchema();

        // One-time cleanup: remove contacts auto-created from KG entities
        // (NER false positives polluted the contacts list with non-contact words)
        this._crm.purgeKnowledgeGraphContacts();

        // Expose the CRM to tool handlers (contacts_save / contacts_search)
        // so they write into the correct global CRM scope + schema instead of
        // the agent's context-scoped data_store default. Register the two
        // contact tools now that the CRM is live (mirrors the artifact tools
        // registering after ArtifactStore init).
        this._toolContext.crm = this._crm;
        this.registry
          .register(contactsSaveTool)
          .register(contactsSearchTool);
      } catch {
        this._crm = null;
      }
    }

    // Foundation Rework v2 — Context-Hierarchy Scoping (Slice A2). Expose the
    // subject-graph store to tool handlers and register the `set_thread_context`
    // and `subjects_merge` tools — ONLY when the subject-graph flag is on. Off in
    // prod today → the tools are absent from the agent surface entirely (zero new
    // standing attack surface when the flag is off). The thread store is on the
    // tool context regardless (see its init); these two tools are what act on it.
    // SubjectStore is a thin per-call wrapper over engine.db (same pattern as CRM/KnowledgeLayer).
    if (this.userConfig.subject_graph_enabled === true && this.engineDb && this._threadStore) {
      try {
        const { SubjectStore, makeSubjectColumnBridge } = await import('./subject-store.js');
        const subjectStore = new SubjectStore(this.engineDb);
        this._subjectStore = subjectStore;
        this._toolContext.subjectStore = subjectStore;
        this.registry.register(setThreadContextTool);
        this.registry.register(subjectsMergeTool);

        // Sweep expired merge ledgers once at boot, in addition to the sweep inside runMerge.
        // Without this the retention has a hole exactly where it is needed most: a backup
        // restore and a migration import both LAND ledgers without a merge ever running, so an
        // instance that stops merging would keep that personal data forever — and a restore is
        // the very case the retention exists for. Best-effort, never fatal: a cleanup must not
        // be able to stop the engine from starting.
        try {
          const { pruneExpiredLedgers } = await import('./subject-merge-runner.js');
          pruneExpiredLedgers(join(getLynoxDir(), 'sweeps'), new Date().toISOString());
        } catch {
          // Unreadable directory, permissions, a partially restored tree — none of it is
          // worth failing boot over. The next merge sweeps again.
        }
        // The CALL is covered, not just the decision: `engine-init-wiring-boot.test.ts` boots a
        // real Engine against a tmp data dir and asserts that a restored, expired ledger is gone
        // afterwards, so deleting this line turns that test red. It shipped as a declared
        // survivor on the premise that reaching init() needs a heavy mock chain; the precedent
        // for booting one directly (`engine-startup-reap-boot.test.ts`) already existed.
        // Record-on-spine (R1 write + R1.5 query): wire the subject-column bridge
        // so `subject`-typed DataStore columns resolve a row's name → a real
        // subject_id on insert (the SAME findOrCreate dedup that feeds the graph),
        // filter by name, and display names instead of UUIDs. Wired ONLY inside
        // this flag-gated block — when the flag is off the bridge stays null and
        // subject columns degrade to plain strings (zero new coupling on the
        // legacy path).
        this._dataStore?.setSubjectBridge(makeSubjectColumnBridge(subjectStore));

        // Record-on-spine R2b: the id-keyed on-demand subject-footprint reader.
        // Composes the stores that each hold a soft-ref to a subject — records
        // (datastore.db, R2a index + occurred_at), memories/tasks (engine.db), and
        // the LIVE thread anchor (`this._threadStore` = history.db, so the read stays
        // S2-flip-correct). Thin per-call wrappers over the shared engine.db handle,
        // constructed fresh here (same pattern as SubjectStore above). Not folded into
        // per-turn retrieve() — an on-demand projection only.
        if (this._dataStore && this.engineDb) {
          const { SubjectFootprintReader } = await import('./subject-footprint-reader.js');
          const { MemoryGraphStore } = await import('./memory-graph-store.js');
          const { TaskStore } = await import('./task-store.js');
          this._subjectFootprintReader = new SubjectFootprintReader(
            subjectStore,
            this._dataStore,
            new MemoryGraphStore(this.engineDb),
            this._threadStore,
            new TaskStore(this.engineDb),
          );
        }
      } catch (err) {
        process.stderr.write(`[lynox] context-scoping tool wiring failed: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }


    // Initialize backup manager (always available — backup is essential)
    try {
      const { BackupManager, PROVISIONED_BACKUP_MAX_AGE_DAYS, sameBackupFolder } = await import('./backup.js');
      const defaultBackupDir = join(getLynoxDir(), 'backups');
      const backupDir = this.userConfig.backup_dir ?? defaultBackupDir;
      this._backupManager = new BackupManager(getLynoxDir(), {
        backupDir,
        // Backups taken before the folder was changed are under the bound too.
        formerBackupDirs: sameBackupFolder(backupDir, defaultBackupDir) ? undefined : [defaultBackupDir],
        retentionDays: this.userConfig.backup_retention_days ?? 30,
        // On an instance the hosting provisioned no copy outlives the bound, whatever the retention
        // setting says. The environment decides, which no setting and no tool call reaches.
        maxAgeDays: isProvisionedInstance() ? PROVISIONED_BACKUP_MAX_AGE_DAYS : undefined,
        encrypt: this.userConfig.backup_encrypt ?? (!!process.env['LYNOX_VAULT_KEY']),
        // Asked at every upload, over `this.userConfig` — which `reloadUserConfig` REASSIGNS, so
        // a revoked opt-in takes effect in this process instead of at the next restart. A gate
        // at the `driveBackupAllowed()` call alone would enforce "true at the last boot"; this
        // enforces "true now".
        uploadAllowed: () => this._driveUploadAllowed(),
      }, process.env['LYNOX_VAULT_KEY'] ?? null);
    } catch {
      this._backupManager = null;
    }

    // Auto-backup on version change (protects against update regressions)
    if (this._backupManager) {
      try {
        const { existsSync: exists, readFileSync: readF } = await import('node:fs');
        const versionFile = join(getLynoxDir(), '.last_version');
        let currentVersion = 'unknown';
        try {
          const { fileURLToPath } = await import('node:url');
          const { dirname } = await import('node:path');
          const thisDir = dirname(fileURLToPath(import.meta.url));
          const pkgPath = join(thisDir, '..', '..', 'package.json');
          if (exists(pkgPath)) {
            const pkg = JSON.parse(readF(pkgPath, 'utf-8')) as { version?: string };
            currentVersion = pkg.version ?? 'unknown';
          }
        } catch { /* best effort */ }

        const { backupOnVersionChange } = await import('./backup.js');
        await backupOnVersionChange(this._backupManager, versionFile, currentVersion, (line) => process.stderr.write(line));
      } catch {
        // Version check failed — non-critical
      }
      // Under the bound a start prunes too, backup or not: otherwise an instance without a backup
      // task keeps every copy until the next version change. The newest backup stays, and so does
      // the way back within the bound (pruneBackups keeps it, whoever prunes).
      if (isProvisionedInstance()) {
        let failed = true;
        try {
          const at = new Date();
          const pruned = this._backupManager.pruneBackups();
          if (pruned > 0) process.stderr.write(`[lynox] Removed ${String(pruned)} backup(s) older than the retention period\n`);
          // As the hourly check: a backup near the bound that a check which could not run holds fails too.
          failed = this._backupManager.pastBound(at) > 0 || this._backupManager.checksHeld(at);
        } catch {
          // A prune that fails leaves the backups as they were; the hourly check tries again.
        }
        // And hourly from here on: a backup that passes the bound between two starts goes too.
        this._backupAge = { cleanAt: performance.now(), failed };
        // run-group-starter: boot code, before any run exists; the check reports no spend.
        this._backupAgeFirst = setTimeout(() => void this._sweepBackupAge(), BACKUP_AGE_FIRST_SWEEP_MS);
        this._backupAgeFirst.unref();
        // run-group-starter: as above.
        this._backupAgeTimer = setInterval(() => void this._sweepBackupAge(), BACKUP_AGE_SWEEP_MS);
        this._backupAgeTimer.unref();
      }
    } else if (isProvisionedInstance()) {
      // No manager, so nothing keeps the bound: the health word says so instead of being absent.
      this._backupAge = { cleanAt: performance.now(), failed: true };
    }

    // Wire Google Drive backup upload — SELF-HOSTED ONLY.
    //
    // On a CP-provisioned instance the control plane already runs restic backups, so a second
    // backup path to a third party adds exposure without adding safety. Since core#1240 that
    // exposure is concrete: the backup carries the merge ledger, which embeds email, phone,
    // vat_id and domain.
    //
    // The boundary is who HOSTS, not the word "managed": BYOK (`hosted`) runs on lynox hosts
    // too and gets the same CP backups — only the LLM key is the customer's. LYNOX_BILLING_TIER
    // is emitted to all three CP tiers and absent on self-host, which is exactly the check the
    // managed hook makes ~15 lines below. Same signal, same meaning, no new concept.
    // No `&& this._googleAuth` here: a brokered credential is built on the first
    // claim, long after this runs, and a boot-time check would leave the
    // uploader unwired for exactly the tenants the broker exists for. The
    // resolver below decides per call instead.
    if (this._backupManager) {
      try {
        // Both symbols from ONE dynamic import, INSIDE the try. The first version hoisted a
        // second `await import` above this block to reach the gate — outside the catch, in an
        // `init()` that has none, so a module-load failure in an OPTIONAL feature would have
        // been fatal to boot on every tier. A gate is not worth a crash.
        const { GDriveBackupUploader, driveBackupAllowed, driveUploadOptedIn, fileRootPin } = await import('./backup-upload-gdrive.js');
        // Cache the consent decision so the upload itself can ask it synchronously. This is what
        // makes a revoked opt-in take effect without a restart. Tier is NOT cached: it is asked
        // at the `driveBackupAllowed()` call that guards this block, because the environment
        // cannot change in a running process.
        this._driveGate = { driveUploadOptedIn };
        // TIER only, and deliberately: this condition is derived from the environment, which
        // cannot change inside a running process, so boot is the right place to ask it — and
        // provisioned instances then never build a credential shim they will not use.
        //
        // The user's opt-in is NOT asked here. It can change at runtime, so it is asked where the
        // upload happens (`uploadAllowed` above → `backup.ts` step 10), which is the only place
        // an answer can be current. One condition, one place, each where it can change: asking
        // consent in both would give two mechanisms that no single test can tell apart.
        if (driveBackupAllowed()) {
          // A resolving shim, not the instance: `BackupAuthProvider` is the two
          // methods the uploader calls, so a late-built credential is picked up
          // without threading the resolver through that module's public shape.
          // Refusing when there is nothing to resolve keeps the failure at the
          // upload, where it can be reported, rather than at boot.
          this._backupManager.setGDriveUploader(new GDriveBackupUploader({
            getAccessToken: async () => {
              const auth = this._googleAuth;
              if (!auth) throw new Error('Google is not connected — no Drive backup upload.');
              return auth.getAccessToken();
            },
            hasScope: (scope: string) => this._googleAuth?.hasUserScope(scope) ?? false,
            // §3.8: the backup upload is a Google call like any other and is
            // subject to `network_policy`. Same live context as the credential.
            hostPolicy: hostPolicyOf(this._toolContext),
          }, {
            // The root's id, kept in the data directory: after a restart the uploader takes the
            // folder it created, not whichever folder of that name a listing returns.
            rootPin: fileRootPin(getLynoxDir()),
          }));
        }
      } catch {
        // Non-critical — GDrive backup upload not available
      }
    }

    // Fire plugin session start hooks
    if (this.pluginManager) {
      void this.pluginManager.fireSessionStart();
    }

    // Register managed hosting usage hook (env-gated — only on managed instances)
    // Fatal: if the billing-tier env is set but the hook fails, engine must not
    // start (otherwise the managed customer uses Mistral for free without usage
    // tracking). Canonical LYNOX_BILLING_TIER, legacy LYNOX_MANAGED_MODE.
    if (readEnvAlias('LYNOX_BILLING_TIER')) {
      const { createManagedHook } = await import('./managed-hook.js');
      const clearance = this._toolContext.exactClearance;
      this.registerHooks(createManagedHook({
        onExactHeld: (held) => { void clearance?.reassert(held); },
        language: () => noticeLanguage(this.config.language),
      }));
    }

    // The control plane learns which Shopify shop each store connection holds: once now, for the
    // connections made before this report existed, and again whenever one is removed. Outside a
    // provisioned instance there is no control plane to tell, and nothing is sent.
    if (controlPlaneFromEnv() !== null && this._apiStore !== null) {
      const { wireShopifyShopReports } = await import('./shopify-shop-report.js');
      wireShopifyShopReports(this._apiStore);
    }

    // Fire orchestrator lifecycle hooks (for Pro extensions)
    for (const hook of this._hooks) {
      if (hook.onInit) {
        await hook.onInit(this).catch(() => { /* best-effort */ });
      }
    }
  }


  /** Create a new per-conversation session. */
  createSession(opts?: SessionOptions): Session {
    // Managed interactive (main-chat) sessions get a CP-owned per-run cost ceiling
    // (T-within): the main path otherwise sets no `costGuard`, so one
    // looping run could drain far past the entitlement balance. Defaulted ONLY when
    // the caller set none (the WorkerLoop's executeStandard always passes one — since the
    // budget admission landed it is the GRANT, often well below the worker's own constant,
    // so a reader must not take this branch as covering worker runs) and
    // ONLY on managed instances where the CP emits the ceiling env (self-host / BYOK
    // → undefined → unchanged). Ships atomically with the balance mirror
    // (managed-hook.ts) — FB-BOUND-3.
    if (!opts?.costGuard) {
      const ceilingUSD = this._resolveManagedRunCostCeilingUSD();
      if (ceilingUSD !== undefined) {
        opts = { ...opts, costGuard: { maxBudgetUSD: ceilingUSD } };
      }
    }
    return new Session(this, opts);
  }

  /**
   * The CP-owned per-run USD ceiling for managed interactive sessions, from the
   * `LYNOX_MANAGED_RUN_COST_CEILING_USD` env the control plane emits (pro
   * instance-env). Clamped like the flush interval so a managed tenant editing
   * their own .env cannot disable the guard (floor) or set it uselessly high
   * (ceiling). Absent (self-host / BYOK, no CP entitlement) → undefined → no
   * default guard is applied.
   */
  private _resolveManagedRunCostCeilingUSD(): number | undefined {
    const raw = process.env['LYNOX_MANAGED_RUN_COST_CEILING_USD'];
    if (raw === undefined) return undefined;
    const DEFAULT_USD = 10;
    const MIN_USD = 1;
    const MAX_USD = 50;
    const n = Number.parseFloat(raw);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_USD;
    return Math.min(Math.max(n, MIN_USD), MAX_USD);
  }

  /** Register pipeline tools on demand (saves ~350 tokens when not used) */
  registerPipelineTools(): void {
    if (this._pipelinesEnabled) return;
    this._pipelinesEnabled = true;
    this.registry
      .register(runWorkflowTool)
      .register(updateWorkflowTool)
      .register(exportWorkflowTool)
      .register(importWorkflowTool)
      .register(diagnoseWorkflowTool)
      .register(saveWorkflowTool);
    // Update tool context with pipeline dependencies
    this._toolContext.tools = this.registry.getEntries();
    this._toolContext.runHistory = this.runHistory ?? null;
  }

  /** Register the six data-store tools. Called once at boot, as soon as the store
   *  opens (`_initCoreTools`); any later call is a no-op. */
  registerDataStoreTools(): void {
    if (this._dataStoreEnabled || !this._dataStore) return;
    this._dataStoreEnabled = true;
    this.registry
      .register(dataStoreCreateTool)
      .register(dataStoreInsertTool)
      .register(dataStoreQueryTool)
      .register(dataStoreListTool)
      .register(dataStoreDeleteTool)
      .register(dataStoreDropTool);
  }

  addTool<T>(entry: ToolEntry<T>): void {
    this.registry.register(entry);
  }

  /** Register a tool without recreating agents */
  registerTool<T>(entry: ToolEntry<T>): void {
    this.registry.register(entry);
  }

  // ── Getters ──

  getRegistry(): ToolRegistry { return this.registry; }
  getMemory(): Memory | null { return this.memory; }
  getRunHistory(): RunHistory | null { return this.runHistory; }
  getEngineDb(): EngineDb | null { return this.engineDb; }

  /** One pass of the connection erasure sweep (PRD source-connection R8-3). Never throws. */
  sweepConnectionErasures(): void {
    // First the cleanup of the profile files from before engine.db (`ApiStore.flatFilesPass`, never
    // throws), so the sweep the owner's delete starts leaves no file of the deleted profile. Once the
    // directory is empty, the store erasures that ended failed at their `files` step go on.
    sweepFlatFiles(this._apiStore, this._toolContext.containmentErasure ?? null);
    // Every store connection erasure still running goes on, at boot and on each pass: no boot
    // clears a mark, and a run already going is not started twice (`runOnce`).
    try {
      void this._toolContext.containmentErasure?.resumeOpen();
    } catch (err: unknown) {
      process.stderr.write(`[lynox] containment erasure resume failed: ${err instanceof Error ? err.name : 'error'}\n`);
    }
    // A deleted chat's cleanup after the commit that failed or never ran (`retryChatCleanups`):
    // only history.db, so also without engine.db. Never throws; a pass already going is skipped.
    const history = this.runHistory;
    if (history) {
      void retryChatCleanups(this.getContainedSinks(), history.getDb()).catch((err: unknown) => {
        process.stderr.write(`[lynox] deleted chat cleanup sweep failed: ${err instanceof Error ? err.name : 'error'}\n`);
      });
    }
    if (!this.engineDb || !this.runHistory) return;
    try {
      const audit = this._toolContext.auditLog;
      // The audit row of R8-3: the attempt and each change of a store's state, under the owner,
      // who alone starts an erasure (api_setup). Ids and the state only, never content.
      runConnectionErasureSweeps(this.engineDb.getDb(), this.runHistory.getDb(), new Date(), audit === null ? undefined : (record, state) => {
        audit.record({
          principal: OWNER_PRINCIPAL, action: 'connection.erasure.run-history',
          target: `${record.connectionId} ${state}`,
          phase: state === 'done' ? 'done' : state === 'pending' ? 'attempt' : state === 'not reached' ? 'refused' : 'failed',
          correlationId: `connection-erasure-${record.id}`,
        });
      });
    } catch (err: unknown) {
      process.stderr.write(`[lynox] connection erasure sweep failed: ${err instanceof Error ? err.name : 'error'}\n`);
    }
  }

  private _approvalStore: ApprovalStore | null = null;
  /** The approval queue's store over engine.db, or null when engine.db is unavailable. Built on
   *  first use and kept, so every run files into the same handle. */
  getApprovalStore(): ApprovalStore | null {
    if (this.engineDb === null) return null;
    if (this._approvalStore === null) {
      // Every filed entry tells the owner, whichever run filed it.
      this._approvalStore = new ApprovalStore(this.engineDb, {
        onFiled: createApprovalNotifier({ router: this._notificationRouter, enabled: approvalQueueEnabled, language: () => this.config.language }),
      });
    }
    return this._approvalStore;
  }
  private _approvalExecutor: ApprovalExecutor | null = null;
  /** The approval queue's executor, or null when engine.db is unavailable. Built on first use. */
  getApprovalExecutor(): ApprovalExecutor | null {
    const store = this.getApprovalStore();
    if (store === null) return null;
    if (this._approvalExecutor === null) {
      this._approvalExecutor = new ApprovalExecutor({
        store,
        mail: () => this.getMailContext(),
        audit: () => this.getAuditLog(),
        threads: () => this.getThreadStore(),
        isMandateLive: (id) => liveIn(this._mandateEnds)(id),
      });
    }
    return this._approvalExecutor;
  }

  /**
   * The approval queue's two loops. The sweep
   * runs at boot and every 5 minutes whether the queue is on or not, so entries from an
   * on-period still expire and are purged after it is turned off. The executor ticks every 30
   * seconds and sends only while the queue is on; each tick sends at most one entry.
   */
  private _startApprovalQueue(): void {
    const store = this.getApprovalStore();
    if (store === null) return;
    const sweep = (): void => {
      try {
        store.sweep({ engineStartedAt: this._startedAt, flagOn: approvalQueueEnabled() });
      } catch (err: unknown) {
        process.stderr.write(`[lynox] approval queue sweep failed: ${err instanceof Error ? err.name : 'error'}\n`);
      }
    };
    sweep();
    // run-group-starter: both intervals are started outside any run's group, so neither the sweep nor
    // the executor's sends can carry one; they live as long as the engine and are cleared at shutdown.
    this._approvalSweepTimer = runOutsideGroup(() => setInterval(sweep, 5 * 60_000));
    this._approvalSweepTimer.unref?.();
    const tick = (): void => {
      this._approvalTick().catch((err: unknown) => {
        process.stderr.write(`[lynox] approval queue executor failed: ${err instanceof Error ? err.name : 'error'}\n`);
      });
    };
    // run-group-starter: started outside any run's group, as the sweep above.
    this._approvalExecutorTimer = runOutsideGroup(() => setInterval(tick, 30_000));
    this._approvalExecutorTimer.unref?.();
  }

  /** One executor tick, only while the queue is on: off, nothing is sent. */
  private async _approvalTick(): Promise<TickResult> {
    if (!approvalQueueEnabled()) return null;
    return (await this.getApprovalExecutor()?.tick()) ?? null;
  }

  getAuditLog(): AuditLog | null { return this._toolContext.auditLog; }
  /** When each mandate ends (mandate-ends.ts), or null when engine.db is unavailable. */
  getMandateEnds(): MandateEnds | null { return this._mandateEnds; }
  /** When the owner's sessions were last ended; null without engine.db, and then none can be ended. */
  getOwnerSessions(): OwnerSessions | null { return this._ownerSessions; }
  /** The plugin doors the owner lets be treated like other writes; only the owner's routes write it. */
  getPluginDoorAllows(): PluginDoorAllowStore | null { return this._pluginDoorAllows; }
  /** The live generation of the owner's sessions: the store's, or this boot's without engine.db. Throws when the store cannot be read. */
  liveOwnerGeneration(): number { return this._ownerSessions !== null ? this._ownerSessions.generation() : this._ownerSessionsFallback ?? 0; }

  /** Whether the plan's latest question was closed because a mandate ended. */
  private closedPromptOf(triggerId: string): boolean {
    try {
      return this._promptStore?.getLatestForTrigger(triggerId)?.closed_reason === 'mandate_ended';
    } catch {
      return false;
    }
  }

  /**
   * Pauses every plan with a proven ended member (`plan-pause.ts`), then closes the open question
   * of every paused plan. The pause is written first and holds even when closing the question
   * fails; that is tried again on the next sweep for as long as the plan is paused and its
   * question open. Never throws.
   */
  private pausePlansOfEndedMandates(): void {
    const db = this.engineDb?.getDb();
    const ends = this._mandateEnds;
    // Switched off, `pauseEndedPlans` returns before it reads or closes anything.
    if (db === undefined || ends === null) return;
    const prompts = this._promptStore;
    try {
      pauseEndedPlans({
        db, endOf: (id) => ends.endRow(id), closedPromptOf: (id) => this.closedPromptOf(id),
        ...(prompts !== null ? { closeQuestion: (id: string) => { prompts.expirePendingForTrigger(id, 'plan_paused'); } } : {}),
      });
    } catch (err: unknown) {
      process.stderr.write(`[lynox] pausing plans of ended mandates failed: ${processErrorText(err)}\n`);
    }
  }

  /** Ends what mandates whose grant has ended are running (§3.13 B8). See the sweep in `init`. */
  private endEndedMandateRuns(): void {
    const isLive = (mandateId: string): boolean => liveIn(this._mandateEnds)(mandateId);
    const parts: ReadonlyArray<readonly [string, () => unknown]> = [
      // First, so a run of a plan paused now is stopped by the part after it.
      ['plan pauses', () => this.pausePlansOfEndedMandates()],
      ['chat runs', () => this._runExecutor?.abortEnded(isLive)],
      ['worker runs', () => this._workerLoop?.stopEndedStarters(isLive)],
      ['run tails', () => this._runBufferManager?.closeEndedTails(isLive)],
    ];
    for (const [what, end] of parts) {
      try {
        end();
      } catch (err: unknown) {
        process.stderr.write(`[lynox] ending ended mandates' ${what} failed: ${processErrorText(err)}\n`);
      }
    }
  }
  /** The owner's releases of vault names to profiles a mandate wrote, or null without engine.db. */
  getSecretReleases(): SecretReleases | null { return this._toolContext.secretReleases; }
  getVaultNameBindings(): VaultNameBindings | null { return this._toolContext.vaultNameBindings; }
  /** Onboarding Wave 1 flag store, or null when engine.db is unavailable (→ fail-open). */
  getOnboardingFlagStore(): OnboardingFlagStore | null { return this._onboardingFlagStore; }
  getContext(): LynoxContext | null { return this.context; }
  getBriefing(): string | undefined { return this.briefing; }
  getBriefingOwnBlocks(): readonly string[] { return [...this.briefingOwnBlocks]; }
  getSecretsBriefing(): string | undefined { return this.secretsBriefing; }
  /** Freshly compute the first-turn task overview (overdue / due tasks) — pure SQL,
   *  no LLM. Called per-Session so the overview is current, not frozen at engine boot.
   *  Defaults to the engine's resolved scopes. Best-effort: never throws into bring-up.
   *  Built for `reader`, the principal the session is built for: a plan whose words come from a
   *  chat that reader may not read, or from a chat that is gone (`planChatUnreadable`, the rule of
   *  GET /api/triggers and the task tools), is named by `unsharedChatPlan` instead of its title.
   *  The owner reads every title. A read that fails leaves the overview out (fail-closed).
   *  `named` is called with every plan the overview names whole, so a plan's run the overview is
   *  delivered to can note them (`Session`, `noteRunReadChats`). */
  getTaskBriefing(scopes?: MemoryScopeRef[], reader: RequestPrincipal = OWNER_PRINCIPAL, named?: (t: TriggerRecord) => void): string | undefined {
    const tm = this._taskManager;
    if (!tm) return undefined;
    try {
      if (isOwnerPrincipal(reader)) {
        const whole = named !== undefined ? (t: TriggerRecord): string => { named(t); return t.title; } : undefined;
        return tm.getBriefingSummary(scopes ?? this.activeScopes, whole) || undefined;
      }
      const ctx = this._toolContext;
      const notice = WORKER_NOTICES[noticeLanguage(this.config.language)].unsharedChatPlan;
      const titleOf = (t: TriggerRecord): string => planChatUnreadable(t, ctx.runHistory, {
        unreadable: (chats) => chatsReaderCannotRead(reader, ctx.runHistory, ctx.containment, ctx.threadStore, chats),
        gone: (chats) => chatsGone(ctx.threadStore, chats),
      }) ? notice : (named?.(t), t.title);
      return tm.getBriefingSummary(scopes ?? this.activeScopes, titleOf) || undefined;
    } catch {
      return undefined;
    }
  }
  getActiveScopes(): MemoryScopeRef[] { return this.activeScopes; }
  getUserId(): string | null { return this.userId; }
  getEmbeddingProvider(): EmbeddingProvider | null { return this.embeddingProvider; }
  getKnowledgeLayer(): KnowledgeLayer | null { return this.knowledgeLayer; }
  /**
   * The places a chat's content is erased from: the user's delete of a chat and the erasure of a
   * store connection's data both run through these (`thread-erasure.ts`). A store added later
   * registers its own sink here.
   */
  getContainedSinks(): ContainedSinkRegistry {
    if (this._containedSinks === null) {
      this._containedSinks = new ContainedSinkRegistry();
      registerThreadContentSinks(this._containedSinks, {
        knowledgeLayer: () => this.knowledgeLayer,
        durableStore: () => this.durableStoreForRemoval(),
        threadStore: () => this._threadStore,
        promptStore: () => this._promptStore,
      });
      // Only a store connection's erasure runs these: its bulk runs and what hangs on them.
      registerStoreErasureSinks(this._containedSinks, {
        triggers: () => (this.engineDb ? new TriggerStore(this.engineDb) : null),
        bulkLedger: () => this._bulkLedgerIfOn,
      });
      // And what the contained chats left outside themselves: queued mails, plans and workflows.
      registerContainedGapSinks(this._containedSinks, {
        triggers: () => (this.engineDb ? new TriggerStore(this.engineDb) : null),
        workflows: () => {
          const engineDb = this.engineDb;
          const history = this.runHistory;
          if (engineDb === null || history === null) return null;
          const store = new WorkflowStore(engineDb);
          const reads = history.workflowRunReads();
          return { removeExact: (id: string) => store.removeExact(id, reads) };
        },
      });
      // What the contained chats learned, and the subjects their writes created.
      registerContainedKnowledgeSinks(this._containedSinks, {
        durableStore: () => this.durableStoreForRemoval(),
        knowledgeLayer: () => this.knowledgeLayer,
        threadStore: () => this._threadStore,
        recordStore: () => this._dataStore,
        sweepsDir: () => join(getLynoxDir(), 'sweeps'),
      });
      // Tables a contained chat wrote, stamped with its store connections.
      this._containedSinks.register(datastoreStampedSink(() => this._dataStore, () => join(getLynoxDir(), 'datastore.db')));
      // Reports a contained chat saved, with their versions and the notes of which run saved them.
      this._containedSinks.register(artifactsStampedSink(() => this._artifactStore, () => this.runHistory, {
        stampedDir: () => stampedArtifactsDir(),
        historyDb: () => join(getLynoxDir(), 'history.db'),
      }));
      // Keyword cards a shop chat proposed, stamped with its store connections.
      this._containedSinks.register(keywordCardsSink);
    }
    return this._containedSinks;
  }

  private _keywordCards: KeywordCardStore | null = null;
  /** The keyword card store over engine.db, or null when engine.db is unavailable. Built on first use. */
  getKeywordCardStore(): KeywordCardStore | null {
    if (this.engineDb === null) return null;
    if (this._keywordCards === null) this._keywordCards = new KeywordCardStore(this.engineDb.getDb());
    return this._keywordCards;
  }

  /**
   * The owner's settings a keyword card's decision binds: the location and language the owner set
   * (`keyword_settings`, written only by the owner-only config route) and the endpoint, which is
   * search volume for every decision so far. None set: null, and every decision is refused.
   */
  getKeywordCardSettings(): KeywordCardSettings | null {
    const set = this.userConfig.keyword_settings;
    if (!isKeywordSettingsValue(set)) return null;
    const params: KeywordCardParams = { endpoint: 'search_volume', locationCode: set.location_code, languageCode: set.language_code };
    return { params: () => params };
  }

  /** See {@link durableStoreForRemoval}. */
  durableStoreForRemoval(): Promise<import('./knowledge-store.js').KnowledgeStore | null> {
    return durableStoreForRemoval(this);
  }
  /** Durable Knowledge Substrate (DK.1) store, or null when `durable_memory_enabled` is off. */
  getKnowledgeStore(): import('./knowledge-store.js').KnowledgeStore | null { return this._knowledgeStore; }
  /** Why the legacy memory tools are registered, or `null` for the durable ones; set where they are registered. */
  getLegacyMemoryReason(): LegacyMemoryReason | null { return this._legacyMemory; }
  getToolContext(): ToolContext { return this._toolContext; }
  getSecretStore(): SecretStore | null { return this.secretStore; }

  /** The secret store's resolve guard: {@link resolveGuardAllows} over this engine's state. */
  private resolveGuard(name: string): boolean {
    return resolveGuardAllows({
      profilesKnown: this._profilesKnown,
      apiStore: this._apiStore,
      ends: this._mandateEnds,
      fromEnvironment: (n) => this.secretStore?.isEnvironmentSecret(n) === true,
    }, name);
  }
  getThreadStore(): import('./thread-store.js').ThreadStore | null { return this._threadStore; }

  /**
   * What a bulk run's planner is read against (§3.13 B7). With no store of ends every mandate
   * counts as ended; with no thread store a run from before v31 is refused and not ended.
   */
  getBulkOwnership(): import('./bulk-ledger.js').BulkOwnership {
    const threads = this._threadStore;
    return {
      isLive: (mandateId) => liveIn(this._mandateEnds)(mandateId),
      threadCreator: (threadId) => threads?.getThread(threadId)?.created_by,
      threadsKnown: threads !== null,
    };
  }

  /** The subject-graph store, or null when `subject_graph_enabled` is off. Present for
   *  the R2b read surface (subjects list → footprint); reads only on the HTTP path. */
  getSubjectStore(): import('./subject-store.js').SubjectStore | null { return this._subjectStore; }

  /**
   * Record-on-spine R2b: the id-keyed, on-demand subject-footprint read (records +
   * threads timeline + adjacent memories/tasks). Returns null when the subject-graph
   * flag is off (reader unwired) OR the id is stale/purged. On-demand only — never on
   * the per-turn retrieve() hot path. The consuming read-only UI surface lands as the
   * follow-on sub-slice.
   */
  getSubjectFootprint(
    subjectId: string,
    opts: { limit?: number | undefined; reader: import('./stamp-read-rule.js').StampReader },
  ): import('./subject-footprint-reader.js').SubjectFootprint | null {
    return this._subjectFootprintReader?.getFootprint(subjectId, opts) ?? null;
  }

  /**
   * The Google credential, building a BROKERED one if there is none.
   *
   * The claim route used to gate on `getGoogleAuth()`, which is circular: the
   * claim is what CREATES the credential, and on a brokered tenant no client
   * pair ever resolves, so the gate refused exactly the user the broker exists
   * for (PRD Stage 1 §3.2).
   *
   * Gated on the control-plane identity, not on `isManagedBrokerPair` — that
   * one needs `source === 'env'` and is false in broker mode by construction.
   * A self-host instance with no pair gets `null` and the caller refuses, which
   * is correct: there is nothing for it to claim.
   */
  async ensureGoogleAuth(): Promise<import('../integrations/google/google-auth.js').GoogleAuth | null> {
    if (this._googleAuth) {
      if (process.env['LYNOX_MANAGED_INSTANCE_ID']) this._googleAuthHeld = true;
      return this._googleAuth;
    }
    if (!process.env['LYNOX_MANAGED_INSTANCE_ID']) return null;
    return this._googleAuthSlot(null, 'any');
  }

  /**
   * The process's one Google credential: created only when there is none, no creation is under
   * way and no revoke holds the vault's token (`withGoogleAuthToRevoke`); otherwise the existing
   * one or the one being created. One of the two callers of `_createGoogleAuth` (the other builds
   * a revoke's credential, which is never installed), and the only place `_googleAuth` is
   * assigned, from null only, so no caller replaces an instance another holder still uses.
   *
   * `keep` says what a new credential must hold to be kept: `'any'` keeps it as built (a pair, or
   * the claim path that fills it), `'broker-handle'` only when it loaded a token with the control
   * plane's refresh handle — without a pair, a token without one cannot be refreshed. A failed
   * build leaves the slot empty, and the next call creates.
   */
  private async _googleAuthSlot(
    pair: { clientId: string; clientSecret: string } | null,
    keep: 'any' | 'broker-handle',
  ): Promise<import('../integrations/google/google-auth.js').GoogleAuth | null> {
    if (this._googleAuth) return this._googleAuth;
    if (this._googleRevoking) {
      // A revoke of a token no credential took is running: nothing is built until it ends, and
      // then everything is looked at again.
      await this._afterGoogleRevoke();
      return this._googleAuthSlot(pair, keep);
    }
    if (this._googleAuthCreating) {
      // A creation for another purpose may have kept nothing (a broker build that found no
      // handle); a caller that keeps anything then creates its own.
      const joined = await this._googleAuthCreating;
      return joined === null && keep === 'any' ? this._googleAuthSlot(pair, keep) : joined;
    }
    let creating: Promise<import('../integrations/google/google-auth.js').GoogleAuth | null> | undefined;
    creating = (async () => {
      try {
        let built: import('../integrations/google/google-auth.js').GoogleAuth | null = null;
        try {
          built = await this._createGoogleAuth(pair);
        } catch {
          // Google Workspace init failed — non-critical, continue without it
        }
        if (built !== null && keep === 'broker-handle' && !built.hasBrokerRefreshHandle()) built = null;
        if (this._googleAuth === null && built !== null) this._googleAuth = built;
        if (built !== null && this._googleAuth === built) this._googleAuthHeld = true;
        return this._googleAuth;
      } finally {
        // Only this creation's own entry: a caller that started a new one after it keeps its own.
        if (this._googleAuthCreating === creating) this._googleAuthCreating = null;
      }
    })();
    this._googleAuthCreating = creating;
    return creating;
  }

  /**
   * The `connections` row for Google — a mirror of the credential, written
   * from the ONE hook every token write and delete now goes through
   * (PRD Stage 1 §3.10, D8).
   *
   * **Row = metadata, vault = material**, the split the `api` rows already use.
   * The row records what the connection IS; the token stays in its vault slot
   * and is named here only by key. Nothing reads the row yet — Stage 1 writes
   * the slot so a later push source has a plug-point, and moves nothing.
   *
   * The id is the CONSTANT `google`, not the address: one vault slot, no PII in
   * a primary key, and a reconnect under a different account updates the row
   * instead of orphaning the old one.
   */
  /**
   * Build a `GoogleAuth` with everything the engine owes it — including the
   * §3.10 token-change hook.
   *
   * Two callers: the creation slot, through which every installed credential is built (init,
   * `reloadGoogle`, the claim path after the §3.2 fork, the broker build), and the revoke's
   * credential, built for one revoke and never installed. A hook attached at some sites only would
   * leave the connection row unwritten for exactly the brokered tenant, and nothing would say so,
   * so the options are assembled once, here. The revoke's credential gets no hooks (`hooks:
   * false`): it must not write a record or the connection row for a consent the installed
   * credential may hold; its caller announces the disconnect itself.
   */
  private async _createGoogleAuth(
    pair: { clientId: string; clientSecret: string } | null,
    opts: { serviceAccount: boolean; hooks: boolean } = { serviceAccount: true, hooks: true },
  ): Promise<import('../integrations/google/google-auth.js').GoogleAuth> {
    const { createGoogleAuth } = await import('../integrations/google/index.js');
    const cfg = this._googleAuthConfig(pair);
    const hooks = opts.hooks ? {
      onTokenChange: (event: import('../integrations/google/google-auth.js').GoogleTokenChange) => { this._onGoogleTokenChange(event); },
      // The grant a stored token belongs to, and the record of Google's refusal of it, both in
      // engine.db. Read through the getter: engine.db can be absent (degraded mode), and then the
      // token is stored without a grant and the next boot with engine.db gives it one.
      mintGrant: googleMintHandler(() => this.engineDb?.getDb() ?? null),
      onProviderRevoked: googleProviderRevokedHandler(() => this.engineDb?.getDb() ?? null),
    } : {};
    return createGoogleAuth({
      ...cfg,
      serviceAccountKeyPath: opts.serviceAccount ? cfg.serviceAccountKeyPath : undefined,
      vault: this.secretVault ?? undefined,
      // The live host-policy view (§3.8). `_toolContext` is created once in the
      // constructor and mutated in place, so this reference keeps seeing the
      // CURRENT policy — a snapshot would freeze the value this credential was
      // built under.
      hostPolicy: hostPolicyOf(this._toolContext),
      ...hooks,
    });
  }

  /** The boot's Google part (`runGoogleEpochBoot`). A failure costs the record, never the boot. */
  private _bootGoogleEpochs(): void {
    if (this.engineDb === null) {
      process.stderr.write('[lynox:google] engine.db is not available: the Google epochs are left as they are.\n');
      return;
    }
    try {
      runGoogleEpochBoot(this.engineDb.getDb(), this.secretVault, this._googleAuth, new Date());
    } catch (err: unknown) {
      process.stderr.write(`[lynox:google] The Google epoch boot failed, retried next boot: ${processErrorText(err)}\n`);
    }
  }

  /**
   * The record of a person's removal of the Google connection, written by its route before the
   * removal runs, by the grant `google` holds now. Synchronous: the route calls it before its first
   * await. Best effort: it never fails the removal (`recordGoogleRemoval`).
   */
  recordGoogleRemoval(google: GoogleGrantHolder, cause: GoogleRemovalCause, principal: 'owner' | 'cp'): GoogleRemovalOutcome {
    return recordGoogleRemoval(this.engineDb?.getDb() ?? null, this.secretVault, google, cause, principal, new Date());
  }

  private _onGoogleTokenChange(
    event: import('../integrations/google/google-auth.js').GoogleTokenChange,
  ): void {
    // Mail first: it does not depend on the connection store.
    this._mailFollowsGoogleToken(event);
    const store = this._connectionStore;
    if (!store) return;
    if (event.reason === 'disconnect' || event.tokenData === null) {
      // Kind-scoped, so a foreign row that happens to sit on this id is not
      // deleted along with a Google disconnect.
      store.remove('google', 'google');
      return;
    }

    const existing = store.get('google');
    // ⚠ `connections.id` is a GLOBAL primary key (`engine-db.ts`), not scoped by
    // kind, and `upsert` conflicts on `id` alone. An `api` profile's id comes
    // from `slugify(title)`, so a user who sets up an API called "Google" owns
    // this id first — and an unconditional upsert would silently replace their
    // kind, name, endpoints, auth shape and vault keys, and repoint any trigger
    // that references the row. Nothing here is worth that: the Google row is a
    // slot nothing reads yet.
    //
    // Skipping is the small half of the fix. The structural half — scoping the
    // key by `(id, kind)` — is a schema migration on a table three kinds share.
    if (existing && existing.kind !== 'google') {
      console.warn(`[lynox] connection id "google" is held by a ${existing.kind} connection — leaving it alone and not registering the Google row`);
      return;
    }
    // `granted_at` marks the CONSENT, so a refresh must not rewrite it — a
    // refresh replaces an access token under an authorisation that already
    // exists, and a timestamp that moves on every refresh answers "when was
    // this last used", which is a different question nobody asked.
    const grantedAt = (() => {
      if (!existing || event.reason !== 'refresh') return new Date().toISOString();
      try {
        const prev = JSON.parse(existing.configJson) as { granted_at?: unknown };
        return typeof prev.granted_at === 'string' ? prev.granted_at : new Date().toISOString();
      } catch {
        return new Date().toISOString();
      }
    })();
    store.upsert({
      id: 'google',
      kind: 'google',
      // Capped: the address comes from the control plane's reading of the
      // consent and is only presence-checked on the way in. It used to live
      // solely inside the encrypted vault blob; this row is plaintext, so an
      // unbounded value would be a new place for a long or odd one to land.
      name: (event.tokenData.email ?? 'Google').slice(0, 320) || 'Google',
      subjectId: null,
      direction: 'outbound',
      configJson: JSON.stringify({
        scopes: event.tokenData.scopes,
        client_source: this._googleClientSource,
        granted_at: grantedAt,
      }),
      // The constant, not a copy of its value: a rename would otherwise
      // desync the row from the slot it names, with no signal anywhere. Read
      // from a LEAF module — importing it from `google-auth.ts` would be the
      // engine's only static Google import and would pull the integration,
      // `node:http` and the egress guard into startup.
      vaultKeys: [GOOGLE_OAUTH_TOKENS_KEY],
      status: 'active',
    });
  }

  /**
   * The Google mailbox follows the credential. A grant or a disconnect first detaches the old
   * account's mailbox, synchronously, so nothing sends or reads through it any more, then queues a
   * sync that attaches the mailbox of the account connected now. Both end the owner's removal of
   * the mailbox: a new consent brings it back. A refresh queues a sync only when the mailbox is out
   * of step (a scope gained or lost), so an ordinary refresh costs nothing.
   */
  private _mailFollowsGoogleToken(event: import('../integrations/google/google-auth.js').GoogleTokenChange): void {
    const mail = this._mailContext;
    try {
      if (event.reason === 'grant' || event.reason === 'disconnect' || event.tokenData === null) {
        this._mailStateDb?.setGoogleMailboxRemoved(false);
        if (mail === null) return;
        mail.detachGoogle();
        void mail.syncGoogle().catch(() => { /* the next event retries */ });
        return;
      }
      if (mail !== null && mail.googleOutOfStep()) void mail.syncGoogle().catch(() => { /* the next event retries */ });
    } catch (err: unknown) {
      process.stderr.write(`[lynox:mail] The Google mailbox could not follow a token change: ${processErrorText(err)}\n`);
    }
  }

  /** After a reload reconfigured or created the credential: the mailbox follows it. */
  private _mailFollowsGoogleReload(): void {
    const mail = this._mailContext;
    if (mail === null) return;
    mail.detachGoogle();
    void mail.syncGoogle().catch(() => { /* the next event retries */ });
  }

  /**
   * The Google credential, or null when there is none to use. The process keeps one object across
   * configuration changes (`reloadGoogle`); one left with no pair, no token and no key reads as
   * absent here after a reload, as it did when a reload dropped it. Until a reload it stays, as
   * the built instance did: a revoke empties it without making it disappear, and the claim path
   * (`ensureGoogleAuth`) installs it for the claim that fills it.
   */
  getGoogleAuth(): import('../integrations/google/google-auth.js').GoogleAuth | null {
    const google = this._googleAuth;
    return google !== null && (google.isConfigured || this._googleAuthHeld) ? google : null;
  }
  getMailContext(): import('../integrations/mail/context.js').MailContext | null { return this._mailContext; }
  /** The mail-state.db handle, for the Art. 17 erasure; `null` when mail never initialised. */
  getMailStateDb(): import('../integrations/mail/state.js').MailStateDb | null { return this._mailStateDb; }
  /** Art. 17: drop the in-memory project manifest so shutdown does not write it back. */
  forgetProjectManifest(): void { this.currentManifest = null; }
  getInboxRuntime(): import('../integrations/inbox/bootstrap.js').InboxRuntime | null { return this._inboxRuntime; }
  /** Whether a provider switch is rebuilding the inbox runtime right now (it re-classifies on the way). */
  isInboxRebootstrapping(): boolean { return this._inboxRebootstrapInflight !== null; }

  /**
   * Slice B3 — the reusable **Agent→User escalation primitive**: open (or BUMP)
   * an UNREAD chat thread seeded with `body` as context, and fire a push that
   * merely POINTS at it (the wakeup, not the content). One thread per `key`
   * (e.g. a task id), bumped on repeat (a flaky daily cron → one thread with
   * history, not N threads). The thread is a normal resumable chat thread — the
   * user opens it and replies; Slice C adds the fix/retry tools that act on the
   * reply. Returns the thread id, or null when there is no ThreadStore (a
   * headless setup) — in which case it degrades to a bare push so the user is
   * still notified. Generic by design so the post-sprint Triggers primitive
   * docks here with no second pour.
   */
  escalateToUser(opts: EscalateOpts): { threadId: string } | null {
    return runEscalation(this.getThreadStore(), this.getNotificationRouter(), { ...opts, onReported: this.escalationReporter(opts.onReported) }, this.getRunHistory());
  }

  /**
   * What to call once a wakeup to the owner has answered: the caller's own record, then the
   * hooks' `onEscalationReported`. `escalateToUser` uses it with `'escalation'`; a scheduled
   * run's question (a task's, a workflow's) with `'question'`, so the control plane mails that
   * a run is waiting rather than that something failed. The caller's record is the same for
   * both: the kind goes to the hooks only.
   */
  escalationReporter(
    caller?: (delivery: DeliverySummary, detail?: DeliveryDetail) => void,
    kind: EscalationNoticeKind = 'escalation',
  ): (delivery: DeliverySummary, detail?: DeliveryDetail) => void {
    // The caller's record and the hooks each run in their own try/catch: a caller whose record
    // throws must not keep the hooks from hearing of an escalation that reached nobody, and a
    // hook that throws must not cost the caller its record. The switch is read when the wakeup
    // has answered, not here, so turning it off takes effect without a restart.
    // `detail` is for the caller's own record only; the hooks hear the summary, as before.
    return (delivery: DeliverySummary, detail?: DeliveryDetail): void => {
      if (caller) {
        try { caller(delivery, detail); } catch (err: unknown) {
          process.stderr.write(`[escalation] recording the delivery failed: ${processErrorText(err)}\n`);
        }
      }
      if (this.userConfig.escalation_mail === false) return;
      for (const hook of this._hooks) {
        if (!hook.onEscalationReported) continue;
        try { hook.onEscalationReported(delivery, kind); } catch (err: unknown) {
          process.stderr.write(`[escalation] a hook failed on the delivery: ${processErrorText(err)}\n`);
        }
      }
    };
  }

  /**
   * Register the four Google tools. Called ONCE from init, before any
   * credential exists — the entries resolve their auth per call.
   *
   * This exists so the registration loop has one home. It used to be an inline
   * `for` duplicated here and in `reloadGoogle()`, each under its own copy of
   * the `createGoogleTools` block; a change to one was a change nobody made to
   * the other.
   */
  private async registerGoogleTools(): Promise<void> {
    try {
      const { createGoogleTools } = await import('../integrations/google/index.js');
      const { tools } = createGoogleTools(() => this.getGoogleAuth());
      for (const tool of tools) {
        this.registry.register(tool);
      }
    } catch {
      // Non-critical: without the tools the agent simply cannot reach Google.
    }
  }

  /** Whether the vault holds a Google token, whether or not a credential took it: a live grant at Google either way. */
  googleTokenStored(): boolean {
    return (this.secretVault?.get(GOOGLE_OAUTH_TOKENS_KEY) ?? null) !== null;
  }

  /**
   * Run a revoke on the credential it acts on, and answer its result; null when there is nothing
   * to revoke. The credential in use when there is one (after a creation under way has ended).
   * Otherwise, while the vault still holds a token no credential took (a restart without a client
   * pair, a brokered token without a handle), one built for this revoke alone — without a client
   * pair, a service account or hooks, never installed — while every creation in the slot waits
   * (`_googleRevoking`). So no credential can take the token while it is being removed. The
   * disconnect is announced here once the vault holds no token, as the installed credential's
   * hook would.
   */
  async withGoogleAuthToRevoke<T>(
    run: (google: import('../integrations/google/google-auth.js').GoogleAuth) => Promise<T>,
  ): Promise<T | null> {
    if (this._googleAuthCreating) {
      await this._googleAuthCreating;
      return this.withGoogleAuthToRevoke(run);
    }
    const google = this.getGoogleAuth();
    if (google !== null) return run(google);
    if (!this.googleTokenStored()) return null;
    if (this._googleRevoking) {
      await this._afterGoogleRevoke();
      return this.withGoogleAuthToRevoke(run);
    }
    let release!: () => void;
    this._googleRevoking = new Promise<void>((resolve) => { release = resolve; });
    try {
      const own = await this._createGoogleAuth(null, { serviceAccount: false, hooks: false });
      const result = await run(own);
      if (!this.googleTokenStored()) this._onGoogleTokenChange({ reason: 'disconnect', tokenData: null });
      return result;
    } finally {
      this._googleRevoking = null;
      release();
    }
  }

  /**
   * Wait for a running revoke (`_googleRevoking`), at most `GOOGLE_REVOKE_WAIT_MS`. Past that the
   * caller fails with `GoogleConnectionBusyError` rather than building beside it.
   */
  private async _afterGoogleRevoke(): Promise<void> {
    const revoking = this._googleRevoking;
    if (revoking === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<'expired'>((resolve) => {
      // run-group-starter: a bounded wait for one revoke; cleared below, holds nothing open.
      timer = setTimeout(() => { resolve('expired'); }, Engine.GOOGLE_REVOKE_WAIT_MS);
      timer.unref?.();
    });
    try {
      if (await Promise.race([revoking.then(() => 'done' as const), expired]) === 'expired') {
        throw new GoogleConnectionBusyError();
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** How long a creation waits for a running revoke before it gives up (`_afterGoogleRevoke`). */
  static GOOGLE_REVOKE_WAIT_MS = 60_000;

  /**
   * The credential of a brokered connection stored in the vault, or null.
   *
   * A brokered tenant never resolves a client pair, but its connection survives in the vault.
   * Built only with the control-plane identity and a stored token, and kept only when that token
   * carries the broker's refresh handle: without a pair, a token without one (or one that does
   * not parse) cannot be refreshed, so the user is shown "not connected" and can connect again.
   * Nothing is constructed when no token is stored. Used by the boot and by `reloadGoogle`.
   */
  private async _brokeredGoogleAuthFromVault(): Promise<import('../integrations/google/google-auth.js').GoogleAuth | null> {
    if (!process.env['LYNOX_MANAGED_INSTANCE_ID'] || !this.secretVault?.get(GOOGLE_OAUTH_TOKENS_KEY)) return null;
    return this._googleAuthSlot(null, 'broker-handle');
  }

  /**
   * Apply a credential change to the Google credential, and answer whether it is connected now.
   *
   * It touches neither the tool registry nor the instance: the credential that exists takes the new
   * configuration in place (`GoogleAuth.reconfigure`), so the tools, the mail context and any
   * route mid-request all see it. Only when none exists yet is one created, through the one
   * creation slot. Either way the Google mailbox is detached and a sync queued, so mail follows
   * the reloaded credential without a restart.
   */
  async reloadGoogle(): Promise<boolean> {
    const pair = resolveClientPair(GOOGLE_CLIENT_PAIR, this.googleClientSources());
    this._googleClientSource = pair?.source ?? null;
    // The credential that exists, or the one being created, takes the new configuration in place:
    // every holder of it — the tools, the mail context, a route mid-request — sees the change.
    const existing = this._googleAuth ?? (this._googleAuthCreating ? await this._googleAuthCreating : null);
    // A reload re-reads the vault: a credential the claim path asked for reads as absent again
    // until it holds something, as it did when the reload rebuilt it from the vault.
    this._googleAuthHeld = false;
    if (existing) {
      existing.reconfigure(this._googleAuthConfig(pair));
      this._mailFollowsGoogleReload();
      return existing.isAuthenticated();
    }
    // None yet. No pair is also the normal state of a brokered tenant, whose connection lives in
    // the vault — the same build the boot does, or a reload would not find that connection.
    const created = pair ? await this._googleAuthSlot(pair, 'any') : await this._brokeredGoogleAuthFromVault();
    if (created === null) return false;
    // A creation that another caller started may have been built under another configuration.
    created.reconfigure(this._googleAuthConfig(pair));
    this._mailFollowsGoogleReload();
    return created.isAuthenticated();
  }

  /** The configuration a Google credential is built and reconfigured with, from one place. */
  private _googleAuthConfig(
    pair: { clientId: string; clientSecret: string } | null,
  ): import('../integrations/google/google-auth.js').GoogleAuthConfig {
    return {
      ...(pair ? { clientId: pair.clientId, clientSecret: pair.clientSecret } : {}),
      serviceAccountKeyPath: process.env['GOOGLE_SERVICE_ACCOUNT_KEY'],
      scopes: this.userConfig.google_oauth_scopes,
    };
  }
  getTaskManager(): import('./task-manager.js').TaskManager | null { return this._taskManager; }
  getDataStore(): DataStore | null { return this._dataStore; }
  /** The bulk-run ledger — null unless `bulk_runs_enabled` and engine.db are both on. */
  getBulkLedger(): BulkLedger | null { return this._toolContext.bulkLedger; }
  /** The bulk ledger while bulk runs are OFF, and null while they are on or without engine.db.
   *  For the worker (`WorkerLoop`): among others, a bulk trigger that fires while they are off
   *  ends its run on it as the owner's stop would, instead of skipping and leaving the run
   *  unhalted. For the reads that stay while bulk runs are off: the trigger list's host and the
   *  access log's product names. */
  getBulkLedgerSwitchedOff(): BulkLedger | null {
    return this._toolContext.bulkLedger === null ? this._bulkLedgerIfOn : null;
  }
  /** Whether bulk runs are off because the lynox team turned them off (`bulkRunsOffByOperator`),
   *  not the owner. Only for the worker: a run it ends while they are off stores the team's reason. */
  bulkOffByOperator(): boolean {
    return bulkRunsOffByOperator(this.userConfig, readEnvAlias('LYNOX_BILLING_TIER'));
  }

  /**
   * Turn bulk runs on or off for this engine: the tool context's ledger, the two bulk tools in
   * the registry (so the model's tool list follows on the session's next turn, through the
   * registry's version), and on OFF every bulk task under way. Those are stopped through the
   * owner's stop (`WorkerLoop.stopBulkTasks`), so a run is never left half written: an atomic one
   * rolls back, any other halts where it stood and can be resumed once bulk runs are on again.
   * A no-op when nothing changes, and without engine.db, where bulk runs cannot be on.
   */
  private _applyBulkSwitch(on: boolean): void {
    const ledger = this._bulkLedgerIfOn;
    // Without engine.db (or before boot built the ledger) there is nothing to switch.
    if (ledger === null) return;
    const next = on;
    if (next === (this._toolContext.bulkLedger !== null)) return;
    if (next) {
      this._toolContext.bulkLedger = ledger;
      this.registry.register(bulkPlanTool).register(bulkStatusTool);
      // While off the sweep skipped the runs of ended mandates; end them now, not up to five
      // minutes after the tools are back.
      this._bulkSweep?.();
      return;
    }
    this._toolContext.bulkLedger = null;
    this.registry.unregister(bulkPlanTool.definition.name);
    this.registry.unregister(bulkStatusTool.definition.name);
    this._workerLoop?.stopBulkTasks();
  }
  getPluginManager(): PluginManager | null { return this.pluginManager; }
  getApiConfig(): { apiKey?: string | undefined; apiBaseURL?: string | undefined; provider?: import('../types/index.js').LLMProvider | undefined; gcpProjectId?: string | undefined; gcpRegion?: string | undefined; openaiModelId?: string | undefined } {
    return {
      apiKey: this.userConfig.api_key,
      apiBaseURL: this.userConfig.api_base_url,
      provider: this.userConfig.provider,
      gcpProjectId: this.userConfig.gcp_project_id,
      gcpRegion: this.userConfig.gcp_region,
      openaiModelId: this.userConfig.openai_model_id,
    };
  }
  getBatchIndex(): BatchIndex { return this.batchIndex; }
  getLastBatchParentId(): string | null { return this._lastBatchParentId; }
  getHooks(): LynoxHooks[] { return this._hooks; }
  getPipelinesEnabled(): boolean { return this._pipelinesEnabled; }
  getDataStoreEnabled(): boolean { return this._dataStoreEnabled; }
  /** Status of the registered web-search provider:
   *  - 'configured' — Brave Search API or SearXNG wired up, full quality.
   *  - 'fallback'   — embedded DuckDuckGo HTML-scrape (best-effort, no key).
   *  - 'none'       — `web_research` tool not registered; agent will be
   *                   told to refuse search and ask for SEARXNG_URL.
   *  Drives the honesty-fallback / fallback-quality prompt suffixes. */
  getWebSearchStatus(): 'configured' | 'fallback' | 'none' { return this._webSearchStatus; }
  /** Why the boot did not use the configured SearXNG URL (`_searxngBootRefusal`), or null. */
  getSearxngBootRefusal(): { readonly url: string; readonly code: string } | null { return this._searxngBootRefusal; }
  /** The web-search provider (Brave with its fallback, SearXNG or DDG fallback), or null if none landed.
   *  For direct non-agent search (onboarding domain derive). */
  getSearchProvider(): import('../integrations/search/index.js').SearchProvider | null { return this._searchProvider; }
  /** The health body's search word: the last probe verdict, `pending` before the first, `unconfigured` without a probe. */
  getSearchProbeState(): import('../contract/http.js').SearchProbeState { return this._searchProbe?.state() ?? 'unconfigured'; }
  getNotificationRouter(): NotificationRouter { return this._notificationRouter; }
  getWorkerLoop(): WorkerLoop | null { return this._workerLoop; }
  /**
   * Does the user want this backup uploaded to Drive, right now?
   *
   * CONSENT only. The tier condition is asked once, at the wiring in `init()` (above this method
   * in the file), because it is derived
   * from the environment and cannot change in a running process — and asking it here as well
   * produced a survivor: with the tier gate already refusing to attach an uploader on a
   * provisioned instance, dropping the tier term from this expression changed no test's outcome.
   * Two mechanisms for one condition are a compensating pair, and a redundancy no test can
   * distinguish makes the coverage look larger than it is. One condition, one place.
   *
   * Fails closed when the Drive module never loaded — no gate, no upload.
   *
   * ⚠ Do not "simplify" the `return false`: it is the fail-closed direction of a gate, and its
   * mutant is fail-open. `backup-drive-gate-unloaded.test.ts` covers it — in a file of its own,
   * because reaching this branch needs a module-level `vi.mock`.
   */
  private _driveUploadAllowed(): boolean {
    const gate = this._driveGate;
    if (!gate) return false;
    return gate.driveUploadOptedIn(this.userConfig);
  }

  getBackupManager(): import('./backup.js').BackupManager | null { return this._backupManager; }
  getApiStore(): import('./api-store.js').ApiStore | null { return this._apiStore; }
  getArtifactStore(): import('./artifact-store.js').ArtifactStore | null { return this._artifactStore; }
  getCRM(): import('./crm.js').CRM | null { return this._crm; }
  getPromptStore(): import('./prompt-store.js').PromptStore | null { return this._promptStore; }
  getRunRegistry(): import('./run-registry.js').RunRegistry | null { return this._runRegistry; }
  getRunBufferManager(): import('./run-buffer.js').RunBufferManager | null { return this._runBufferManager; }
  getRunExecutor(): import('./run-executor.js').RunExecutor | null { return this._runExecutor; }
  getSecurityAudit(): import('./security-audit.js').SecurityAudit | null { return this.securityAudit; }

  /** Returns true if CRM tables (contacts/deals) contain actual records. */
  hasCrmData(): boolean {
    if (!this._dataStore) return false;
    try {
      const contacts = this._dataStore.getCollectionInfo('contacts', { kind: 'headless' });
      const deals = this._dataStore.getCollectionInfo('deals', { kind: 'headless' });
      return (contacts?.recordCount ?? 0) > 0 || (deals?.recordCount ?? 0) > 0;
    } catch {
      return false;
    }
  }

  /**
   * Before API connection `connectionId` is removed or its erasure begins, once every step that
   * can still refuse it has passed: its webhook triggers' subscriptions are deleted at the store
   * while its token is there. Never throws; a delete that fails leaves the trigger to the
   * removal's state, which the receiver refuses. `kept` tells the triggers whose subscription went
   * that the connection stayed after all.
   */
  async beforeConnectionRemoved(connectionId: string): Promise<import('./tool-context.js').ConnectionRemoval> {
    let subs: import('./webhook-subscriptions.js').WebhookSubscriptions | null = null;
    let deleted: readonly import('./webhook-subscriptions.js').DeletedSubscription[] = [];
    try {
      subs = await this.getWebhookSubscriptions();
      deleted = (await subs?.beforeConnectionRemoved(connectionId)) ?? [];
    } catch {
      process.stderr.write('[lynox:webhooks] removing the webhook subscriptions of a connection failed; its triggers refuse their deliveries\n');
    }
    return {
      kept: () => {
        const told = deleted;
        // Once: a second call has nothing left to tell.
        deleted = [];
        if (subs === null || told.length === 0) return;
        try { subs.connectionKept(told); } catch { process.stderr.write('[lynox:webhooks] the triggers of a kept connection could not be marked\n'); }
      },
    };
  }

  /**
   * Replace the store side of the webhook subscriptions with a stand-in (tests: a local stub, no
   * network). Before the first use only: a built lifecycle keeps the store it was built with.
   */
  setWebhookSubscriptionApi(api: import('./webhook-subscriptions.js').WebhookSubscriptionApi): void {
    this._webhookSubscriptionApi = api;
    this._webhookSubscriptions = null;
  }

  /**
   * The lifecycle of the webhook triggers' subscriptions, or null without engine.db or a task
   * manager. Its store calls go through the client every bulk request is sent with, as the owner,
   * with the connection's own stored credential and nothing else.
   */
  async getWebhookSubscriptions(): Promise<import('./webhook-subscriptions.js').WebhookSubscriptions | null> {
    if (this._webhookSubscriptions !== null) return this._webhookSubscriptions;
    const db = this.engineDb;
    const taskManager = this._taskManager;
    if (!db || !taskManager) return null;
    const { WebhookSubscriptions, shopifyWebhookSubscriptionApi } = await import('./webhook-subscriptions.js');
    const { ConnectionStore } = await import('./connection-store.js');
    const { connectionShopHost } = await import('./webhook-verifiers.js');
    const { isMandateAuthored, isMandateConnection } = await import('./api-store.js');
    const connections = new ConnectionStore(db);
    const api = this._webhookSubscriptionApi ?? shopifyWebhookSubscriptionApi({
      host: (id) => connectionShopHost(connections.get(id)),
      clientFor: (contract, connectionId) => this.#webhookClientFor(contract, connectionId),
    });
    this._webhookSubscriptions = new WebhookSubscriptions({
      engineDb: db,
      taskManager,
      api,
      connection: (id) => {
        const row = connections.get(id);
        const profile = this._apiStore?.storedProfile(id);
        // A connection whose profile cannot be read is not one the owner's request can bind.
        if (row === undefined || profile === undefined) return undefined;
        return { shopHost: connectionShopHost(row), mandateMade: isMandateAuthored(profile) || isMandateConnection(profile) };
      },
      log: (line) => { process.stderr.write(`[lynox:webhooks] ${line}\n`); },
    });
    return this._webhookSubscriptions;
  }

  /**
   * The client one subscription call is sent with: the contract the guard minted for it, the
   * instance's network policy, and the stored credential of `connectionId` alone, attached as the
   * owner's. The store request is contained under a container of its own per connection, as a
   * bulk run's is under its run.
   */
  async #webhookClientFor(contract: import('../types/capability-contract.js').CapabilityContract, connectionId: string): Promise<import('./bulk-external.js').ExternalClient | null> {
    const apiStore = this._apiStore;
    const secretStore = this.secretStore;
    if (!apiStore || !secretStore) return null;
    const { externalClient } = await import('./bulk-external.js');
    const { attachStoredCredential, connectedAccountProfiles, detectSecretInContent, isWriteMethod } = await import('../tools/builtin/http.js');
    const { resolveGuardedAckHosts } = await import('./tool-context.js');
    const toolContext = this._toolContext;
    return externalClient({
      contract,
      hostPolicy: toolContext,
      ackHosts: resolveGuardedAckHosts(toolContext),
      attach: async (url, headers, method, out) => {
        const profile = await attachStoredCredential(url, headers, isWriteMethod(method), { apiStore, secretStore, principal: OWNER_PRINCIPAL, mandateEnds: toolContext.mandateEnds, secretReleases: toolContext.secretReleases, exactClearance: toolContext.exactClearance, storeBindingDigest: toolContext.storeBindingDigest, containment: toolContext.containment, vaultNameBindings: toolContext.vaultNameBindings, hostPolicy: toolContext }, { bulkRunId: `webhook-subscription:${connectionId}` }, out);
        // The credential of another profile on the host is not this connection's.
        if (profile === null || profile.id !== connectionId) return null;
        const grantId: unknown = profile.oauth_grant?.grant_id;
        return { id: profile.id, grantId: typeof grantId === 'string' && grantId !== '' ? grantId : null };
      },
      rateLimit: (hostname) => apiStore.checkRateLimit(hostname),
      rateLimitFreesInMs: (hostname) => apiStore.rateLimitFreesInMs(hostname),
      scan: detectSecretInContent,
      connectedAccount: (url) => connectedAccountProfiles(url, apiStore).length > 0,
      // The owner's own request: no actor-trail row, as for the owner's bulk run.
      recordRead: null,
    });
  }

  /** Start the background worker loop. Call from long-lived server modes (HTTP API). */
  startWorkerLoop(intervalMs?: number | undefined): void {
    if (this._workerLoop) return; // already started
    // Held quiet after a restore: no trigger fires and no task runs until the control
    // plane clears it and the engine starts again.
    if (restoreQuiet()) return;
    // At most one backup plan before the loop reads due triggers (`backup-schedule.ts`). A failure
    // here does not keep the loop from starting: what it leaves is a second stamped plan at most,
    // and the next start tries again.
    try {
      this._taskManager?.reconcileBackupPlan();
    } catch {
      // nothing to undo: reconcile only deletes rows
    }
    this._workerLoop = new WorkerLoop(this, this._notificationRouter, intervalMs);
    this._workerLoop.start();
    // Once per start, not awaited, and off with the receiver: a store that does not answer holds
    // up nothing, and a check that fails changes nothing (`WebhookSubscriptions.startCheck`).
    if (isFeatureEnabled('inbound-webhooks')) {
      void this.getWebhookSubscriptions()
        .then((subs) => subs?.startCheck())
        .catch(() => { process.stderr.write('[lynox:webhooks] the webhook subscription check failed; nothing was changed\n'); });
    }
  }

  // ── Batch ──

  async batch(reqs: BatchRequest[], sessionConfig?: { systemPromptSuffix?: string | undefined }): Promise<string> {
    const modelTier = this.config.model ?? 'deep';
    // A batch is a paid model call outside `Session.run()`: the same admission as
    // every other one — the daily and monthly spending caps, then the hooks.
    // Its spend is not bounded while it runs, so a hook that admits only within the balance
    // refuses it: no amount of free balance is known to cover it.
    const gate = await fireBeforeRunGate(this, modelTier, { maxCostCents: Number.POSITIVE_INFINITY });
    if (gate.blockedReason !== null) throw new Error(gate.blockedReason);
    const result = await submitBatch(
      this.client, reqs,
      {
        modelTier,
        maxTokens: this.config.maxTokens ?? 8192,
        systemPrompt: this.config.systemPrompt,
        systemPromptSuffix: sessionConfig?.systemPromptSuffix,
      },
      this.runHistory, this.batchIndex, this.context?.id ?? '',
    );
    if (result.parentRunId) {
      this._lastBatchParentId = result.parentRunId;
    }
    return result.batchId;
  }

  async awaitBatch(batchId: string): Promise<BatchResult[]> {
    return pollBatch(this.client, batchId);
  }

  async batchAndAwait(reqs: BatchRequest[], sessionConfig?: { systemPromptSuffix?: string | undefined }): Promise<BatchResult[]> {
    const id = await this.batch(reqs, sessionConfig);
    return this.awaitBatch(id);
  }

  // ── Hooks ──

  registerHooks(hooks: LynoxHooks): void {
    this._hooks.push(hooks);
  }

  // ── GC ──

  /** Called by Session after each run. Triggers auto-GC and intelligence when thresholds reached. */
  incrementRunCount(): void {
    this.runCount++;

    // Pattern detection + KPI computation (every 10 runs)
    if (this.runCount % INTELLIGENCE_INTERVAL === 0 && this.knowledgeLayer) {
      try { this.knowledgeLayer.runIntelligence(); } catch { /* non-critical */ }
    }

    // GC (every 50 runs)
    if (this.runCount % AUTO_GC_INTERVAL === 0) {
      if (this.knowledgeLayer) {
        void runGraphGc(this.knowledgeLayer).catch(() => {});
      }
      if (this.memory && this.embeddingProvider && this.runHistory) {
        void runMemoryGc(this.memory, this.activeScopes, this.embeddingProvider, this.runHistory).catch(() => {});
      }
    }
  }

  // ── Shutdown ──

  /**
   * Remove debug captures older than `WIRE_CAPTURE_RETENTION_MS` from `wire_snapshots` and from
   * both file sinks. Best-effort: a cleanup must not stop the engine from starting, and a failed
   * DB prune is reported rather than swallowed (the sink half reports its own).
   */
  private _pruneWireCaptures(): void {
    try {
      this.runHistory?.pruneExpiredWireSnapshots();
    } catch (err) {
      process.stderr.write(`[lynox] wire snapshot prune failed (${err instanceof Error ? err.message : String(err)}) — old captures are NOT being removed\n`);
    }
    pruneWireSinks();
  }

  /**
   * Delete what is past its time and fold the trail's old polls (`sweepAuditLog`). Best-effort: a
   * failed step must not stop the engine, and it is reported rather than swallowed. A refused delete
   * applies nothing; a refused day is left as it was while the other days fold. The next hour tries
   * again.
   */
  private _sweepAuditLog(): void {
    const db = this.engineDb?.getDb();
    if (db === undefined) return;
    // Monotonic, for the health word's "when did it last run": a host that slept or a wall clock that
    // jumped must not make the last sweep look stale. The sweep itself works on wall time.
    const at = performance.now();
    let refused = false;
    try {
      const r = sweepAuditLog(db, Date.now(), (day, err) => {
        refused = true;
        // A fixed tag an operator can grep for: while a day stays unfolded, its polls are kept
        // single past the 30-day fold (audit-retention.ts). The SQLite code keeps the cause
        // where the error text is reduced.
        process.stderr.write(`[lynox] AUDIT_FOLD_REFUSED day=${day} (${processErrorText(err)}${sqliteErrorCode(err)}) — that day's polls stay single rows\n`);
      });
      this._auditSweep = { at, refused, dayRows: r.dayRows };
    } catch (err) {
      this._auditSweep = { at, refused: true, dayRows: 0 };
      process.stderr.write(`[lynox] audit log retention sweep failed (${processErrorText(err)}${sqliteErrorCode(err)}) — old trail rows are NOT being removed\n`);
    }
  }

  /**
   * The health body's `engine.audit_retention` word (audit-retention.ts, `auditRetentionState`);
   * undefined without engine.db, where there is no trail to keep.
   */
  getAuditRetentionState(): AuditRetentionState | undefined {
    const db = this.engineDb?.getDb();
    // Closed at shutdown: no trail to keep any more, and not a stall.
    if (db === undefined || !db.open) return undefined;
    return auditRetentionState(db, Date.now(), this._auditSweep, performance.now());
  }

  private async _sweepBackupAge(): Promise<void> {
    if (this._backupManager === null || this._backupAge === null) return;
    const outcome = await sweepBackupAge(this._backupManager, getLynoxDir(), (line) => process.stderr.write(line), (goesAt) => this._erasureNotifier().lastBackupGoes(goesAt));
    this._backupAge = afterBackupAgeSweep(this._backupAge, outcome, performance.now());
  }

  private _erasureNotifier(): ErasureNotifier {
    this._erasureNotifierOnce ??= createErasureNotifier({
      router: this._notificationRouter,
      language: () => this.config.language,
      provisioned: () => isProvisionedInstance(),
      failedOpen: () => this._toolContext.containmentErasure?.failedOpen() ?? false,
      lastGoesAt: () => { try { return this._backupManager?.lastGoesAt() ?? null; } catch { return null; } },
      stillFailed: (id) => this._toolContext.containmentErasure?.failedStill(id) ?? false,
    });
    return this._erasureNotifierOnce;
  }

  /** The health body's `engine.backup_retention` word; undefined where the hosting sets no age limit. */
  getBackupRetentionState(): BackupRetentionState | undefined {
    return this._backupAge === null ? undefined : backupRetentionState(this._backupAge, performance.now());
  }

  /** Fire orchestrator shutdown hooks (for Pro extensions — includes worker pool shutdown). */
  private async _runShutdownHooks(): Promise<void> {
    for (const hook of this._hooks) {
      if (!hook.onShutdown) continue;
      // Inside the try, a hook that throws before it returns a promise is caught as well, and the
      // hooks after it still run.
      try { await hook.onShutdown(); } catch { /* best-effort */ }
    }
  }

  /**
   * The inbox part of a migration restore's shutdown: the runtime a rebootstrap is retiring and
   * the live one are drained the short way, so only the jobs already running are awaited.
   */
  private async _drainInboxForRestore(): Promise<void> {
    if (this._inboxRebootstrapInflight) {
      try { await this._inboxRetiringRuntime?.shutdown({ deadLetterBacklog: true }); } catch { /* best-effort */ }
      try { await this._inboxRebootstrapInflight; } catch { /* best-effort */ }
    }
    if (this._inboxRuntime) {
      try { await this._inboxRuntime.shutdown({ deadLetterBacklog: true }); } catch { /* best-effort */ }
      this._inboxRuntime = null;
    }
  }

  /**
   * @param options.inboxBacklog `'dead-letter'` is for the migration restore only: mails still
   *   waiting for the inbox classifier are surfaced unclassified instead of classified one by
   *   one, and an inbox shutdown that does not settle within `RESTORE_INBOX_BOUND_MS` makes this
   *   throw. `'bounded'` is for a process about to be killed: the backlog is classified for
   *   `SHUTDOWN_INBOX_CLASSIFY_MS` and the rest surfaced unclassified, and no inbox job outlasts
   *   `SHUTDOWN_INBOX_CUTOFF_MS`. Every other shutdown classifies the backlog, as before.
   * @param options.deadlineFrom when the process's shutdown began, if it began before this call:
   *   the `'bounded'` limits count from there, so what ran before (the chat runs ended first)
   *   comes out of the same budget. A limit already past makes the inbox stop at once.
   */
  async shutdown(options: { inboxBacklog?: 'classify' | 'dead-letter' | 'bounded' | undefined; deadlineFrom?: number | undefined } = {}): Promise<void> {
    const forRestore = options.inboxBacklog === 'dead-letter';
    this._inboxShutdownBegun = true;
    const startedAt = options.deadlineFrom ?? Date.now();
    const within = options.inboxBacklog === 'bounded'
      ? { classifyUntil: startedAt + SHUTDOWN_INBOX_CLASSIFY_MS, cutOffAt: startedAt + SHUTDOWN_INBOX_CUTOFF_MS }
      : undefined;
    // Stop worker loop first — prevents new task executions during shutdown
    if (this._workerLoop) {
      this._workerLoop.stop();
      this._workerLoop = null;
    }

    // Drain in-flight inbox classifier jobs so a late shutdown does not
    // leave half-processed mails. drain() waits for every waiting and running
    // job, each bounded by the per-job timeout (30s), two at a time; with
    // `within`, only until the shutdown's deadlines (`drainWithin`).
    // First await any in-flight rebootstrap (e.g. shutdown racing a
    // provider-switch) so we don't dispose a runtime that is about to be
    // replaced and then forgotten.
    if (forRestore) {
      // A mail arriving from here on is not handed to a runtime the exit then kills. It stays
      // unseen, but only IMAP lists it again after the restart; Gmail and Graph do not.
      this._inboxIntakeClosed = true;
      try {
        await settleWithin(this._drainInboxForRestore(), RESTORE_INBOX_BOUND_MS, 'inbox shutdown');
      } catch (err: unknown) {
        // The restore ends the process next, so this is the hooks' last chance to finish their
        // shutdown. They get `RESTORE_HOOKS_BOUND_MS`; a hook still running then is left behind,
        // and the inbox error goes on either way.
        await settleWithin(this._runShutdownHooks(), RESTORE_HOOKS_BOUND_MS, 'shutdown hooks')
          .catch(() => { /* the inbox error is the one to report */ });
        throw err;
      }
    } else {
      if (this._inboxRebootstrapInflight) {
        if (within) {
          try { await this._inboxRetiringRuntime?.shutdown({ within }); } catch { /* best-effort */ }
        }
        try { await this._inboxRebootstrapInflight; } catch { /* best-effort */ }
      }
      if (this._inboxRuntime) {
        try { await this._inboxRuntime.shutdown(within ? { within } : undefined); } catch { /* best-effort */ }
        this._inboxRuntime = null;
      }
    }
    this._mailStateDb = null;
    this._inboxLlmRegion = null;

    // Stop the scheduled-send poller — bounded interval, no in-flight
    // work to drain (sendMail awaits per-row inside the tick).
    if (this._scheduledSendPoller) {
      this._scheduledSendPoller.stop();
      this._scheduledSendPoller = null;
    }

    // Stop prompt cleanup timer
    if (this._bulkSweepTimer) {
      clearInterval(this._bulkSweepTimer);
      this._bulkSweepTimer = null;
    }
    this._searchProbe?.stop();
    this._searchProbe = null;
    if (this._erasureSweepTimer) {
      clearInterval(this._erasureSweepTimer);
      this._erasureSweepTimer = null;
    }
    if (this._runSweepTimer) {
      clearInterval(this._runSweepTimer);
      this._runSweepTimer = null;
    }
    if (this._approvalSweepTimer) {
      clearInterval(this._approvalSweepTimer);
      this._approvalSweepTimer = null;
    }
    if (this._approvalExecutorTimer) {
      clearInterval(this._approvalExecutorTimer);
      this._approvalExecutorTimer = null;
    }
    if (this._promptCleanupTimer) {
      clearInterval(this._promptCleanupTimer);
      this._promptCleanupTimer = null;
    }
    if (this._wireRetentionTimer) {
      clearInterval(this._wireRetentionTimer);
      this._wireRetentionTimer = null;
    }
    if (this._auditRetentionTimer) {
      clearInterval(this._auditRetentionTimer);
      this._auditRetentionTimer = null;
    }
    if (this._backupAgeFirst) {
      clearTimeout(this._backupAgeFirst);
      this._backupAgeFirst = null;
    }
    if (this._backupAgeTimer) {
      clearInterval(this._backupAgeTimer);
      this._backupAgeTimer = null;
    }

    // Save file manifest for next session's diff
    if (this.context && this.currentManifest) {
      try {
        saveManifest(getLynoxDir(), this.context.id, this.currentManifest);
      } catch {
        // Best-effort — never fail shutdown
      }
    }

    await this._runShutdownHooks();
    if (this.runHistory) {
      try { this.runHistory.close(); } catch { /* ignore */ }
    }
    if (this._pluginDoorAllowSource !== null) releasePluginDoorAllowSource(this._pluginDoorAllowSource);
    if (this.engineDb) {
      try { this.engineDb.close(); } catch { /* ignore */ }
    }
    if (this.securityAudit) {
      try { this.securityAudit.close(); } catch { /* ignore */ }
      this.securityAudit = null;
    }
    if (this.secretVault) {
      try { this.secretVault.close(); } catch { /* ignore */ }
    }
    if (this._dataStore) {
      try { this._dataStore.close(); } catch { /* ignore */ }
    }
    if (this.knowledgeLayer) {
      try { await this.knowledgeLayer.close(); } catch { /* ignore */ }
      this.knowledgeLayer = null;
    }
    // The context workspace's open directory, held by the file tools.
    closeWorkspaceBase();
    // Flush Bugsink events before shutdown
    try {
      const { shutdownErrorReporting } = await import('./error-reporting.js');
      await shutdownErrorReporting();
    } catch {
      // best-effort
    }
    await shutdownDebugSubscriber();
  }
}
