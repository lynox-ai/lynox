import { randomUUID } from 'node:crypto';
import { restoreQuiet, RestoreQuietError } from './restore-quiet.js';
import { assertNoLockedSlot } from './config.js';
import { consentMeta, consentOptions, decideConsent } from './consent-ask.js';
import { runTaskTitle, runTaskWords } from './run-task-turn.js';
import { CONTENT_FLAG_DIALOG, contentBlockRefusal, contentFlagFound, contentFlagRefusal } from '../tools/dialog-text.js';
import type { BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages.js';
import { getErrorMessage } from './utils.js';
import { extractErrorDetail } from './error-detail.js';
import { LynoxError } from './errors.js';
import type {
  FollowUpSuggestion,
  LynoxUserConfig,
  ToolEntry,
  BatchRequest,
  BatchResult,
  EmittingStreamHandler,
  EmittedStreamEvent,
  ModelTier,
  ThreadModelSource,
  LLMProvider,
  EffortLevel,
  ThinkingMode,
  TabQuestion,
  PromptUserFn,
  PromptTabsFn,
  PromptSecretFn,
  PromptMailConnectFn,
  MailConnectPromptData,
  PromptMeta,
  PromptText,
  ToolCallRecorder,
} from '../types/index.js';
import { effectiveContextWindow, profileNamed } from '../types/index.js';
import { resolveRunModel, resolveTierModel, resolveAgentModel, hybridSlotClientConfig, effectiveProviderForRun, type TierProviderSnapshot } from './tier-resolver.js';
import { CONTAINED_TIER_FLOOR_NOTE, instanceContainedFloor, threadHasNote, type ContainedFloor } from './contained-tier-floor.js';
import { getActiveProvider, clientForTierSnapshot } from './llm-client.js';
import { resolveProviderApiKey } from './llm/provider-keys.js';
import { Agent, RunAbortedError, ToolLoopBreakError, ContinuationLoopError, ThinkingOnlyLoopError, ToolCallImitationError, raceRunAbort } from './agent.js';
import { currentCallSignal } from './call-connection.js';
import { isInputRequired } from './input-required.js';
import { loopGuardStopReason } from './loop-guard-stop.js';
import type { SendStop } from './agent.js';
import { hashPrompt } from './prompt-hash.js';
import { calculateCost } from './pricing.js';
import { fireBeforeRunGate, reportMeteredCost } from './metered-request.js';
import { fireAdmissionHooks, RunAdmissionRefusedError, type CombinedAdmission } from './run-admission.js';
import { currentRunScopeHandle, openPendingRunGroup, openRunGroup, RUN_GROUP_ID_FORMAT, settleRunGroup, type RunScopeHandle } from './run-group.js';
import { channels } from './observability.js';
import { containsUntrustedMarker, detectInjectionAttempt, shownProvenanceKind } from './data-boundary.js';
import { ToolCallTracker } from './output-guard.js';
import { workspaceChangeset, type ChangesetManager } from './changeset.js';
import {
  ToolResultBlobStore,
  DEFAULT_TOOL_RESULT_BLOB_THRESHOLD_CHARS,
  evictImagesFrom,
} from './tool-result-blob-store.js';
import { isWorkspaceActive } from './workspace.js';
import { budgetNoteRef, budgetRefusal, checkPersistentBudget } from './session-budget.js';
import {
  SYSTEM_PROMPT,
  GOOGLE_PROMPT_SUFFIX,
  shopifyPresetSuffix,
  bulkRunsPromptSuffix,
  PIPELINE_PROMPT_SUFFIX,
  DATASTORE_PROMPT_SUFFIX,
  CRM_PROMPT_SUFFIX,
  DEVELOPER_PROMPT_SUFFIX,
  DURABLE_MEMORY_PROMPT_SUFFIX,
  currentDateContext,
  modelIdentityContext,
  proactiveDeepGuidance,
  providerFamilyLabel,
  withCurrentTimePrefix, languageOverrideSuffix, configuredLanguageName, lockedTurnPrompt } from './prompts.js';
import type { TierModelInfo } from './prompts.js';
import { isFeatureEnabled } from './features.js';
import { opensLoadedApprovalDraft, stripLoadedContext } from './chat-context.js';
import { chatIsContained } from './containment.js';
import { approvalChatTitle } from './approval-chat-title.js';
import { messageLanguage, messageReading, type MessageLanguage } from './message-language.js';
import { noticeLanguage, RUN_BLOCKED_PREFIX, type NoticeLanguage } from './notice-language.js';
import type { Engine, RunContext, AccumulatedUsage, LynoxHooks } from './engine.js';
import { capSecretsListing, setupHistorySubscriptions } from './engine-init.js';
import { ReadOutsideUnrecordedError, allowedTargetsKey } from './thread-store.js';
import { appendDelta, persistAgentMessages, persistFailedTurnDisplay, persistCompactionMarker, persistRefusedTurn, capStopNote, CONTENT_REFUSED_NOTE, type EngineNoticeCode } from './eager-persist.js';
import { buildDisplayNoteContent, type BudgetNoteRef } from './render-projection.js';
import { buildPostCompactionMessages } from './compaction-messages.js';
import { buildCompactionSummaryPrompt } from './compaction-prompt.js';
import type { ToolContext } from './tool-context.js';
import type { Memory } from './memory.js';
import type { ToolRegistry } from '../tools/registry.js';
import { shopifyExchangeSwitchOn } from '../tools/builtin/http.js';
import type { RunHistory } from './run-history.js';
import type { LynoxContext, MemoryScopeRef, TriggerRecord } from '../types/index.js';
import type { SecretStore } from './secret-store.js';
import { maskEngineEnvSecrets } from './secret-store.js';
import type { EmbeddingProvider } from './embedding.js';
import type { KnowledgeLayer } from './knowledge-layer.js';
import type { DataStore } from './data-store.js';
import type { BatchIndex } from './batch-index.js';
import type { PluginManager } from './plugins.js';
import { MANDATE_TAG_PREFIX, OWNER_PRINCIPAL, ownedBy, principalTag, runAuthorTag } from './request-principal.js';
import { OwnerKnownTargets } from './owner-known-targets.js';
import { ConversationLatch } from './conversation-latch.js';
import type { RequestPrincipal } from './request-principal.js';
import { planReaderChats } from './plan-chat-words.js';
import { noteRunReadChats, type WordsRead } from './plan-run-context.js';
import { turnIsLocked } from './mandate-tool-lock.js';
import { ConversationGrants, UNKNOWN_GRANT } from './conversation-grants.js';
import { SearchResultAddresses } from './search-result-addresses.js';
import { CreatedDocuments, threadReadFilesRecord } from './created-documents.js';
import { ReadHostYes } from './read-host-yes.js';
import { ConnectionHostYes } from './connection-host-yes.js';
import { AllowedTargets, conversationTargetSink } from './allowed-targets.js';
import { wrapHandler } from '../tools/wrap-handler.js';
import { FixedTextError, errorText, errorTextReduced } from './error-egress.js';
import { webSearchPromptSuffixFor } from './web-search-prompt.js';
import { isProvisionedInstance } from './wire-capture.js';
import { bulkPlanLocked as bulkPlanLockedFor } from './bulk-plan-model-lock.js';

/** Context-usage % at which auto-compaction fires as a LAST-RESORT safety net.
 *  The primary path is user-triggered "prepare & compact" from COMPACT_PREPARE_PERCENT
 *  up (the UI surfaces a compact button + a one-time agent offer); auto only catches
 *  a runaway that would otherwise hard-truncate. Raised from 75% — compacting eagerly
 *  threw away ~50k of usable window on a 200k model and forced a lossy summary mid-task. */
const AUTO_COMPACT_PERCENT = 90;
/** Context-usage % at which the UI surfaces a calm "prepare & compact" offer
 *  (banner button + a one-time `compaction_offer` stream event). Below this, no
 *  compaction signal at all. */
const COMPACT_PREPARE_PERCENT = 80;

/** L1 cost-aware compaction (PRD engine-context-cost). The compaction trigger is
 *  gated on `% of the context window` — on a large (e.g. 1M) native window that
 *  is ~800K, so a thread carries 300–500K of cache-read-billed context before any
 *  trim. Ground-truth (our own production instance + a staging heavy-thread walk): on heavy
 *  threads the cache-read floor is the dominant *scaling* cost and the carried
 *  history (tool outputs) dominates it — so we ALSO gate compaction on an
 *  ABSOLUTE carried-token budget, independent of window size. This is the OFFER
 *  (PREPARE) point; auto-compaction fires at `budget × AUTO/PREPARE`. Bounds the
 *  cache-read floor on the threads that actually cost money (medium threads sit
 *  far below it, so they are untouched). CP-tunable via `compaction_token_budget`. */
const DEFAULT_COMPACTION_TOKEN_BUDGET = 150_000;

/** Slice A (issue #72, compaction cost): the compaction SUMMARIZER runs on this
 *  tier by default — independent of the live session's own (often pricier)
 *  tier — cutting the summary call's cost roughly 4x. CP-tunable via
 *  `compaction_model`; provider-agnostic (resolved through `resolveTierModel`,
 *  never a hard-coded model id). */
/**
 * What a compaction did, in tokens.
 *
 * `occupancyBefore`/`occupancyAfter` are present only on success, and they are
 * the SAME measurements the ledger row records — taken once and reported twice,
 * so the run history and the UI cannot disagree about what happened. They exist
 * because the honest thing to show a user about a compaction is its RESULT; a
 * progress percentage would have to be invented, since the compaction is a
 * single blocking summarizer call with no intermediate state to report.
 */
export interface CompactionResult {
  success: boolean;
  summary: string;
  occupancyBefore?: number;
  occupancyAfter?: number;
}

const DEFAULT_COMPACTION_MODEL: ModelTier = 'fast';

/** A run refused because the bound an admission hook set leaves nothing to spend. */
const RUN_CEILING_NOTHING_FREE = 'Nothing is left of the AI budget for this run right now. If another task is running, you can continue once it has finished; otherwise buy a credit pack or wait for your next billing period.';
/** The `reason` a `run_blocked` warning carries when the run was refused within the balance. */
export const RUN_BLOCKED_HOLD_EXHAUSTED = 'hold_exhausted';
/** A run refused because its spending bound cannot be enforced: the agent has no cost guard. */
const RUN_CEILING_WITHOUT_GUARD: Readonly<Record<NoticeLanguage, string>> = {
  en: 'This run has a spending limit, but lynox cannot enforce it here, so it did not start. This comes from how this instance is set up.',
  de: 'Für diesen Lauf ist eine Ausgabengrenze gesetzt, aber lynox kann sie hier nicht durchsetzen. Darum ist er nicht gestartet. Das liegt an der Einrichtung dieser Instanz.',
};

/** Thrown by `run()` when an `internal: true` run (only compaction, today) is
 *  stopped by a pre-run GUARD (persistent budget, a tenant/budget `onBeforeRun`
 *  hook, or content policy) rather than genuinely executing. For a user run
 *  those guards RETURN a human-readable block string as the result; for an
 *  internal run that string is indistinguishable from a real answer, so
 *  `compact()` would inject "Budget exceeded." as the AUTHORITATIVE summary and
 *  wipe the thread (data corruption). Throwing lets `compact()` tell a block
 *  apart from a real summary and keep the history intact. */
/**
 * How a failed run is shown and whether it is reported. Pure, so the decision is asserted
 * directly rather than through a run.
 *
 * A question with no way to reach a person (`input-required.ts`) is an intended end, not a
 * defect: its own note, which names the question, and no error report — which would file
 * every distinct question as its own exception. An abort and the two loop guards keep the
 * calm notes they had; everything else is a provider error.
 */
export function classifyRunFailure(err: unknown): { noteCode: string; report: boolean } {
  if (isInputRequired(err)) return { noteCode: 'input_required', report: false };
  if (err instanceof ThinkingOnlyLoopError) return { noteCode: 'thinking_loop', report: true };
  if (err instanceof ContinuationLoopError) return { noteCode: 'continuation_loop', report: true };
  if (err instanceof ToolLoopBreakError) return { noteCode: 'tool_loop_break', report: true };
  if (err instanceof ToolCallImitationError) return { noteCode: 'tool_call_imitation', report: true };
  if (err instanceof RunAbortedError) return { noteCode: 'run_interrupted', report: true };
  return { noteCode: 'provider_error', report: true };
}

/** The fixed text of {@link ForeignThreadRunRefusedError}. */
export const FOREIGN_THREAD_RUN_REFUSAL = 'This run did not start: someone other than the owner can only run in a conversation of their own, and this one is not theirs or could not be checked.';

/**
 * Thrown by `run()`, before anything is appended, when the run's principal is not the owner and
 * the conversation it would write into is not theirs: another's row, no row at all, or no thread
 * store to ask. The routes and the worker refuse such a run before it gets here; this is the
 * second layer, so that a path which one day does not turns into a refusal instead of a write.
 */
export class ForeignThreadRunRefusedError extends FixedTextError {
  constructor() {
    // Fixed text, so a contained conversation's notice still says why and not only the class.
    super(FOREIGN_THREAD_RUN_REFUSAL, FOREIGN_THREAD_RUN_REFUSAL);
    this.name = 'ForeignThreadRunRefusedError';
  }
}

export class InternalRunBlockedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'InternalRunBlockedError';
  }
}

/**
 * A turn sent with the chat client's key whose run could not be recorded. The record is what a
 * repeat of the message is recognised by, so the turn does not run without it: a repeat would
 * otherwise run and be paid a second time. The message stays in the thread for a resend.
 */
export class RunUnrecordedError extends Error {
  constructor(cause: unknown) {
    super('This message could not be recorded, so it was not run. Send it again in a moment.', { cause });
    this.name = 'RunUnrecordedError';
  }
}

/** Per-run overrides — applied via agent setters, never mutate session state. */
export interface RunOptions {
  effort?: EffortLevel | undefined;
  thinking?: ThinkingMode | undefined;
  /** Suppress ALL tools for this run — used by compaction so the summarization
   *  turn returns the summary as TEXT instead of wandering off to a tool. */
  noTools?: boolean | undefined;
  /** Internal/system run (e.g. compaction summary) — NOT a user-initiated turn.
   *  Skips the synchronous user-message persist so an internal prompt never
   *  lands in the visible thread as a user row. */
  internal?: boolean | undefined;
  /** Resolve this run's model from the given tier instead of the session's
   *  configured tier (e.g. the compaction summarizer running on `compaction_model`
   *  / `fast`). Scoped to this ONE run — see `run()` for the swap-and-restore
   *  seam; the live session's tier is unchanged once the run returns. */
  modelTier?: ModelTier | undefined;
  /** Fired right after each eager-persist checkpoint. The HTTP layer uses it to
   *  stamp the run buffer's current seq as `last_persisted_seq` in the run
   *  registry, so a reconnecting client can replay-then-tail from exactly the
   *  durable boundary (Tier-2 resumable re-attach, no double-render). */
  onPersistCheckpoint?: (() => void) | undefined;
  /** What fired this run: the WorkerLoop passes the trigger source
   *  (`cron`/`watch`/`webhook`/`inbox_event`/`manual`) so a scheduled
   *  automation turn is distinguishable from a user chat turn (which leaves
   *  this undefined → `runs.trigger_origin` NULL). A SEPARATE dimension from
   *  `run_type`. Never gates money. It does decide one thing: a run the budget or a run hook
   *  blocks is kept in the thread (message + note) only without it — a scheduled task or a watch
   *  at the cap would otherwise add both on every tick. */
  triggerOrigin?: string | undefined;
  /** The trigger this run is a run of, for the author its typed turn is recorded with
   *  (`runAuthorTag`): a trigger's turn is never recorded as the owner's. */
  triggerId?: string | undefined;
  /** The words the person typed in this turn, apart from anything the route put around them in
   *  the same message (a loaded mail or run as context, an uploaded file). Recorded with the
   *  turn (`ThreadStore.ownerTypedTexts`); only these words of an owner's turn ever make a send
   *  target count as one the owner named. Absent: the turn has no typed words anyone relies on. */
  typedText?: string | undefined;
  /** The instruction of the trigger whose run this is, when it counts as the owner's words
   *  (`ownerInstructionCounts`): its targets are owner-known for this run only. */
  ownerInstruction?: string | undefined;
  /** Where a target this run sends to comes from when the owner did not name it (a trigger's,
   *  a workflow's run). Absent: from a helper's thread, or the agent's taint. */
  sendOrigin?: import('./origin-notices.js').SendOrigin | undefined;
  /** The hosts the owner was shown when stamping the schedule this run is a run of: reads from them
   *  are not asked about in this run (`IAgent.confirmedReadHosts`). Absent: none. */
  confirmedReadHosts?: readonly string[] | undefined;
  /** Who started this run (PRD customer-granted-operator-access D1, §3.13): a mandate's run
   *  gets the mandate's tool lock. ABSENT MEANS "THE SAME AS BEFORE", never "the owner": the
   *  compaction summary run this session starts on its own passes none, and must not lift
   *  the lock of the turn that started it. The HTTP layer passes it on every run it starts. */
  principal?: RequestPrincipal | undefined;
  /** The client that started this run shows the user its changeset review afterwards (the web
   *  UI does). Only then does the run's agent skip the checks and the prompt before a file
   *  write (`AgentConfig.changesetReviewedAfterRun`). Anything but `true` means nobody was
   *  shown to read it, so the checks stay. For this run only; the next run says it again. */
  showsChangesetReview?: boolean | undefined;
  /** The language of the page the person who started this run reads (the Web UI's chat sends
   *  its own). The run's questions to that person are put in it (`IAgent.runLanguage`); the
   *  engine's notices and what the model reads are not. Absent: the instance's language. For
   *  this run only; the next run says it again. */
  pageLanguage?: NoticeLanguage | undefined;
  /** The run group this run reports in (see `run-group.ts`). Absent: the run's own id. The
   *  HTTP layer passes one when a document uploaded with the turn is archived alongside it, so
   *  the archive's spend and the run's share a group. Ignored on an internal run, which keeps
   *  the group of the run that started it. Must match `RUN_GROUP_ID_FORMAT`; a run passed any
   *  other form is refused before it starts. */
  runGroupId?: string | undefined;
  /**
   * Handed the new run's scope, once, before the run does anything else. The run cap reads
   * from it whether the run has a model request open (`run-executor.ts`). Not called for an
   * internal run, which opens no scope of its own.
   */
  onRunScope?: ((handle: RunScopeHandle) => void) | undefined;
  /** The key the chat client gave this turn's message (`ChatRunIdempotency`, checked for its form
   *  by the HTTP layer). Recorded on the turn's run with its author, so a repeat of the message
   *  finds the turn's status, and on the turn's user row. Ignored on an internal run. While it is
   *  set, a run whose record cannot be written does not run: without the record a repeat could
   *  not be recognised and would be paid twice. */
  clientKey?: string | undefined;
}

/**
 * Whether a thread may hold turns of someone other than the owner, for the owner's taint (PRD
 * customer-granted-operator-access B6): its row names a creator other than the owner. A mandate
 * reaches only threads it created (`ownedBy`), so a thread a mandate's turns are in carries its
 * tag — the live session and a resume read the same row. Fail-closed where the row cannot be
 * read: a store that throws, or a tag this does not know, count as foreign. Only `null` (a row
 * from before tags) and the owner's tag are the owner's.
 *
 * No store, and no row, are NOT foreign. A route admits a mandate only to a row that records it
 * (`ownedBy`: a missing row belongs to no mandate), so a thread without a row, or an engine without
 * a store (its history failed to open, `engine.ts`), can hold a helper's turns only from a run in
 * this live session, which `Session._foreignRunHere` covers. Counting them foreign would send the
 * owner's writes to review wherever the row write failed, and protect nothing more.
 *
 * Row and history go together, so "no row" also means "no helper's turns on disk": a restore brings
 * back `threads` and `thread_messages` as one file (both in `history.db`, run-history.ts:718, :735);
 * `ThreadStore.deleteThread` (thread-store.ts:323) removes the row and its messages with it
 * (`ON DELETE CASCADE`, `foreign_keys = ON` at run-history.ts:1804); and a resume loads messages
 * only for a thread that has a row (session-store.ts:126). A session opened before a delete keeps
 * the history in memory: it read the row as it opened (the constructor) and keeps the mark.
 */
export function threadHoldsForeignTurns(
  store: Pick<import('./thread-store.js').ThreadStore, 'getThread'> | null,
  threadId: string,
): boolean {
  if (store === null) return false;
  let row: { readonly created_by: string | null } | undefined;
  try {
    row = store.getThread(threadId);
  } catch {
    return true;
  }
  if (row === undefined) return false;
  return !(row.created_by === null || row.created_by === principalTag(OWNER_PRINCIPAL));
}

/** Whether a user turn's own text carries the wrapped-untrusted marker (an upload), as the agent
 *  reads it when the turn arrives (`Agent._contentHoldsUntrustedMarker`). */
function userContentHoldsMarker(content: unknown): boolean {
  if (typeof content === 'string') return containsUntrustedMarker(content);
  if (!Array.isArray(content)) return false;
  return content.some((block: unknown) => typeof block === 'object' && block !== null
    && (block as { type?: unknown }).type === 'text'
    && typeof (block as { text?: unknown }).text === 'string'
    && containsUntrustedMarker((block as { text: string }).text));
}

/**
 * Who the helper is whose turns may be in this thread, as the thread's row names its creator: the
 * address of a mandate's tag. Undefined when the row names no mandate or cannot be read.
 */
export function helperOfThread(
  store: Pick<import('./thread-store.js').ThreadStore, 'getThread'> | null,
  threadId: string,
): string | undefined {
  if (store === null) return undefined;
  try {
    const tag = store.getThread(threadId)?.created_by ?? null;
    return tag !== null && tag.startsWith(MANDATE_TAG_PREFIX) ? tag.slice(MANDATE_TAG_PREFIX.length) : undefined;
  } catch {
    return undefined;
  }
}

export interface SessionOptions {
  sessionId?: string | undefined;
  model?: ModelTier | undefined;
  /** Provenance of `model` for a NEW thread. CLIENT-supplied — only the
   *  picker UI knows an explicit pick from an
   *  untouched default. Stamped into `threads.model_tier_source` at creation;
   *  ignored on resume (the thread already carries its provenance). Absent → the
   *  schema default `'unknown'` (a programmatic session that did not observe it).
   *  ADVISORY-ONLY: never gates a tier/cost decision. */
  source?: ThreadModelSource | undefined;
  effort?: EffortLevel | undefined;
  thinking?: ThinkingMode | undefined;
  autonomy?: import('../types/index.js').AutonomyLevel | undefined;
  briefing?: string | undefined;
  onStream?: EmittingStreamHandler | undefined;
  promptUser?: PromptUserFn | undefined;
  promptTabs?: PromptTabsFn | undefined;
  promptSecret?: PromptSecretFn | undefined;
  promptMailConnect?: PromptMailConnectFn | undefined;
  tenantId?: string | undefined;
  messages?: BetaMessageParam[] | undefined;
  systemPromptSuffix?: string | undefined;
  /** Web UI: the follow-up chips come from a separate call after the run
   *  ({@link Session.followUpsAfterRun}) and the turn's model is not offered
   *  `suggest_follow_ups`. See `Agent.followUpFallback`. */
  followUpFallback?: boolean | undefined;
  /** See `Agent.captureFallback` — the turn-end fact recovery. Opt-in for the
   *  same reason: only a surface that can SHOW a proposal should make one. */
  captureFallback?: boolean | undefined;
  costGuard?: import('../types/index.js').CostGuardConfig | undefined;
  /** Who the session's first agent is built for — see `RunOptions.principal`. Absent = owner. */
  principal?: RequestPrincipal | undefined;
  /** The run is built from input written in another conversation that had read outside content
   *  (a task created untrusted). Its grants are not carried over, so this conversation's set
   *  starts with `unknown`: a row it writes is found by every erasure, never by none. */
  seedUnknownGrant?: boolean | undefined;
  /** The same input, as the taint the conversation starts with: it was written where outside
   *  content had been read, so the gates that read the taint (durable writes, secrets, the shell's
   *  question) hold as they did there. */
  seedTaint?: boolean | undefined;
}

/**
 * Token/cost totals for the most recently completed run, in the UI footer's
 * convention (`tokensIn` = base input + both cache buckets). Mirrors the
 * payload `setMessageUsage` persists; exposed via `getLastRunUsage()` so the
 * HTTP API can echo it in the `done` SSE event — a fallback that lets the
 * per-message footer render even when the `turn_end` frame is lost.
 */
export interface RunUsageSummary {
  tokensIn: number;
  tokensOut: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  model: string;
  /** Spend of every sub-agent this run spawned, at any depth. Absent when the
   *  run delegated nothing.
   *
   *  Kept SEPARATE from `costUsd` on purpose: each child run is its own row in
   *  RunHistory, and a thread total is the sum over rows, so folding children
   *  into the parent's cost would double-count the thread. The UI adds the two
   *  for the "what did this answer cost" figure and names the split in the
   *  tooltip — before this, a delegated turn under-reported by whatever the
   *  children spent (measured: $0.38 shown, $0.45 actually billed). */
  spawnCostUsd?: number;
  /** The requests to APIs with a cost that this run and its sub-agents sent, from their rows
   *  (`RunHistory.getApiCallsOfRun`), never from what the model wrote. Absent when there were
   *  none. `apiCostUsd` sums the amounts known; `apiCostEstimated` when any is a profile rate;
   *  `apiCallsUnpriced` how many had no amount. */
  apiCalls?: number;
  apiCostUsd?: number;
  apiCostEstimated?: boolean;
  apiCallsUnpriced?: number;
  /** Diagnostics (opt-in UI panel): the run's id for log/Bugsink correlation
   *  and its wall-to-wall agent duration. Persisted via setMessageUsage so the
   *  diagnostics detail survives a thread resume. */
  runId?: string;
  durationMs?: number;
}

/** How long a plugin's tool gate may take before the call is refused. The gate sits in front of
 *  every tool, also the ones without the per-tool time limit (`ask_user`, `run_workflow`, …), so
 *  without its own bound a gate that never answers would hold the call, and a stopped run, open. */
export const PLUGIN_GATE_TIMEOUT_MS = 30_000;

/**
 * Wrap each tool's handler with the plugin tool-gate, preserving the REST of the
 * ToolEntry via a spread. Spreading `...entry` — not cherry-picking a field subset —
 * is load-bearing: an earlier `{definition, requiresConfirmation, handler}` reconstruction
 * silently dropped `endsTurn`, so a terminal tool (suggest_follow_ups) resolved
 * endsTurn=false, its turn never ended and the agent looped on the tool-result carrier;
 * it also dropped `detailedGuidance`, so #1006's on-use guidance never fired on a
 * plugin-enabled instance. The spread keeps those, and any field added to ToolEntry later.
 */
export function applyPluginToolGate(entries: ToolEntry[], pluginManager: PluginManager): ToolEntry[] {
  return entries.map(entry => wrapHandler(entry, async (input, _agent, run): Promise<string> => {
    // The gate is plugin code and gets no signal, so the wait on it hears the run's stop here
    // and ends at its own bound; a gate that gives no answer in time refuses the call.
    const call = currentCallSignal();
    const bound = new AbortController();
    // run-group-starter: cleared in this handler's `finally`; it only ends the wait on this gate and reports no spend.
    const timer = setTimeout(() => { bound.abort(); }, PLUGIN_GATE_TIMEOUT_MS);
    let gate: boolean | undefined;
    try {
      gate = await raceRunAbort(pluginManager.fireToolGate(entry.definition.name, input), call ? AbortSignal.any([call, bound.signal]) : bound.signal);
    } catch (err: unknown) {
      if (call?.aborted === true) throw err;
      throw new Error(`Tool "${entry.definition.name}" blocked: the plugin gate gave no answer within ${String(PLUGIN_GATE_TIMEOUT_MS / 1000)} s; the call was not made.`);
    } finally {
      clearTimeout(timer);
    }
    if (gate === false) {
      throw new Error(`Tool "${entry.definition.name}" blocked by plugin gate`);
    }
    return run();
  }));
}

/**
 * Session — per-conversation state.
 * Holds Agent, messages, mode, callbacks, and run tracking.
 * Created via engine.createSession().
 */
/**
 * Whether this instance can keep store data in tables and reports: only where its shell runs in
 * the sidecar. Elsewhere every such write is refused (`stamp-write-rule.ts`, `no_isolation`), so
 * the prompt does not say a chat that read a store can keep what it finds.
 */
export function keepsStoreData(engine: Pick<Engine, 'getToolContext'>): boolean {
  return engine.getToolContext().shellIsolation.kind === 'sidecar';
}

/**
 * Whether an agent on `tier` (with a profile or a background slot, as a session holds them) may not
 * plan a bulk run (`bulk-plan-model-lock.ts`): bulk runs on and the endpoint its client gets, which
 * is a hybrid slot's own where the tier runs on another provider. One reading for the session's
 * route and for the config answer, so the chat and its lines decide the same way.
 */
export function chatBulkPlanLocked(
  engine: { getBulkLedger(): unknown; getUserConfig(): import('../types/index.js').LynoxUserConfig },
  tier: ModelTier,
  profile: import('../types/index.js').ModelProfile | null,
  backgroundSlot: import('../types/index.js').TierSlot | null,
): boolean {
  const baseProvider = getActiveProvider();
  const slotCfg = profile
    ? { crossProviderSlot: false as const }
    : hybridSlotClientConfig(resolveAgentModel({
      tier, baseProvider, profile, configProvider: engine.getUserConfig().provider, backgroundSlot,
    }).tierSnap, baseProvider);
  return bulkPlanLockedFor(engine.getBulkLedger() !== null, slotCfg.crossProviderSlot
    ? slotCfg.apiBaseURL
    : (profile?.api_base_url ?? engine.getUserConfig().api_base_url));
}

/**
 * The tier a new session starts on — the one derivation, shared by the constructor and
 * by a caller that needs the tier before the session exists (`Engine.resolveWorkerRunModel`).
 * A requested tier is CLAMPED to the tenant's ceiling through the run-path chokepoint,
 * reading the FRESH user config; no request means the engine default, which is already
 * clamped at engine init.
 */
export function sessionInitialTier(
  engine: { readonly config: { model?: ModelTier | undefined }; getUserConfig(): import('../types/index.js').LynoxUserConfig },
  requested: ModelTier | undefined,
): ModelTier {
  if (!requested) return engine.config.model ?? 'balanced';
  const uc = engine.getUserConfig();
  return resolveRunModel({
    requested,
    defaultTier: engine.config.model ?? 'balanced',
    accountTier: uc.account_tier,
    maxTier: uc.max_tier,
    blockedModelIds: uc.blocked_model_ids,
    provider: uc.provider ?? 'anthropic',
  }).tier;
}

/** A named model profile from the user config; an unknown name throws, listing the known ones. */
export function resolveNamedProfile(
  userConfig: import('../types/index.js').LynoxUserConfig,
  name: string,
): import('../types/index.js').ModelProfile {
  const profiles = userConfig.model_profiles;
  const resolved = profileNamed(profiles, name);
  if (!resolved) throw new Error(`Unknown model profile "${name}". Available: ${Object.keys(profiles ?? {}).join(', ') || 'none'}.`);
  return resolved;
}

export class Session {
  readonly engine: Engine;
  private agent: Agent | null = null;
  private agentOverrides: {
    maxIterations?: number | undefined;
    continuationPrompt?: string | undefined;
    excludeTools?: string[] | undefined;
    systemPromptSuffix?: string | undefined;
    followUpFallback?: boolean | undefined;
    captureFallback?: boolean | undefined;
    autonomy?: import('../types/index.js').AutonomyLevel | undefined;
    costGuard?: import('../types/index.js').CostGuardConfig | undefined;
  } = {};
  readonly sessionId: string;
  /** The first turn's briefing as built for the session's principal, task overview included. */
  private briefing: string | undefined;
  /** The same briefing without the task overview, cut the same way: what a turn of anyone else gets. */
  private briefingWithoutTask: string | undefined;
  /** The tag (`principalTag`) of the person the task overview was built for, or undefined when the
   *  briefing holds none. A turn of anyone else gets the briefing without it (`_turnBriefing`). */
  private briefingTaskFor: string | undefined;
  /** The chats whose reader decides whether the plans the task overview names whole show their
   *  words (`planReaderChats`), read when the overview is delivered (`_turnBriefing`). The overview
   *  never notes words a chat made: it names every due plan, whether or not the run uses them, and a
   *  mark would hand what the owner's plan creates from its own instruction to the store erasure
   *  of a chat that only made a plan the overview listed. The chats still hide what it creates. */
  private briefingPlanWords: () => WordsRead = () => ({ chats: [], madeFromChat: false });
  /** The blocks the engine wrapped into its briefing (`Engine.getBriefingOwnBlocks`). */
  private briefingOwnBlocks: readonly string[] | undefined;
  /** The vault's `<secrets>` listing, consumed with the briefing; the agent gives it to an owner's
   *  turn only, since the principal is per run and this is per session. */
  private secretsBriefing: string | undefined;
  private _briefingConsumed = false;
  private currentRunId: string | null = null;
  /**
   * The principal of the run in flight, or of the last one. Kept between runs on purpose:
   * the agent can be rebuilt outside a run (`setModel`, `reloadUserConfig`, the restore
   * after a compaction), and a session a mandate drove must not come back unlocked from
   * such a rebuild. The next run that names a principal replaces it. The owner before any is the
   * library's default; the engine's own places name theirs (principal-sites.test.ts).
   */
  private _principal: RequestPrincipal = OWNER_PRINCIPAL;
  /**
   * True while a run swaps in its own tier (`RunOptions.modelTier`: the compaction summarizer,
   * internal and without tools). Such an agent gets no contained-chat floor: it shows the person
   * nothing, and stopping it would stop the chat's compaction.
   */
  private _runTierOverride = false;
  /** Whether this thread already carries the contained-chat floor line (`CONTAINED_TIER_FLOOR_NOTE`). */
  private _floorNoteSeen = false;
  /** `this.usage` at the moment the run's agent moved to its contained-chat floor model, so the
   *  run's tokens before it are priced on the model that served them (`_runCostUsd`). */
  private _floorUsageMark: AccumulatedUsage | null = null;
  /** The tag this session's current (or last) run writes with (`runAuthorTag`). Null before the
   *  first run: nothing is written as anyone's then. */
  private _runAuthor: string | null = null;
  /** A run of someone other than the owner happened in this session, or its thread's row named
   *  another creator when it opened (PRD B6, see `_run`). Never reset. */
  private _foreignRunHere = false;

  /** Who ran here last — the run in flight, or the one before it (PRD
   *  customer-granted-operator-access §3.13 E7). Stopping, reviewing or compacting a session
   *  acts on that run's work, so only that run's principal (or the owner) may. */
  get lastRunPrincipal(): RequestPrincipal {
    return this._principal;
  }

  /** The run history id of the last run of this session that was not internal (`runs.id`), the
   *  run in flight included; null before any, or when its row could not be written. A trigger's
   *  run names it on the trigger (`last_agent_run_id`). */
  get lastRunId(): string | null {
    return this._lastRunId;
  }
  /** Per-run hook fired right after each eager-persist checkpoint so the HTTP
   *  layer can record the run buffer's high-water seq as `last_persisted_seq`
   *  (Tier-2 resumable re-attach uses it as the replay `?since=`). Stashed for
   *  the run's duration; cleared in the run() finally. */
  private _onPersistCheckpoint: (() => void) | null = null;
  /**
   * The chip call of the last run while it is out ({@link followUpsAfterRun}). The next run
   * aborts it and waits for it to clear before it touches the history, so the chips can never
   * land in the middle of a new turn.
   */
  private _lateFollowUps: { abort: AbortController; done: Promise<void> } | null = null;
  /** The group of the last user run, for the chip call made after it. */
  private _lastRunGroup: string | null = null;
  /** The run_history id of the last user run that finished, which the chip call's cost is added to. */
  private _lastRunId: string | null = null;
  private runToolCallSeq = 0;
  /** Per-run sequence numbers for calls booked onto a run that is NOT this
   *  Session's own — today that means spawned children, each numbering its own
   *  row from 0. Bounded by the number of children in one run and cleared with
   *  the run. */
  private _foreignRunSeq = new Map<string, number>();
  /** The one sink for this Session's tool-call persistence, injected into the
   *  agent (and inherited by any child it spawns). Null when no RunHistory is
   *  configured. See the construction site for why this replaced a subscriber. */
  private _toolCallRecorder: ToolCallRecorder | null = null;
  /** The grants this conversation took data from (`ConversationGrants`). Held here, not on the
   *  agent: a rebuilt agent gets the same object. Built on first use from the thread's rows. */
  private _conversationGrants: ConversationGrants | undefined;
  /** Which send targets the owner named in this conversation (`OwnerKnownTargets`), built on
   *  first use; a run adds its trigger's instruction to a copy (`_runOwnerKnown`). */
  private _ownerKnownBase: OwnerKnownTargets | undefined;
  /** The thread's record that this conversation read outside content (`ConversationLatch`). */
  private _conversationLatch: ConversationLatch | undefined;
  /** This run's trigger instruction, when it counts as the owner's (`RunOptions.ownerInstruction`). */
  private _runOwnerInstruction: string | undefined;
  /** Where this run's targets come from when the owner did not name them (`RunOptions.sendOrigin`). */
  private _runSendOrigin: import('./origin-notices.js').SendOrigin | undefined;
  /** This run's stamped read hosts (`RunOptions.confirmedReadHosts`), for every agent of the run. */
  private _runConfirmedReadHosts: ReadonlySet<string> | undefined;
  /** The sends the current (or last) run refused because the owner did not name the target. */
  private readonly _originRefusals: import('./origin-notices.js').OriginRefusal[] = [];
  private _userWaitMs = 0;
  private _runToolNames = new Set<string>();
  private _retrievedMemoryIds: string[] = [];
  /** Set by {@link run} after each non-internal send; read via {@link getLastRunStop}. */
  private _lastRunStop: SendStop | null = null;
  private _changesetManager: ChangesetManager | null = null;
  /** The manager the current agent was built with. While it holds one, a file write skips
   *  the permission prompt, so this — not `_changesetManager` — decides whether turning
   *  review off needs a rebuild. Set only once a build succeeded. */
  private _agentChangeset: ChangesetManager | null = null;
  /** `RunOptions.showsChangesetReview` of the latest user run, set as each one starts. */
  private _runShowsReview = false;
  /** `RunOptions.pageLanguage` of the latest user run, set as each one starts. */
  private _runPageLanguage: NoticeLanguage | undefined;
  private _profileOverride: import('../types/index.js').ModelProfile | null = null;
  /**
   * The user's background-task model for this session (WorkerLoop runs only), set
   * through `_recreateAgent({ backgroundSlot })`. Session-lifetime like
   * `_profileOverride`, and exclusive with it: setting one clears the other, so the
   * client and the model always come from the same source.
   */
  private _backgroundSlot: import('../types/index.js').TierSlot | null = null;
  private _isCompacting = false;
  /** In-flight background auto-compaction (fire-and-forget from run()'s tail). A
   *  non-internal run() awaits this at entry so a user turn never overlaps the
   *  compaction's session-shared mutations — the cheap-tier `_model`/agent swap
   *  AND the buffer reset+reload. Cleared when the compaction settles. */
  private _compactionInFlight: Promise<void> | null = null;
  /** Runs of this session whose admission is held (set aside, not yet given back). */
  private _admissionsHeld = 0;
  /**
   * Work refused only because a run of this session held the balance (an LLM title, a memory
   * extraction): each runs once when the last held admission is given back. A retry that is
   * refused again is not queued again.
   */
  private _afterRelease: Array<() => void> = [];
  /**
   * A stop that arrived while this turn had not yet reached the agent. `Agent.send` starts
   * each run on a fresh controller, so an `abort()` landing in the awaits before it (a
   * compaction in flight, retrieval, hooks) would reach no run at all. Cleared when a user
   * turn begins, read right before its send.
   */
  private _stopBeforeSend = false;
  /** One-shot guard: the "prepare & compact" offer is streamed once per fill,
   *  reset when usage drops back below COMPACT_PREPARE_PERCENT or after a
   *  compaction, so it can re-offer on the next fill but doesn't nag every turn. */
  private _compactionOffered = false;
  // Emitting: everything the session forwards here comes from core's own
  // producers. Callers may still assign a plain StreamHandler — a handler that
  // accepts the published (wider) union accepts this one.
  onStream: EmittingStreamHandler | null = null;
  private _promptUser: PromptUserFn | null = null;
  private _promptTabs: PromptTabsFn | null = null;
  private _promptSecret: PromptSecretFn | null = null;
  private _promptMailConnect: PromptMailConnectFn | null = null;
  private _approvalFiling: import('./approval-filing.js').ApprovalFilingContext | null = null;
  private _ownerWatching = false;
  private _tenantId: string | null = null;
  private _skipMemoryExtractionOverride: boolean | null = null;
  /**
   * Mutable per-Session state — counters (http_request count, write_file
   * bytes) plus outbound-host approvals + in-flight prompt dedup. Owned
   * here so the same reference flows into the main Agent and every
   * spawned sub-agent — one budget + one approval set per conversation,
   * reset between sessions. Previously these lived as module-level
   * state in tools/builtin/http.ts and tools/builtin/fs.ts and grew
   * (or, in the Set/Map's case, leaked) for the lifetime of the process.
   */
  private readonly _searchResultAddresses = new SearchResultAddresses();
  // The files this conversation read are kept in its thread too, so a reload still asks before a
  // write to one of them (`threadReadFilesRecord`).
  private readonly _createdDocuments = new CreatedDocuments(threadReadFilesRecord(
    () => this.engine.getThreadStore(),
    () => this.sessionId,
  ));
  /** The hosts the owner allowed for further reads with the read question's button (`ReadHostYes`). */
  private readonly _readHostYes = new ReadHostYes(() => this.engine.getThreadStore());
  /** The hosts of saved connections the owner allowed for further reads with that button (`ConnectionHostYes`). */
  private readonly _connectionHostYes = new ConnectionHostYes(() => this.engine.getThreadStore());
  /** The conversation's allowed link targets, written to its thread as they are noted. */
  // The live chat learns each target as it happens, so the answer that cites it renders it as a link.
  private readonly _allowedTargets = new AllowedTargets(conversationTargetSink(
    () => this.engine.getThreadStore(),
    () => allowedTargetsKey({ thread: this.sessionId }),
    (event) => this.onStream?.(event),
  ));
  private readonly _sessionCounters: import('../types/agent.js').SessionCounters = {
    httpRequests: 0,
    writeBytes: 0,
    costUSD: 0,
  };
  private _userTimezone: string | null = null;
  /**
   * Phase 2 Context Hygiene — per-conversation store of large tool results
   * evicted at the last `compact()`. Owned here so it survives Agent
   * recreation (setModel/setEffort/_recreateAgent all rebuild the Agent);
   * the same reference is threaded into every Agent so the
   * `recall_tool_result` tool resolves handles. Cleared at the start of the
   * next `compact()` — see `compact()`.
   */
  private readonly _toolResultBlobStore = new ToolResultBlobStore();
  /**
   * H-024 shadow mode — per-conversation `ToolCallTracker` for behavioural
   * anomaly detection. Owned here (not on the Agent) so the rolling 20-call
   * window survives Agent recreation (setModel / setEffort / _recreateAgent
   * all rebuild the Agent — see _createAgent below). The same reference is
   * threaded into every Agent via `toolCallTracker` on AgentConfig so a
   * sub-agent spawn or model-switch mid-conversation doesn't reset the
   * detector's history. Shadow mode is observability-only — see the wiring
   * in agent.ts `_executeOne` for the no-block contract.
   */
  private readonly _toolCallTracker: ToolCallTracker = new ToolCallTracker();
  /** H-024 shadow-mode tracker (read-only access for agent.ts wiring + tests). */
  get toolCallTracker(): ToolCallTracker { return this._toolCallTracker; }

  // Per-session config (copied from engine.config at creation, mutated independently)
  private _registryVersion = 0;
  /**
   * Engine config-version snapshot taken at the last Agent build. If the
   * engine recreates its LLM client (Settings provider/key swap, vault
   * rotation, BYOK key change), `engine.getConfigVersion()` advances and
   * this Session rebuilds its Agent on the next run() so the new
   * apiKey/provider/baseURL propagates. Without it, a UI-side provider
   * switch updates engine.client but the long-lived Session.agent keeps
   * a stale snapshot → empty replies + footer stuck on the old provider
   * until logout (2026-05-27 BYOK provider-switch bug).
   */
  private _configVersionAtAgentBuild = 0;
  private _model: ModelTier;
  /**
   * The tier this session was asked for, before the cost ceiling: the creation request or the
   * last pick. `_model` is this, clamped to `max_tier`; keeping both lets a later config change
   * clamp an open session down when the ceiling drops and give its tier back when it rises.
   */
  private _tierIntent: ModelTier;
  /** The config version `_model` was last clamped at; see the clamp at the top of `run`. */
  private _tierClampedAtConfigVersion: number;
  private _effort: EffortLevel;
  private _thinking: ThinkingMode | undefined;
  private _maxTokens: number | undefined;
  /** Token/cost totals of the most recently completed run; null until the
   *  first run finishes. Echoed in the `done` SSE event — see getLastRunUsage(). */
  private _lastRunUsage: RunUsageSummary | null = null;
  /** Set when the last run ended with a sentence of lynox's own instead of a model reply; see
   *  getLastRunNotice(). */
  private _lastRunNotice: EngineNoticeCode | undefined;
  /** Whether the last run wrote the contained-chat floor line (`CONTAINED_TIER_FLOOR_NOTE`), so the
   *  live view can show it under that run's answer; the stored line is what a reload shows. */
  private _lastRunFloorNote = false;
  /** For a run the spending cap blocked: which cap, with its limit and spend, for the chat to word. */
  private _lastRunBudget: BudgetNoteRef | undefined;
  /** Set when the last run was refused because nothing of the AI budget was free for it. */
  private _lastRunHoldExhausted = false;
  /** The bound an admission hook set on the last run's spend, in USD; undefined when none did. */
  private _lastRunHookCeilingUSD: number | undefined;
  private _systemPrompt: string | undefined;

  readonly usage: AccumulatedUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  };

  constructor(engine: Engine, opts?: SessionOptions) {
    // Nothing runs while a saved tier holds a model this engine does not know: its band has
    // nowhere safe to go, and a session would carry its content to the other bands. The settings
    // that change the slot load without a session; the next session after that change starts.
    assertNoLockedSlot(opts?.principal?.kind === 'mandate');
    this.engine = engine;
    this.sessionId = opts?.sessionId ?? randomUUID();
    // Copy config from engine — session mutates its own copy, not the shared config.
    // A per-session `opts.model` (POST /api/sessions from the composer picker, or a
    // resumed thread's persisted tier passed through session-store) must be CLAMPED
    // to the tenant's cost ceiling — otherwise the picker (or a resumed over-ceiling
    // tier) escapes `max_tier`. Delegate to the single chokepoint, reading the FRESH
    // ceiling from engine.getUserConfig() (NOT a once-bound toolContext — the stale-
    // reference trap the compaction clamp has) so this can never disagree
    // with the run-path clamp. `engine.config.model` is already clamped at engine
    // init, so only the request-supplied branch needs it.
    this._model = sessionInitialTier(engine, opts?.model);
    this._tierIntent = opts?.model ?? this._model;
    this._tierClampedAtConfigVersion = engine.getConfigVersion();
    this._effort = opts?.effort ?? engine.config.effort ?? 'medium';
    this._thinking = opts?.thinking ?? engine.config.thinking;
    this._maxTokens = engine.config.maxTokens;
    this._systemPrompt = engine.config.systemPrompt;
    // Truncate briefing to prevent prompt bloat (~2K tokens max). The task overview
    // (overdue / due tasks) is recomputed FRESH per Session — never the frozen boot
    // snapshot — and appended to the static briefing on the default (non-override) path.
    const cutBriefing = (text: string | undefined): string | undefined => text && text.length > 8000
      ? text.slice(0, 8000) + '\n[...truncated]'
      : text;
    if (opts?.briefing !== undefined) {
      // A caller's own briefing carries no task overview, so no turn has anything to drop from it.
      this.briefing = cutBriefing(opts.briefing);
      this.briefingWithoutTask = this.briefing;
      this.briefingTaskFor = undefined;
    } else {
      const base = engine.getBriefing();
      // Built for whom the session is built: a plan whose words come from a chat that person may
      // not read is named without them (`Engine.getTaskBriefing`). Only that person's turn gets it
      // (`_turnBriefing`): the principal is per run, and a session is reused across runs.
      const taskReader = opts?.principal ?? OWNER_PRINCIPAL;
      const named: TriggerRecord[] = [];
      const task = engine.getTaskBriefing(undefined, taskReader, (t) => { named.push(t); });
      const history = engine.getRunHistory();
      this.briefingPlanWords = () => {
        if (!history) throw new Error('the plans the task overview names cannot be judged');
        return { chats: [...new Set(named.flatMap((t) => planReaderChats(t, history)))], madeFromChat: false };
      };
      this.briefing = cutBriefing(base && task ? `${base}\n\n${task}` : (task ?? base));
      this.briefingWithoutTask = cutBriefing(base);
      this.briefingTaskFor = task === undefined ? undefined : principalTag(taskReader);
    }
    // A caller's own briefing holds none of the engine's blocks. A block the cut below splits is
    // not found whole, so it is simply scanned with the rest; its closer is cut off with it, so it
    // cannot warn either. Keep the match exact: exempting a cut prefix would exempt forged text.
    this.briefingOwnBlocks = opts?.briefing === undefined ? engine.getBriefingOwnBlocks?.() : undefined;
    // Only on the default path, as before: a caller's own briefing never carried the listing.
    // `?.()` on the method: several suites hand Session a partial engine double.
    const rawSecrets = opts?.briefing === undefined ? engine.getSecretsBriefing?.() : undefined;
    // Bounded like the briefing, but on an entry boundary and with its closing tag kept: the wire
    // capture redacts the listing only inside a whole `<secrets>` frame.
    this.secretsBriefing = rawSecrets === undefined ? undefined : capSecretsListing(rawSecrets, 8000);
    this.onStream = opts?.onStream ?? null;
    this._promptUser = opts?.promptUser ?? null;
    this._promptTabs = opts?.promptTabs ?? null;
    this._promptSecret = opts?.promptSecret ?? null;
    this._promptMailConnect = opts?.promptMailConnect ?? null;
    this._tenantId = opts?.tenantId ?? null;
    if (opts?.systemPromptSuffix) {
      this.agentOverrides.systemPromptSuffix = opts.systemPromptSuffix;
    }
    if (opts?.followUpFallback) {
      this.agentOverrides.followUpFallback = true;
    }
    if (opts?.captureFallback) {
      this.agentOverrides.captureFallback = true;
    }
    if (opts?.autonomy) {
      this.agentOverrides.autonomy = opts.autonomy;
    }
    if (opts?.costGuard) {
      this.agentOverrides.costGuard = opts.costGuard;
    }
    if (opts?.principal) this._principal = opts.principal;
    this._createAgent();

    // Tool-call persistence is INJECTED into the agent, not subscribed from a
    // channel. The agent hands each finished call to this sink together with the
    // run it was working under, which is the one thing a listener could never
    // determine for itself.
    //
    // What this replaced, and why it had to: `lynox:tool:end` is a
    // `node:diagnostics_channel`, so every Session's callback ran for every tool
    // call in the PROCESS. Each Session then booked whatever arrived onto its own
    // open run. A thread-id filter narrowed that to one conversation, but could
    // not fix a spawned child — a child shares its parent's thread by design, so
    // no filter can tell the two apart, and its calls landed on the parent's run.
    // Nothing ever unsubscribed either, so the callback outlived the Session.
    //
    // The sink resolves neither problem by guessing: the child arrives carrying
    // its own run id, and the closure dies with the Session that made it.
    const runHistory = engine.getRunHistory();
    if (runHistory) {
      this._toolCallRecorder = (call): void => {
        // `call.runId` is the CALLER's run — a spawned child's own row. Absent
        // means an agent with no run of its own, which keeps landing on this
        // Session's open run exactly as it did before.
        const runId = call.runId ?? this.currentRunId;
        if (!runId) return;
        // ask_user blocks on a human. The wall-clock is subtracted from this
        // run's duration even when a CHILD raised the prompt, because this run
        // really did sit idle waiting for the same answer.
        if (call.toolName === 'ask_user') this._userWaitMs += call.durationMs;
        // Sequence numbers are per-run, so a child starts at 0 on its own row
        // instead of continuing the parent's numbering.
        //
        // `runToolCallSeq` advances ONLY for this Session's own run because it
        // is also `runs.tool_call_count`. Now that a child's calls live on the
        // child's row, counting them here too would claim them twice — once as
        // rows under the child, once as a number under the parent. A run's own
        // count plus its descendants' is how spend is already reported
        // (`getDescendantCostUsd`); the two now agree.
        let sequenceOrder: number;
        if (runId === this.currentRunId) {
          sequenceOrder = this.runToolCallSeq++;
        } else {
          sequenceOrder = this._foreignRunSeq.get(runId) ?? 0;
          this._foreignRunSeq.set(runId, sequenceOrder + 1);
        }
        try {
          runHistory.insertToolCall({
            runId,
            toolName: call.toolName,
            inputJson: call.inputJson || '{}',
            outputJson: call.outputJson,
            durationMs: call.durationMs,
            sequenceOrder,
            connectionId: call.connection?.id,
            connectionCreatedAt: call.connection?.createdAt ?? undefined,
            grantId: call.connection?.grantId ?? undefined,
            toolUseId: call.toolUseId,
            isError: call.isError,
            contract: call.contract,
            lift: call.grant,
            filed: call.filed,
            apiCost: call.apiCost,
          });
        } catch {
          // Fire-and-forget
        }
      };
      setupHistorySubscriptions(runHistory);
    }

    // Create persistent thread record (idempotent — OR IGNORE)
    const threadStore = engine.getThreadStore();
    if (threadStore) {
      try {
        threadStore.createThread(this.sessionId, {
          model_tier: this._model,
          // Provenance: the picker UI declares 'user' (explicit
          // pick) vs 'default' (untouched); a programmatic creator sends nothing
          // → 'unknown'. OR IGNORE means a resume never re-stamps this.
          model_tier_source: opts?.source ?? 'unknown',
          context_id: engine.getContext()?.id ?? '',
          // Who opens it (PRD customer-granted-operator-access §3.13 E1): the principal the
          // session is built for. A resume keeps the creator (OR IGNORE). If this write fails,
          // the thread has no row, and a mandate is refused on it — never handed it.
          ...(opts?.principal ? { created_by: principalTag(opts.principal) } : {}),
        });
      } catch { /* best-effort */ }
      // Who the thread is by, read once as the session opens with its history (PRD B6): a row
      // deleted later (`ThreadStore.deleteThread`, thread-store.ts:323) takes its tag along while a
      // session opened before keeps the helper's turns in memory, and `_run` would find no row.
      if (threadHoldsForeignTurns(threadStore, this.sessionId)) this._foreignRunHere = true;
    }
    // After the thread row exists, so the member is recorded for it. The agent holds this set.
    if (opts?.seedUnknownGrant === true) this._grantSet().add(UNKNOWN_GRANT);
    // Before any history loads, which keeps it: a rebuild re-arms what the agent held.
    if (opts?.seedTaint === true) this.agent?.restoreConversationTaint();

    if (opts?.messages) {
      this.loadMessages(opts.messages);
    }
  }

  // ── User interaction callbacks ──

  get promptUser(): PromptUserFn | null {
    return this._promptUser;
  }

  set promptUser(fn: PromptUserFn | null) {
    this._promptUser = fn;
    if (this.agent) {
      this.agent.promptUser = fn
        ? (q: string | PromptText, opts?: string[], meta?: PromptMeta) => fn(q, opts, meta)
        : undefined;
    }
  }

  get promptTabs(): PromptTabsFn | null {
    return this._promptTabs;
  }

  set promptTabs(fn: PromptTabsFn | null) {
    this._promptTabs = fn;
    if (this.agent) {
      this.agent.promptTabs = fn
        ? (qs: TabQuestion[], meta?: PromptMeta) => fn(qs, meta)
        : undefined;
    }
  }

  get promptSecret(): PromptSecretFn | null {
    return this._promptSecret;
  }

  set promptSecret(fn: PromptSecretFn | null) {
    this._promptSecret = fn;
    if (this.agent) {
      this.agent.promptSecret = fn
        ? (name: string, prompt: string, keyType?: string, meta?: PromptMeta) => fn(name, prompt, keyType, meta)
        : undefined;
    }
  }

  get promptMailConnect(): PromptMailConnectFn | null {
    return this._promptMailConnect;
  }

  set promptMailConnect(fn: PromptMailConnectFn | null) {
    this._promptMailConnect = fn;
    if (this.agent) {
      this.agent.promptMailConnect = fn
        ? (data: MailConnectPromptData, meta?: PromptMeta) => fn(data, meta)
        : undefined;
    }
  }

  /** What this session's runs file with when nobody watches them (`approval-filing.ts`). Set by
   *  the worker for a trigger's run, after `_recreateAgent`; kept across a later rebuild. */
  get approvalFiling(): import('./approval-filing.js').ApprovalFilingContext | null {
    return this._approvalFiling;
  }

  set approvalFiling(ctx: import('./approval-filing.js').ApprovalFilingContext | null) {
    this._approvalFiling = ctx;
    if (this.agent) this.agent.approvalFiling = ctx ?? undefined;
  }

  /** Whether the owner's own chat, signed in by cookie, started this session's last run: set by the
   *  chat route for each run it starts (`IAgent.ownerWatching`), kept until the next run and across a
   *  later rebuild of the agent. */
  get ownerWatching(): boolean {
    return this._ownerWatching;
  }

  set ownerWatching(on: boolean) {
    this._ownerWatching = on;
    if (this.agent) this.agent.ownerWatching = on;
  }

  /** The conversation clean-latch (`agent.conversationSawUntrusted`): TRUE once this
   *  conversation ingested untrusted external content. Defaults FALSE when no agent
   *  exists yet — a fresh thread has read nothing → clean. The §6.1 onboarding Step-0
   *  promotion gates on this: only a clean latch yields `user_asserted` (else the
   *  answer is queued to `pending_review`). */
  get conversationSawUntrusted(): boolean {
    return this.agent?.conversationSawUntrusted ?? false;
  }

  /** Active tenant ID for multi-tenant billing. Set by Pro `/tenant use`. */
  get tenantId(): string | null {
    return this._tenantId;
  }

  set tenantId(id: string | null) {
    this._tenantId = id;
  }

  /**
   * IANA timezone of the human user (e.g. 'Europe/Zurich'). Set per request
   * by the HTTP-API /run handler from the client's
   * `Intl.DateTimeFormat().resolvedOptions().timeZone`. Threaded into the
   * per-turn `[Now: …]` marker so the model presents scheduled times in the
   * user's local wallclock instead of UTC.
   */
  get userTimezone(): string | null {
    return this._userTimezone;
  }

  set userTimezone(tz: string | null) {
    if (this._userTimezone === tz) return;
    this._userTimezone = tz;
    // Push to the live Agent so sub-agent / pipeline paths that read
    // `parentAgent.userTimezone` see the latest value without recreating
    // the agent (cheap, mutable field).
    if (this.agent) this.agent.userTimezone = tz ?? undefined;
  }

  /**
   * The follow-up chips for the run that just ended, fetched after it (`Agent.followUpsAfterRun`)
   * and persisted as their own message pair. `signal` cancels the call (a closed connection);
   * the next {@link run} on this session cancels it as well and waits until it has cleared.
   * Returns `null` when there are no chips, which is also the outcome of every failure.
   */
  async followUpsAfterRun(signal?: AbortSignal): Promise<{ suggestions: FollowUpSuggestion[] } | null> {
    const agent = this.agent;
    if (!agent || this._lateFollowUps !== null) return null;
    // A compaction started at the end of the run is rebuilding the history: a pair appended now
    // would not be persisted, and the compaction drops it.
    if (this._isCompacting || this._compactionInFlight !== null) return null;
    const abort = new AbortController();
    let cleared!: () => void;
    const entry = { abort, done: new Promise<void>((resolve) => { cleared = resolve; }) };
    this._lateFollowUps = entry;
    try {
      const chipSignal = signal ? AbortSignal.any([abort.signal, signal]) : abort.signal;
      // In the group of the run the chips belong to: their spend is that run's, and is reported
      // as such, although the call starts after the run's own scope has closed.
      const group = this._lastRunGroup;
      const helperBefore = agent.getHelperCostUsd();
      try {
        const out = await (group !== null
          ? openRunGroup(group, () => agent.followUpsAfterRun(chipSignal))
          : agent.followUpsAfterRun(chipSignal));
        if (out !== null) this._persistMessages();
        return out;
      } finally {
        // What the call cost (also when it failed or was cancelled) goes onto the run's stored
        // cost, the number the run list and the thread total read: the tenant is debited for it
        // in the run's group, and the run's record was written before the call started.
        this._addChipCostToRun(agent.getHelperCostUsd() - helperBefore);
      }
    } catch {
      return null;
    } finally {
      if (this._lateFollowUps === entry) this._lateFollowUps = null;
      cleared();
    }
  }

  /** Add the chip call's cost to the last run's row and refresh the thread total. Best-effort. */
  private _addChipCostToRun(usd: number): void {
    const runId = this._lastRunId;
    if (runId === null || !(usd > 0)) return;
    try {
      const runHistory = this.engine.getRunHistory();
      if (!runHistory?.addRunCost(runId, usd)) return;
      const threadStore = this.engine.getThreadStore();
      threadStore?.updateThread(this.sessionId, { total_cost_usd: runHistory.getThreadTotals(this.sessionId).cost_usd });
    } catch {
      // A cost line must never be the reason anything fails.
    }
  }

  // ── Core execution ──

  /**
   * A run that is not internal opens a NEW run group, even when it starts from inside another
   * run's context (a queued turn started by the previous one's continuation): two user turns
   * are two groups. An internal run (compaction) opens none and reports in the group of the
   * run that started it. The id is settled once the run has one, in `_run`.
   *
   * A group id in another form than `RUN_GROUP_ID_FORMAT` is refused here, before any spend:
   * managed hosting does not take it as a group, so every report of the run would count alone.
   */
  run(task: string | unknown[], runOptions?: RunOptions): Promise<string> {
    // Held quiet after a restore: refused before any thread is touched.
    if (restoreQuiet()) return Promise.reject(new RestoreQuietError());
    // Checked for every run, `internal` ones included: the flag is the caller's to set, so it
    // cannot be what lets a run past. The compaction summary run passes because the run it
    // serves did: the same principal, in the same conversation.
    if (!this._mayWriteHere(runOptions?.principal ?? this._principal)) return Promise.reject(new ForeignThreadRunRefusedError());
    if (runOptions?.internal === true) return this._run(task, runOptions);
    if (runOptions?.runGroupId !== undefined && !RUN_GROUP_ID_FORMAT.test(runOptions.runGroupId)) {
      return Promise.reject(new Error('Session.run: `runGroupId` must match RUN_GROUP_ID_FORMAT when supplied.'));
    }
    return openPendingRunGroup(() => {
      const handle = currentRunScopeHandle();
      if (handle !== null) runOptions?.onRunScope?.(handle);
      return this._run(task, runOptions);
    });
  }

  /**
   * Whether `principal` may write into this session's conversation: the owner always; anyone else
   * only into a row of their own. No row, or no store to ask, is not theirs (fail closed).
   */
  private _mayWriteHere(principal: RequestPrincipal): boolean {
    if (principal.kind === 'owner') return true;
    try {
      return ownedBy(this.engine.getThreadStore()?.getThread(this.sessionId) ?? undefined, principal);
    } catch {
      return false;
    }
  }

  /**
   * What the admission hooks set aside for a run is given back however the run ends — a
   * result, an early return before the model is asked (a content-policy block, a denied
   * flag), a refusal or a throw — and only after the run's own cost was reported.
   */
  private async _run(task: string | unknown[], runOptions?: RunOptions): Promise<string> {
    const admission: { current: CombinedAdmission | null } = { current: null };
    try {
      return await this._runAdmitted(task, runOptions, admission);
    } finally {
      if (admission.current !== null) {
        admission.current.release();
        this._admissionsHeld--;
        if (this._admissionsHeld === 0) this._runAfterRelease();
      }
    }
  }

  /** Runs `retry` once no run of this session holds the balance: now, or at the release. */
  private _whenBalanceFree(retry: () => void): void {
    this._afterRelease.push(retry);
    if (this._admissionsHeld === 0) this._runAfterRelease();
  }

  /** Runs what waited for the release, each once; see {@link _afterRelease}. */
  private _runAfterRelease(): void {
    for (const retry of this._afterRelease.splice(0)) {
      try {
        retry();
      } catch { /* best-effort enrichment: a failed retry stays skipped */ }
    }
  }

  private async _runAdmitted(
    task: string | unknown[],
    runOptions: RunOptions | undefined,
    admission: { current: CombinedAdmission | null },
  ): Promise<string> {
    if (!this.agent) throw new Error('Session not initialized — agent missing');
    // Before anything that could rebuild the agent below, so every rebuild of this run is
    // built for this run's principal. Absent = keep the one before (see `RunOptions`).
    if (runOptions?.principal !== undefined) this._principal = runOptions.principal;
    // Sticky for this session: someone other than the owner has run here (B6 below). `run()` lets
    // a non-owner run only in a row of their own, which the constructor has usually read already;
    // this covers a row written after the session opened, and a row gone by the owner's next turn.
    if (this._principal.kind !== 'owner') this._foreignRunHere = true;
    // Who this run writes as, set before any rebuild like the principal. An internal run
    // (compaction) keeps the author of the run it serves.
    if (runOptions?.internal !== true) this._runAuthor = runAuthorTag(this._principal, runOptions);
    // What a send in this run counts as owner-known beyond the conversation, and where a target
    // that is not comes from: this run's own, never an earlier run's. An internal run keeps them.
    if (runOptions?.internal !== true) {
      this._runOwnerInstruction = runOptions?.ownerInstruction;
      this._runSendOrigin = runOptions?.sendOrigin;
      this._runConfirmedReadHosts = runOptions?.confirmedReadHosts !== undefined && runOptions.confirmedReadHosts.length > 0
        ? new Set(runOptions.confirmedReadHosts) : undefined;
      this._originRefusals.length = 0;
      // The rows a run may overwrite before the owner is asked count from this run's start.
      this._sessionCounters.dataStoreOverwrites = { count: 0 };
    }
    if (runOptions?.internal !== true) this._stopBeforeSend = false;
    // Cleared for every run the person started, before any of its returns: only the returns
    // below that end the run with lynox's own sentence set it again.
    if (runOptions?.internal !== true) { this._lastRunFloorNote = false; this._lastRunNotice = undefined; this._lastRunBudget = undefined; this._lastRunHoldExhausted = false; this._lastRunHookCeilingUSD = undefined; }
    // Before anything that could rebuild the agent below, like the principal: every rebuild
    // of this run marks its agent by what this run's client said, never by an earlier run.
    if (runOptions?.internal !== true) this._runShowsReview = runOptions?.showsChangesetReview === true;
    // The page language the same way: a run started without one (an API call, a later run of
    // another client) asks in the instance's language, never in an earlier run's.
    if (runOptions?.internal !== true) this._runPageLanguage = runOptions?.pageLanguage;
    // The chat client's key of this turn's message: only a turn a person sent carries one.
    const runClientKey = runOptions?.internal === true ? undefined : runOptions?.clientKey;

    // Serialize user turns behind an in-flight background auto-compaction: it
    // mutates session-shared state (the message buffer + the cheap-tier
    // `_model`/agent swap), so a concurrent turn must wait rather than observe
    // it half-applied or silently run on the compaction tier. The compaction's
    // OWN summary run is `internal` and must not wait on itself.
    if (!runOptions?.internal && this._compactionInFlight) {
      await this._compactionInFlight.catch(() => {});
    }
    // The previous run's chips are still being fetched (`followUpsAfterRun`): stop that call and
    // go on once it has cleared, so it cannot append to the history this run is building. After
    // the `_stopBeforeSend` reset above, like the wait before it: a stop that lands while this
    // run waits is still seen before the first send.
    const lateChips = this._lateFollowUps;
    if (lateChips !== null) {
      lateChips.abort.abort();
      await lateChips.done;
    }
    // The agent's helper total as this run finds it. It is zeroed only when the agent gets the
    // turn (`Agent.send`), so until then it still holds the last run's helper spend, chip call
    // included, which is already on that run's row. A run stopped before the send records only
    // what was added since (`helperCostOfRun`).
    const helperAgentAtStart = this.agent;
    const helperUsdAtStart = this.agent?.getHelperCostUsd?.() ?? 0;
    /** This run's own helper spend, for its row. */
    const helperCostOfRun = (sent: boolean): number => {
      const now = this.agent?.getHelperCostUsd?.() ?? 0;
      // Sent: the agent zeroed its total at the send, so all of it is this run's. Rebuilt since
      // (`_recreateAgent`): the new agent's total is this run's too.
      if (sent || this.agent !== helperAgentAtStart) return now;
      return Math.max(0, now - helperUsdAtStart);
    };

    // A config change may have moved the cost ceiling: clamp the session's tier again,
    // through the same chokepoint the constructor uses and from what the session was asked
    // for, so a lowered `max_tier` reaches an OPEN session from its next turn and a raised one
    // gives the tier back. This keeps its OWN version stamp rather than reading the agent's:
    // any rebuild in between (a registry hot-reload, the restore after a compaction, a
    // setter) stamps the agent with the current version and would otherwise swallow the change.
    const configVersion = this.engine.getConfigVersion();
    let tierMoved = false;
    if (configVersion !== this._tierClampedAtConfigVersion) {
      const clamped = sessionInitialTier(this.engine, this._tierIntent);
      tierMoved = clamped !== this._model;
      this._model = clamped;
      this._tierClampedAtConfigVersion = configVersion;
    }

    // Hot-reload tools when registry changed (e.g. Google connected mid-session), and
    // hot-rebuild the Agent when the engine's LLM client was recreated (provider
    // swap, BYOK key rotation, vault reload), its config changed (e.g. a tool
    // switched off in Tool Toggles, which then holds from this thread's next turn) or the
    // tier just moved. _recreateAgent constructs the
    // Agent against `this.engine.client`, so a stale snapshot means the
    // Session keeps calling the previous provider's API with the old key —
    // empty assistant replies + footer stuck on the previous provider name
    // until the session is destroyed (2026-05-27 Settings provider
    // switch from Anthropic → Mistral). One rebuild covers all three.
    if (
      this.engine.getRegistry().version !== this._registryVersion
      || configVersion !== this._configVersionAtAgentBuild
      || tierMoved
    ) {
      this._recreateAgent();
    }

    // Extract text for subsystems that need string (input guard, KG retrieval, run history).
    // Multimodal content (e.g. vision: image + text) is an array of content blocks.
    const isMultimodal = Array.isArray(task);
    const taskText = isMultimodal ? '[image]' : task;
    const threadStore = this.engine.getThreadStore();

    // Create changeset manager if enabled (backup-before-write mode).
    // Only enable when workspace is active (real project files) — without workspace,
    // writes go to ~/.lynox/workspace/ and the normal isDangerous() guard is sufficient.
    const isAutonomous = this.agentOverrides.autonomy === 'autonomous';
    const hasWorkspace = isWorkspaceActive();
    const changesetEnabled = hasWorkspace && (isAutonomous || (this.engine.getUserConfig().changeset_review !== false));
    // The manager this run owns, settled in the `finally` below. An internal run (the
    // compaction summary) owns none and leaves the user run's manager alone: auto-compaction
    // reaches this point synchronously from inside the user run, before the caller has read
    // that run's changes, and replacing the manager there would lose its review.
    let runChangeset: ChangesetManager | null = null;
    if (runOptions?.internal !== true) {
      // The previous run's backups go with its manager; nothing reaches them after this.
      const previous = this._changesetManager;
      previous?.cleanup();
      if (changesetEnabled) {
        const runId = randomUUID();
        // Relative to the workspace the files live in, not to the process: in the image the
        // process runs in /app and every workspace path would start with `../`.
        // Who made this review and whether this run's client shows it travel with the manager:
        // the principal set above is this run's, and a later run that fails before it gets
        // here must not change who may answer this one.
        runChangeset = workspaceChangeset(runId, { createdBy: principalTag(this._principal), shownForReview: this._runShowsReview });
        this._changesetManager = runChangeset;
        this._recreateAgent();
      } else {
        this._changesetManager = null;
        // The agent holds the manager it was built with, and while it has one, a file
        // write skips the permission prompt (the review was to come after the run). A
        // rebuild above for the config change that turned review off still saw the old
        // manager, so the agent is rebuilt without it — or writes would go unprompted
        // and unreviewed.
        if (this._agentChangeset !== null) this._recreateAgent();
      }
    }

    // Check persistent daily/monthly budget before running
    const budgetCheck = checkPersistentBudget();
    if (!budgetCheck.allowed) {
      // Read by the person in the chat, so in the instance's language.
      const reason = budgetRefusal(budgetCheck, noticeLanguage(this.engine.config.language));
      // An internal (compaction) run must NOT return the block string — it would
      // be injected as the thread's authoritative summary. Throw instead.
      if (runOptions?.internal === true) throw new InternalRunBlockedError(reason);
      // Kept for the person, not for the model, as the content check's refusals are: a reload
      // shows the message and the note the live chat showed. Only for a turn a person sent: a
      // scheduled task or a watch at the cap would otherwise leave a message and a note in its
      // thread on every tick (`triggerOrigin` marks those runs).
      const budget = budgetNoteRef(budgetCheck);
      if (runOptions?.triggerOrigin === undefined && persistRefusedTurn(threadStore, this.sessionId, task, reason, 'run_blocked', budget, runClientKey)) {
        this._titleBlockedThread(threadStore, taskText);
      }
      this._lastRunNotice = 'run_blocked';
      this._lastRunBudget = budget;
      return reason;
    }

    // Fire onBeforeRun hooks (e.g. tenant budget enforcement in Pro)
    const context = this.engine.getContext();
    const preRunContext: RunContext = {
      runId: randomUUID(),
      contextId: context?.id ?? '',
      modelTier: this._model,
      durationMs: 0,
      source: context?.source ?? 'cli',
      tenantId: this._tenantId ?? undefined,
    };
    // A hook may bound what this run may spend (the smallest bound wins); the bound is
    // applied to this run's cost guard below. Without a cost guard nothing would hold the
    // run to it, so the run is refused, like a refusal by the hook itself.
    let runCostCeilingUSD: number | undefined;
    try {
      admission.current = await fireAdmissionHooks(this.engine.getHooks(), preRunContext.runId, preRunContext);
      this._admissionsHeld++;
      const ceilingCents = admission.current.maxCostCents;
      if (ceilingCents !== undefined) {
        if (!(ceilingCents > 0)) throw new RunAdmissionRefusedError(RUN_CEILING_NOTHING_FREE);
        if (this.agent.hasCostGuard?.() !== true) throw new Error(RUN_CEILING_WITHOUT_GUARD[noticeLanguage(this.engine.config.language)]);
        runCostCeilingUSD = ceilingCents / 100;
        if (runOptions?.internal !== true) this._lastRunHookCeilingUSD = runCostCeilingUSD;
      }
    } catch (err: unknown) {
      // Refused within the balance (a hook's refusal, or a bound with nothing in it): one sentence,
      // the same for both, and a reason code the chat shows in the owner's language.
      const holdExhausted = err instanceof RunAdmissionRefusedError;
      const reason = holdExhausted ? RUN_CEILING_NOTHING_FREE : err instanceof Error ? err.message : String(err);
      // An internal (compaction) run blocked by a tenant/budget hook: do NOT
      // emit a user-facing `run_blocked` warning (no user turn was blocked)
      // and do NOT return the block string (compaction would inject it as an
      // authoritative summary and wipe the thread). Throw so compact() keeps
      // the history and simply retries next turn.
      if (runOptions?.internal === true) throw new InternalRunBlockedError(`Run blocked: ${reason}`);
      // Surface the block as a `warning` SSE event so the web-UI shows a
      // distinct, localized banner/toast instead of letting the reason
      // string slip through as a `done.result` that the chat used to
      // render as total silence (2026-05-29, first-session
      // fail-closed credit check). The returned string is still the
      // single source for non-SSE callers (CLI) and the `done.result`
      // inline render fallback. `warning` (not `error`) keeps the failed
      // user turn intact — the block is transient (credit re-syncs).
      await this.onStream?.({
        type: 'warning', code: 'run_blocked', detail: reason, agent: this.agent?.name ?? 'lynox',
        ...(holdExhausted ? { reason: RUN_BLOCKED_HOLD_EXHAUSTED } : {}),
      });
      // Kept under the note the live chat shows for it: a run with nothing of the budget free is
      // a hold_exhausted note there, so a reload shows that note, not the plain block note.
      if (runOptions?.triggerOrigin === undefined && persistRefusedTurn(threadStore, this.sessionId, task, reason, holdExhausted ? RUN_BLOCKED_HOLD_EXHAUSTED : 'run_blocked', undefined, runClientKey)) {
        this._titleBlockedThread(threadStore, taskText);
      }
      this._lastRunNotice = 'run_blocked';
      this._lastRunHoldExhausted = holdExhausted;
      // Nothing free within the balance: the sentence is English (the chat shows its own note for
      // the code), so the prefix stays English with it rather than mixing two languages.
      return `${RUN_BLOCKED_PREFIX[holdExhausted ? 'en' : noticeLanguage(this.engine.config.language)]}${reason}`;
    }

    // Content policy: check user input for malware/exploit/phishing intent BEFORE sending to LLM
    // Skip for multimodal content — input guard operates on text only
    if (!isMultimodal) {
      const { checkInput } = await import('./input-guard.js');
      const inputCheck = checkInput(task, this.agentOverrides.autonomy);
      if (inputCheck.action === 'block') {
        // Read by the person, in the instance's language, as the flagged refusals are.
        const msg = contentBlockRefusal(noticeLanguage(this.engine.config.language), inputCheck.reason);
        if (runOptions?.internal === true) throw new InternalRunBlockedError(msg);
        persistRefusedTurn(threadStore, this.sessionId, task, msg, CONTENT_REFUSED_NOTE, undefined, runClientKey);
        this._lastRunNotice = CONTENT_REFUSED_NOTE;
        return msg;
      }
      if (inputCheck.action === 'flag' && this.agent.promptUser) {
        // A question to the person who sent the message: in the language of their page.
        const language = this._runPageLanguage ?? noticeLanguage(this.engine.config.language);
        let answer: string;
        try {
          answer = await this.agent.promptUser(
            CONTENT_FLAG_DIALOG[language].question(contentFlagFound(language, inputCheck.reason)),
            consentOptions('guard'),
            // Before this run's language is on the agent (below): the card says which it is in.
            consentMeta('guard', { consentLanguage: language }),
          );
        } catch (err: unknown) {
          // A prompt path that cannot reach anyone (an HTTP engine without its prompt store)
          // throws "needs input". Nobody allowed the request, so it is refused like a block —
          // before the run starts, which is why it is answered here and not left to the run's
          // failure handling.
          if (!isInputRequired(err)) throw err;
          const msg = contentFlagRefusal(language, 'nobody', inputCheck.reason);
          if (runOptions?.internal === true) throw new InternalRunBlockedError(msg);
          persistRefusedTurn(threadStore, this.sessionId, task, msg, CONTENT_REFUSED_NOTE, undefined, runClientKey);
          this._lastRunNotice = CONTENT_REFUSED_NOTE;
          return msg;
        }
        const outcome = decideConsent('guard', answer);
        if (outcome !== 'allow') {
          // The run's result, read by the person in the instance's language: the run ends here,
          // before the model is called. The message and this sentence are kept as display-only
          // rows, so a reload shows both and the model never reads either.
          const why = outcome === 'unrecognised' ? 'unrecognised' : outcome === 'dismissed' ? 'unanswered' : 'declined';
          const msg = contentFlagRefusal(language, why, inputCheck.reason);
          if (runOptions?.internal === true) throw new InternalRunBlockedError(msg);
          persistRefusedTurn(threadStore, this.sessionId, task, msg, CONTENT_REFUSED_NOTE, undefined, runClientKey);
          this._lastRunNotice = CONTENT_REFUSED_NOTE;
          return msg;
        }
      }
    }

    // Apply pending step hint from previous ask_user selection
    const toolCtx = this.getToolContext();
    const pendingHint = toolCtx.pendingStepHint;
    if (pendingHint) {
      toolCtx.pendingStepHint = null;
      // A StepHint tunes the next step's thinking/effort only — it deliberately
      // carries NO model tier. The agent never drives the main-session tier;
      // only the user does (composer picker / thread re-pick). See D23.
      if (pendingHint.effort) {
        this._effort = pendingHint.effort;
      }
      if (pendingHint.thinking) {
        // Map the legacy `'enabled'` hint to adaptive: the manual
        // `{type:'enabled', budget_tokens}` shape 400s on Sonnet 5 / Opus 4.7+
        // (Anthropic removed manual extended thinking in the 4.7/5 generation),
        // and adaptive is the recommended mode on 4.6 too — safe across the fleet.
        this._thinking = pendingHint.thinking === 'disabled'
          ? { type: 'disabled' }
          : { type: 'adaptive' };
      }
    }

    // The main agent always runs on the configured tier (engine.config.model,
    // Sonnet by default). There is no per-turn auto-downgrade: classifying a
    // task by its input text alone is blind to conversation context and to how
    // tool-heavy the turn becomes — a short follow-up in a research thread
    // ("gemini und search") would wrongly run multi-step web research on Haiku.
    // Tier selection belongs in explicit config (default_tier / model profiles
    // / setModel), not a heuristic.

    // Per-run model-TIER override (e.g. the compaction summarizer running on
    // `compaction_model`/`fast` instead of this session's configured tier) —
    // distinct from the no-heuristic-downgrade invariant above: this is an
    // explicit, caller-requested override for ONE run, not input-based
    // classification. Applied BEFORE the effort/thinking overrides below so
    // those setters (if a caller ever combines both) land on the rebuilt
    // agent, not one about to be discarded. Effort/thinking restore via plain
    // Agent setters because those are mutable Agent fields; the model id is
    // baked into a `readonly` Agent field at construction (agent.ts), so
    // honoring the override — and restoring the session's real tier afterward
    // — both require a scoped `_recreateAgent()` round-trip (byte-identical
    // message-history preserve, same mechanism `setModel` uses).
    // Restored in the `finally` below so the override never outlives this run.
    let restoreModelTierTo: ModelTier | null = null;
    if (runOptions?.modelTier !== undefined) {
      // Resolve through the same chokepoint `setModel` and the ctor opts.model
      // clamp use, so an operator-set compaction_model above the tenant's
      // max_tier cost ceiling is still clamped (would otherwise bypass the cap).
      // Fresh config (engine.getUserConfig), not the stale toolCtx.userConfig —
      // same reload-staleness reason as the pendingHint clamp above.
      const uc = this.engine.getUserConfig();
      const overrideTier = resolveRunModel({
        requested: runOptions.modelTier,
        defaultTier: runOptions.modelTier,
        accountTier: uc.account_tier,
        maxTier: uc.max_tier,
        blockedModelIds: uc.blocked_model_ids,
        provider: uc.provider ?? 'anthropic',
      }).tier;
      if (overrideTier !== this._model) {
        restoreModelTierTo = this._model;
        this._model = overrideTier;
        this._runTierOverride = true;
        try {
          this._recreateAgent();
        } catch (err) {
          // The swap runs BEFORE the main try/finally that restores the tier, so
          // a throw here would otherwise strand the live session on the cheap
          // compaction tier. Reset the tier field so "a failed compaction never
          // strands the session on fast" holds unconditionally. this.agent stays
          // the pre-swap agent (a failed _createAgent never reassigned it), so
          // resetting _model alone keeps state consistent — no second recreate.
          this._model = restoreModelTierTo;
          this._runTierOverride = false;
          restoreModelTierTo = null;
          throw err;
        }
      }
    }

    // Apply per-run overrides via agent setters (never mutate session state)
    const hasRunOverrides = runOptions?.effort !== undefined || runOptions?.thinking !== undefined;
    if (hasRunOverrides && this.agent) {
      if (runOptions?.effort !== undefined) this.agent.setEffort(runOptions.effort);
      if (runOptions?.thinking !== undefined) this.agent.setThinking(runOptions.thinking);
    }

    // Stash the eager-persist checkpoint hook for this run (cleared in finally).
    this._onPersistCheckpoint = runOptions?.onPersistCheckpoint ?? null;

    // Provider-agnostic routing: capture the full per-tier snapshot so the run
    // record attributes the provider the tier ACTUALLY resolved to (e.g. a
    // hybrid `balanced→Mistral` slot → provider 'mistral'), not the base.
    const runBaseProvider = getActiveProvider();
    const runModel = this._resolveModel(this._model, runBaseProvider);
    const runSnap = runModel.tierSnap;
    const model = runModel.modelId;
    const startTime = Date.now();
    this.runToolCallSeq = 0;
    this._foreignRunSeq.clear();
    this._userWaitMs = 0;
    this._runToolNames.clear();
    this._retrievedMemoryIds = [];

    // Capture the ThreadStore message count BEFORE the run starts so the
    // end-of-run "is this the first run?" check survives eager-persist
    // (without this, eager checkpoints during the run inflate existingCount
    // and the first-run title generation never fires).
    const startMessageCount = this.engine.getThreadStore()?.getMessageCount(this.sessionId) ?? 0;
    // "First run" for the title counts only the rows the model reads. A refused message or a
    // failed turn leaves display-only rows behind; counted, they made the next accepted turn
    // look like a later one, and the thread kept no title.
    const startApiMessageCount = this.engine.getThreadStore()?.getApiMessageCount(this.sessionId) ?? 0;

    // Compute prompt hash from the system prompt the agent uses
    let basePrompt = this._systemPrompt ?? SYSTEM_PROMPT;
    basePrompt += languageOverrideSuffix(this.engine.config.language);
    const mirrorBulkOn = this.engine.getBulkLedger() !== null;
    const mirrorPlanLocked = this.agent?.bulkPlanModelLocked === true;
    basePrompt += shopifyPresetSuffix(shopifyExchangeSwitchOn(), mirrorPlanLocked, mirrorBulkOn, keepsStoreData(this.engine));
    basePrompt += bulkRunsPromptSuffix(mirrorBulkOn, mirrorPlanLocked);
    // Mirror the prompt-assembly that _createAgent uses so the hash and the
    // recorded snapshot reflect what the Agent actually sees (Fix C, v1.5.2).
    // Both the tier map and the identity provider come from the SAME helpers
    // `_createAgent` calls, so the hybrid-slot case can no longer diverge here.
    // This mirror still APPROXIMATES _createAgent — it reproduces the
    // durable-substrate suffix and identity context, but not every other
    // suffix delta.
    const runIdentityContext = this._identityContext(runSnap, runBaseProvider, model);
    // DK.1: _createAgent appends this suffix to basePrompt when the substrate is on; mirror it
    // so a durable-on run's snapshot/hash isn't silently divergent from the real agent prompt.
    const snapshotBase = this.engine.getUserConfig().durable_memory_enabled === true
      ? basePrompt + DURABLE_MEMORY_PROMPT_SUFFIX
      : basePrompt;
    const effectivePrompt = (this.agentOverrides.systemPromptSuffix
      ? snapshotBase + this.agentOverrides.systemPromptSuffix
      : snapshotBase) + runIdentityContext + this._proactiveDeepSuffix(runBaseProvider) + currentDateContext();
    // A locked turn is sent the prompt with its owner-only parts swapped (`Agent`):
    // the hash records that one, the one actually sent.
    const sentPrompt = turnIsLocked(this._principal) ? lockedTurnPrompt(effectivePrompt) : effectivePrompt;
    const promptHash = hashPrompt(sentPrompt);

    // Record run start
    const runHistory = this.engine.getRunHistory();
    // A keyed turn whose run record could not be written. Thrown inside the run's try below, the
    // way `readOutsideUnrecorded` is: a throw here would skip the `finally` that undoes this
    // run's overrides, and the failure path that keeps the message for a reload. Without a key
    // the record stays best-effort, as it always was.
    let runUnrecorded: RunUnrecordedError | undefined;
    if (runHistory) {
      try {
        this.currentRunId = runHistory.insertRun({
          sessionId: this.sessionId,
          taskText,
          modelTier: this._model,
          modelId: model,
          // Same pair as `model`: a profiled run names the provider its agent is wired
          // to, not the tier slot's — otherwise the record pairs the profile's model
          // with a provider that never served it.
          provider: runModel.provider,
          promptHash,
          contextId: context?.id ?? '',
          ...(this._tenantId ? { tenantId: this._tenantId } : {}),
          ...(runOptions?.triggerOrigin ? { triggerOrigin: runOptions.triggerOrigin } : {}),
          // Only the turn's own run: an internal run has no key, and a child run writes its row
          // elsewhere (spawn), so it never carries one.
          ...(runClientKey !== undefined ? { clientKey: runClientKey, clientAuthor: this._runAuthor ?? undefined } : {}),
        });
      } catch (err) {
        this.currentRunId = null;
        if (runClientKey !== undefined) runUnrecorded = new RunUnrecordedError(err);
      }
      // Apart from the run's record: a snapshot that fails leaves the run recorded and running,
      // where before it took the run's id with it and left its row `running` for good.
      if (this.currentRunId !== null) {
        try {
          // Snapshot prompt if this hash is new
          runHistory.insertPromptSnapshot(promptHash, 'default', sentPrompt);
        } catch {
          // Best-effort, as before.
        }
      }
    }

    // The run's group, settled before anything below can report: the caller's id (a document
    // archived with this turn), else this run's id, else a fresh one, so a run always has one.
    // An internal run keeps the group of the run that started it; one started outside any run
    // (a manual compaction) has none. Held in a local for the two reports below, so a second
    // run on this session cannot change what this one reports.
    const runGroup = settleRunGroup(runOptions?.runGroupId ?? this.currentRunId ?? randomUUID());
    // The chip call after a user run reports in that run's group (`followUpsAfterRun`), and its
    // cost goes onto that run's row.
    if (runOptions?.internal !== true) { this._lastRunGroup = runGroup; this._lastRunId = this.currentRunId; }

    // Thread run ID and session ID to agent so spawn tool and memory extraction can use them
    this.agent.currentRunId = this.currentRunId ?? undefined;
    this.agent.currentThreadId = this.sessionId;
    // Same reason as `currentRunId` below/above: set HERE rather than at agent
    // construction, so an agent rebuilt mid-session (`_recreateAgent`, e.g. on a
    // model switch) does not silently stop recording its tool calls.
    this.agent.recordToolCall = this._toolCallRecorder ?? undefined;
    // Wave 1.2 replay (c): mark an internal (compaction summary) run so its end-of-run
    // extraction abstains — the summary is machinery, not user knowledge. Threaded HERE,
    // after every `_recreateAgent` above, so a rebuilt agent still carries it (mirrors
    // currentRunId); reset in the finally.
    this.agent.isInternalRun = runOptions?.internal === true;
    // The lock this run runs under. Set on the agent that will SEND, whichever it is: the
    // session keeps its agent across runs and rebuilds it only when the registry, the
    // config or the tier moved, so an agent built during an owner's run is the one a
    // mandate's run reuses. `_createAgent` also builds every new agent with it, which is
    // what carries it across a rebuild in the middle of this run.
    this.agent.principal = this._principal;
    // The first turn's briefing, on the agent that will send, for the same reason: the task
    // overview in it was built for one person, and a turn of anyone else gets the rest of it only.
    if (!this._briefingConsumed && this.briefingTaskFor !== undefined) this.agent.setBriefing?.(this._turnBriefing());
    // Who this run's writes are recorded as, on the agent that will send, for the same reason.
    this.agent.writeAuthor = this._runAuthor;
    // Which targets this run counts as owner-known, and where one that is not comes from.
    this.agent.ownerKnown = this._runOwnerKnown();
    this.agent.sendOrigin = this._runSendOrigin;
    this.agent.confirmedReadHosts = this._runConfirmedReadHosts;
    // The language of this run's questions to a person, on the agent that will send.
    this.agent.runLanguage = this._runPageLanguage;

    const usageBefore = { ...this.usage };
    this._floorUsageMark = null;

    // Knowledge Graph retrieval
    // Skip for multimodal — KG retrieval operates on text queries only.
    // Skip for short clarifications (1-2 words, ≤ 20 chars) — a follow-up
    // like "bexio" or "yes please" has no semantic specificity, so top-K
    // retrieval surfaces whatever has the weakest match in memory
    // (typically stale status/learnings) and the LLM anchors to that.
    // The 2026-04-21 drift incident was exactly this cascade. Prior-turn
    // context stays visible to the LLM via conversation history; no extra
    // grounding is needed for a clarification.
    const knowledgeLayer = this.engine.getKnowledgeLayer();
    if (this.engine.getUserConfig().durable_memory_enabled === true) {
      // DK.1 (D-5): default-injection DIES. Instead of per-turn top-K `knowledgeLayer.retrieve`,
      // the always-loaded blocks (profile + playbook + the per-turn DERIVED focus) render on the
      // ephemeral uncached tail via `setMemoryBlocks`; on-demand retrieval is the `recall` tool.
      // Cheap + stable, so no short-input/multimodal skip — the blocks always ground the turn
      // (the derived focus just returns nothing when no known subject is named). `feedbackOnRetrieval`
      // below is naturally inert here: `_retrievedMemoryIds` stays empty (H11).
      const knowledgeStore = this.engine.getKnowledgeStore();
      if (knowledgeStore) {
        try {
          const threadAnchorSubjectId =
            this.engine.getUserConfig().subject_graph_enabled === true
              ? (threadStore?.getThread(this.sessionId)?.primary_subject_id ?? null)
              : null;
          const turnText = typeof task === 'string' ? task : '';
          this.agent.setMemoryBlocks(knowledgeStore.renderBlocks({ turnText, threadAnchorSubjectId }));
        } catch {
          this.agent.setMemoryBlocks(undefined);
        }
      }
    } else {
      const { isShortClarification } = await import('./short-input-heuristic.js');
      const skipShortInputRetrieval = typeof task === 'string' && isShortClarification(task);
      // A turn that will not run (its record failed) spends nothing: retrieval can call a model.
      if (knowledgeLayer && !isMultimodal && !skipShortInputRetrieval && runUnrecorded === undefined) {
        try {
          // Context-Hierarchy Scoping (Slice C): thread the active thread's anchor
          // subject into retrieval so recall weights the project→customer hierarchy.
          // Read only when the subject graph is on (an indexed PK lookup on the flag-off
          // hot path is avoided); a null anchor / stale anchor degrades to flat scoping.
          const threadAnchorSubjectId =
            this.engine.getUserConfig().subject_graph_enabled === true
              ? (threadStore?.getThread(this.sessionId)?.primary_subject_id ?? null)
              : null;
          const result = await knowledgeLayer.retrieve(task, this.engine.getActiveScopes(), {
            topK: 8,
            threshold: 0.55,
            // Not for a run with a bound of its own: the HyDE call is spent before the run's guard
            // is reset for the run, so no ceiling of the run could count it. Retrieval runs on the
            // question alone then.
            useHyDE: runCostCeilingUSD === undefined,
            useGraphExpansion: true,
            threadAnchorSubjectId,
            // Wave 0 shadow mode records this (plaintext) to correlate the admission
            // distribution by conversation; only read when retrieval_shadow_log is on.
            threadId: this.sessionId,
          });
          this._retrievedMemoryIds = result.memories.map(m => m.id);
          // Whether the turn holds a memory stored from outside content is read off the memories
          // the text still holds once it fits, with the tier it shows them under: one the
          // formatting drops never reaches the model, and one it keeps does. The entity names of
          // the knowledge graph stay in the text whatever is dropped and carry no tier, so beside
          // any retrieved memory from outside content they count as coming from it.
          const { text, shown, showsGraph } = knowledgeLayer.formatRetrievalContextShown(result);
          const fromOutside = (m: { sourceType?: Parameters<typeof shownProvenanceKind>[0] }): boolean =>
            shownProvenanceKind(m.sourceType) === 'external_unverified';
          this.agent.setKnowledgeContext(text, {
            holdsUntrusted: shown.some(fromOutside) || (showsGraph && result.memories.some(fromOutside)),
          });
        } catch {
          this.agent.setKnowledgeContext('');
        }
      } else {
        // Clear any prior turn's retrieved context so stale memory can't bleed forward as
        // still-relevant grounding: a short clarification, a turn with an upload, or no layer.
        this.agent.setKnowledgeContext('');
      }
    }

    // Per-turn precise time, outside the hour-truncated cached system prompt so
    // the model gets wallclock-accuracy without breaking Anthropic's prompt
    // cache. Computed once so the durable persist below and the agent buffer
    // carry byte-identical user content (keeps the count-based eager-persist
    // delta aligned — no duplicate row).
    const writtenIn = this._writtenIn(task, runOptions);
    // The marker also says when the chat has read a store, so the model knows before it offers a change
    // (`containedMarkerClause`).
    const userContent = withCurrentTimePrefix(task, this._userTimezone ?? undefined, writtenIn, chatIsContained(this.agent));
    // The chip recovery names the same language as the marker, on the agent that will send.
    this.agent.writtenIn = writtenIn;

    // Seq floor for this run's footprint — captured BEFORE the durable persist
    // so the failed-turn catch flips exactly the rows this run created.
    const runStartSeq = threadStore?.getNextSeq(this.sessionId) ?? startMessageCount;

    // DURABLE USER TURN: persist the user message synchronously, before the
    // model runs. Eager-persist only checkpoints AFTER the first assistant
    // reply, so an abort/disconnect/process-restart before that first
    // checkpoint (stale-run takeover, navigate-away, queued send) used to lose
    // the user turn entirely while later assistant replies survived — the
    // continued-session prompts that vanished on reload (2026-06-04,
    // lynox Marktanalyse). Idempotent with eager-persist: the count-based
    // delta slice sees this row already on disk and skips it. Skipped for
    // internal runs (compaction summary) so a system prompt never shows as a
    // user message.
    let userTurnPrePersisted = false;
    let readOutsideUnrecorded: ReadOutsideUnrecordedError | undefined;
    // A turn that carries outside content itself (an upload) arms the thread's record of outside
    // reads, which is written with the turn or the turn is not written (`ConversationLatch`).
    if (runOptions?.internal !== true && userContentHoldsMarker(userContent)) this._latch().set();
    if (threadStore && runOptions?.internal !== true) {
      try {
        const totalBefore = threadStore.getMessageCount(this.sessionId);
        threadStore.appendMessages(
          this.sessionId,
          [{ role: 'user', content: userContent as BetaMessageParam['content'] }],
          runStartSeq,
          { message_count: totalBefore + 1 },
          this._runAuthor ?? undefined,
          runOptions?.typedText,
          runClientKey,
        );
        userTurnPrePersisted = true;
      } catch (err) {
        // Fire-and-forget — eager-persist still covers the happy path; never
        // block the run on a persistence hiccup. Except the record of outside reads: a turn that
        // carries a read is not stored without it, and does not run (`ReadOutsideUnrecordedError`).
        if (err instanceof ReadOutsideUnrecordedError) readOutsideUnrecorded = err;
      }
    }

    // PRD customer-granted-operator-access B6: the owner's turn in a thread a mandate's turns are
    // in is tainted before the model hears it. The helper's messages are user turns there with no
    // mark, so the history scan finds nothing; without this, a helper's text the model follows
    // would be written as the owner's trusted memory. Here, after every rebuild of this run's
    // prologue: later rebuilds and compactions carry the latch on (`restoreConversationTaint`).
    // Only the owner's turn: a mandate's own turns are bounded by its tool lock, not by this.
    if (this._principal.kind === 'owner' && (this._foreignRunHere || threadHoldsForeignTurns(threadStore, this.sessionId))) {
      this.agent.restoreConversationTaint();
      // A target the owner did not name here may come from the helper's turns.
      const helper = helperOfThread(threadStore, this.sessionId);
      // Kept on the session for the run, so an agent rebuilt mid-run (a model switch, a compaction)
      // gets it too (`_createAgent`).
      if (this._runSendOrigin === undefined && helper !== undefined) {
        this._runSendOrigin = { kind: 'helperThread', helper };
        this.agent.sendOrigin = this._runSendOrigin;
      }
    }

    // ⛔ CAPTURED BEFORE THE SEND, and the stop is read off THIS object rather than
    // off `this.agent` afterwards.
    //
    // ⚠ Only the STOP read needs this. Sending through `runAgent` instead of `this.agent`
    // is equivalent — measured as a surviving mutant, and it is: the swap below happens
    // inside the send, so the two are the same object at the call. It stays for the
    // reader, not as a fix. `this.agent` is a mutable field and `run()`'s own
    // prologue replaces it from three places; worse, the auto-compaction this method
    // kicks off below is fire-and-forget and can reach `_recreateAgent()` before the
    // caller reads anything (`_autoCompactIfNeeded` → `compact` → nested `run`, whose
    // prologue rebuilds the agent on a registry, config or tier change). So a caller that reads `getAgent().getLastStop()`
    // after awaiting this method can get a brand-new Agent whose stop is `null`.
    const runAgent = this.agent;
    if (runOptions?.internal !== true) this._lastRunStop = null;
    // Whether the agent got the turn: a stop before the send leaves the question
    // outside its history, and the catch hands it over (`keepUnsentQuestion`).
    let sentToAgent = false;
    try {
      // Stopped before the agent could hear it: ends the turn as a stop, before the provider,
      // through the same recording as a stop the agent heard.
      if (runOptions?.internal !== true && this._stopBeforeSend) throw new RunAbortedError();
      if (readOutsideUnrecorded !== undefined) throw readOutsideUnrecorded;
      if (runUnrecorded !== undefined) throw runUnrecorded;
      sentToAgent = true;
      const result = await runAgent.send(
        userContent,
        {
          suppressTools: runOptions?.noTools === true,
          // Tell the agent its first pushed user message is already on disk, so
          // the identity-based eager-persist delta won't write it a second time.
          userMessagePrePersisted: userTurnPrePersisted,
          ...(runClientKey !== undefined ? { clientKey: runClientKey } : {}),
          ...(runCostCeilingUSD !== undefined ? { runCostCeilingUSD } : {}),
        },
      );
      // Why and how THIS run ended, kept where the caller can still reach it. The
      // internal (compaction) run is excluded: it is a different turn against a
      // different agent, and letting it write here would hand the caller the
      // summarizer's stop instead of its own.
      // `?.()` on the METHOD, not just on the object — the same rule this file already
      // states for the helper-cost read, and for the same measured reason: several suites
      // and the pipeline path hand `Session` a PARTIAL agent double, and `agent?.m()`
      // guards only a missing agent. Unguarded, this line throws inside the result path,
      // where a throw is recorded as the run's own failure.
      if (runOptions?.internal !== true) this._lastRunStop = runAgent.getLastStop?.() ?? null;

      // Clear briefing after first turn — it's one-time context (run history, file diffs, advisor)
      if (!this._briefingConsumed && (this.briefing || this.secretsBriefing)) {
        this._briefingConsumed = true;
        this.agent.setBriefing(undefined);
        this.agent.setSecretsBriefing?.(undefined);
      }

      const durationMs = Date.now() - startTime;
      const tokensIn = this.usage.input_tokens - usageBefore.input_tokens;
      const tokensOut = this.usage.output_tokens - usageBefore.output_tokens;
      const cacheRead = this.usage.cache_read_input_tokens - usageBefore.cache_read_input_tokens;
      const cacheWrite = this.usage.cache_creation_input_tokens - usageBefore.cache_creation_input_tokens;
      const costUsd = this._runCostUsd(model, usageBefore);

      // In-run helper calls (the follow-up-chip recovery) spend on the pool key without
      // producing tokens in `this.usage`, so the deltas above cannot see them. Aborted helper
      // calls and a main-model call ended mid-stream (by the stream guard, or by a stop of the
      // run after the provider answered) add an estimate here too (and an upper bound to the
      // cost caps); those reach no tenant debit at all.
      //
      // ⚠ This is a DISPLAY term and must never reach `onAfterRun`. `costUsd` above is the
      // value the managed hook DEBITS, and a helper call that finished already debited itself
      // through its own `reportMeteredCost` call (`metered-request.ts`, `debitInRunHelperCost`)
      // under a fresh run id. `managed-hook.ts` dedups per run id, so adding the same dollars
      // to `costUsd` bills the tenant twice — which a first version of this did, on the belief that the
      // CP figure was the one missing them. It was the other way round: the CP was right and
      // the numbers the CUSTOMER reads were short.
      //
      // Dollars rather than tokens: the helper is priced on the FAST model, and folding its
      // tokens into this run's counts would re-price them at the run's own `pricePerM`.
      // `?.()` on the METHOD, not just on `agent`: several tests and the pipeline path put a
      // partial double there, and `agent?.m()` guards only a missing agent. (The accounting itself is
      // pinned by `engine-session.test.ts` H2b/H2c, in both directions and on both paths.)
      const displayCostUsd = costUsd + (this.agent?.getHelperCostUsd?.() ?? 0);

      // What this run's sub-agents spent, if it delegated. Read from RunHistory
      // rather than tracked in memory: the children are already rows there,
      // written before `spawn_agent` returns (the parent blocks on them), so by
      // this line the figure is complete. Best-effort — a cost line must never
      // be the reason a turn fails.
      let spawnCostUsd = 0;
      let apiCalls: ReturnType<RunHistory['getApiCallsOfRun']> | undefined;
      if (runHistory && this.currentRunId) {
        try { spawnCostUsd = runHistory.getDescendantCostUsd(this.currentRunId); }
        catch { spawnCostUsd = 0; }
        try { apiCalls = runHistory.getApiCallsOfRun(this.currentRunId); }
        catch { apiCalls = undefined; }
      }

      // Snapshot this run's usage in the UI footer's convention (tokensIn =
      // base input + both cache buckets). Stashed for getLastRunUsage() so the
      // HTTP API can echo it in the `done` event — a fallback that renders the
      // per-message footer even when the `turn_end` SSE frame is lost.
      // The model that served the answer: after a contained chat moved to its floor, that model,
      // not the tier's. Footer, run record and lifecycle hooks read it from here.
      const ran = this._ranModel(model);
      const runUsage: RunUsageSummary = {
        tokensIn: tokensIn + cacheRead + cacheWrite,
        tokensOut,
        cacheRead,
        cacheWrite,
        costUsd: displayCostUsd,
        model: ran.modelId,
        ...(spawnCostUsd > 0 ? { spawnCostUsd } : {}),
        ...(apiCalls !== undefined && apiCalls.calls > 0
          ? { apiCalls: apiCalls.calls, apiCostUsd: apiCalls.usd, apiCostEstimated: apiCalls.estimated, apiCallsUnpriced: apiCalls.unpriced }
          : {}),
        ...(this.currentRunId ? { runId: this.currentRunId } : {}),
        durationMs,
      };
      this._lastRunUsage = runUsage;

      if (runHistory && this.currentRunId) {
        // Debug-export Tier 2: stamp the carried-context composition (computed
        // once here, not per API call) so the cost basis rides the run. Its own
        // try: a snapshot that throws costs the composition, never the run's end.
        let compositionJson: string | undefined;
        try {
          const compositionSnap = this.agent?.snapshotComposition();
          if (compositionSnap) compositionJson = JSON.stringify(compositionSnap);
        } catch {
          // The composition is a debug aid; the run ends without it.
        }
        // The run's end and its spend, without the encrypted answer text. A run left `running`
        // reads as not finished: its chat key would run it, and pay for it, a second time.
        const ended = {
          tokensIn,
          tokensOut,
          tokensCacheRead: cacheRead,
          tokensCacheWrite: cacheWrite,
          costUsd: displayCostUsd,
          modelId: ran.modelId,
          modelTier: ran.tier,
          toolCallCount: this.runToolCallSeq,
          durationMs,
          userWaitMs: this._userWaitMs,
          stopReason: 'end_turn',
          status: 'completed' as const,
        };
        try {
          runHistory.updateRun(this.currentRunId, {
            responseText: result,
            ...ended,
            ...(compositionJson !== undefined ? { compositionJson } : {}),
          });
        } catch (fullErr: unknown) {
          // The full record failed (the answer text's encryption, the write): record the end and
          // the spend on their own, so the run is finished and its cost is kept.
          let endErr: unknown;
          let kept = false;
          try {
            runHistory.updateRun(this.currentRunId, ended);
            kept = true;
          } catch (e: unknown) {
            endErr = e;
          }
          // The log line must not misstate the run's end, nor leave this block: a throw here would
          // run the failure path for a run that finished.
          try {
            // An error's text goes to the log only through the egress rule: reduced for a contained thread.
            const reduce = errorTextReduced(this.getToolContext().containment, { threadId: this.sessionId });
            const fullMsg = errorText(fullErr, reduce);
            if (kept) {
              console.warn(`[lynox] run ${this.currentRunId}: its full record failed (${fullMsg}); its end and spend are kept without the answer text`);
            } else {
              console.warn(`[lynox] run ${this.currentRunId} finished but its end could not be recorded (${fullMsg}; ${errorText(endErr, reduce)}); it stays running${runClientKey !== undefined ? ', and a repeat of its chat key will run it again' : ''}`);
            }
          } catch {
            // Nothing to add: the run is finished and its answer still reaches the caller.
          }
        }
      }

      // Roll up run-level fields. After F-Eager-Persist, `_persistMessages`
      // has typically already appended every message + updated message_count
      // during the run, so `appendMessages` here is normally a no-op. We
      // still ALWAYS write the cost / token rollup (eager-persist doesn't
      // know token counts; those are only computed here at run-end) plus
      // the first-run title — both gated on the START count, not the now
      // (`startApiMessageCount === 0` = "the model had read nothing in this thread when this run began").
      if (threadStore && this.agent) {
        try {
          const agent = this.agent;
          // Delta computed by IDENTITY (agent persisted high-water-mark), not by
          // a disk-row count floor — the floor dropped post-compaction /
          // post-resume assistant turns (data-loss in long chats). New seqs
          // start at MAX(seq)+1 so they sort after the full on-disk history that
          // compaction keeps. See eager-persist.ts for the rationale.
          // CORE-5: an internal (compaction) run persists NO message rows (the eager
          // checkpoint already skipped them) — take the rollup-only branch so the
          // summarizer prompt/summary never become thread history, while the token/
          // cost rollup below still accounts for the compaction spend.
          const newMessages = agent.isInternalRun ? [] : agent.getUnpersistedTail();
          const totalCount = threadStore.getMessageCount(this.sessionId);
          // Per-thread cost/tokens = SUM over run_history for this session (the
          // single source of truth), NOT this run's cost. The column used to be
          // overwritten with the last run's cost each turn, so a multi-turn
          // thread under-reported its spend (2026-06-04). This run is
          // already recorded in run_history (updateRun above), so the sum
          // includes it; stamping it here self-heals historically-wrong rows.
          const threadTotals = runHistory ? runHistory.getThreadTotals(this.sessionId) : null;
          const rollupTokens = threadTotals
            ? threadTotals.tokens_in + threadTotals.tokens_out
            : this.usage.input_tokens + this.usage.output_tokens;
          const rollupCost = threadTotals ? threadTotals.cost_usd : displayCostUsd;
          if (newMessages.length > 0) {
            // Combined append + rollup in one transaction (P1). Seqs start at
            // MAX(seq)+1 (deletion-safe), message_count tracks total rows.
            appendDelta(threadStore, this.sessionId, newMessages, threadStore.getNextSeq(this.sessionId), {
              message_count: totalCount + newMessages.length,
              total_tokens: rollupTokens,
              total_cost_usd: rollupCost,
            }, agent.currentUserTurn?.()?.clientKey, agent.currentUserTurn?.()?.message);
            // Advance the identity mark so a back-to-back eager checkpoint (or
            // the next run) sees these rows as already durable.
            agent.markPersisted(newMessages.length);
          } else {
            // Eager already persisted — just stamp the cost/token rollup.
            threadStore.updateThread(this.sessionId, {
              total_tokens: rollupTokens,
              total_cost_usd: rollupCost,
            });
          }
          // An internal run (a summary in a session of its own) has no user words to title, and
          // its prompt is another thread's history: it would go to a second model call.
          // After a refused or failed first turn the thread is already listed, and the person may
          // have named it; that name stays. A thread with no rows before this run is titled as before.
          const namedAfterDisplayRows = startMessageCount > startApiMessageCount
            && (threadStore.getThread(this.sessionId)?.title ?? '') !== '';
          if (startApiMessageCount === 0 && !agent.isInternalRun && !namedAfterDisplayRows) {
            // Derive the title from the user's OWN words, not the engine framing:
            // a context-opened chat (💬 mail-reply / fix / workflow-edit) carries a
            // `[Loaded …]\n[/loaded-context]\n\n` preamble on its first message that
            // would otherwise surface as the nav title (a server-side leak the
            // web-ui strip can't reach). generateThreadTitle self-strips the
            // preamble; strip it for the LLM-title path too. Both are no-ops when
            // there is no preamble.
            // A chat on a loaded approval draft is titled by the engine alone ({@link firstThreadTitle}).
            const { title, llmUpgrade } = firstThreadTitle(taskText, {
              language: noticeLanguage(this.engine.config.language), at: new Date(), timeZone: this._userTimezone,
            });
            threadStore.updateThread(this.sessionId, { title });
            // Upgrade to an LLM-written title on the `fast` tier (a cheap inline
            // background consumer, like memory extraction). Async + best-effort:
            // never blocks the run, skipped in private mode, and never clobbers a
            // manual rename (the method re-checks the title before writing).
            if (llmUpgrade && taskText !== '[image]' && threadStore.getThread(this.sessionId)?.skip_extraction !== 1) {
              void this._generateLLMTitle(llmTitleSource(taskText), title);
            }
          }
          // Stamp this run's token/cost totals onto its final assistant
          // message so the per-message footer survives a thread resume. Skip for an
          // internal run — it persisted no message to stamp, so this would clobber
          // the last real message's footer with the compaction run's usage.
          if (!agent.isInternalRun) threadStore.setMessageUsage(this.sessionId, JSON.stringify(runUsage));

          // A cap stopped the loop while tool calls were still pending, and the
          // reason has to reach the THREAD, not only the run record.
          //
          // `_finishOnCap` puts the explanation on the value `send()` RETURNS.
          // Nothing persists that: the assistant turns were already written per
          // iteration by the eager checkpoint, so the thread keeps every
          // repetition and loses the sentence that explains them. Measured on a
          // prod export 2026-09-24 — twenty identical turns, the marker in the
          // run record, in zero of the 213 message rows. The reporter saw the
          // repetitions and no reason, which is the whole complaint.
          //
          // A display note is the shape the error paths already use
          // (persistFailedTurnDisplay). display_only matters twice: it renders
          // as a banner, and it never re-enters API context — so the model is
          // not taught to narrate its own caps back at the user.
          // Order against setMessageUsage is NOT load-bearing, and an earlier
          // revision of this comment claimed it was: that UPDATE selects
          // `display_only = 0` (thread-store.ts), so it cannot land on a banner
          // whichever way round the two run. What the banner does need is the
          // message_count bump, because appendDisplayNotes does not do it.
          const capNote = capStopNote(agent.getLastStop(), { isInternalRun: agent.isInternalRun });
          if (capNote !== null) {
            const { code, detail } = capNote;
            const before = threadStore.getMessageCount(this.sessionId);
            threadStore.appendDisplayNotes(
              this.sessionId,
              [{ role: 'assistant', content: buildDisplayNoteContent(code, detail) }],
              threadStore.getNextSeq(this.sessionId),
            );
            threadStore.updateThread(this.sessionId, { message_count: before + 1 });
          }
        } catch (err) {
          // Fire-and-forget, except a turn whose record of outside reads could not be written:
          // its messages were not stored, and it ends with the error.
          if (err instanceof ReadOutsideUnrecordedError) throw err;
        }
      }

      // Once per chat: the line that this chat works on Balanced although Fast is chosen
      // (`contained-tier-floor.ts`). Looked up in the thread, so a rebuilt agent, a new
      // session on the same thread or a failed turn does not show it twice or lose it.
      // Its own block: a failure in the rollup above must not lose the line.
      if (threadStore && (this.agent as { containedFloorRaised?: unknown } | null)?.containedFloorRaised === true && !this._floorNoteSeen) {
        try {
          this._floorNoteSeen = threadHasNote(threadStore, this.sessionId, CONTAINED_TIER_FLOOR_NOTE);
          if (!this._floorNoteSeen) {
            const before = threadStore.getMessageCount(this.sessionId);
            threadStore.appendDisplayNotes(
              this.sessionId,
              [{ role: 'assistant', content: buildDisplayNoteContent(CONTAINED_TIER_FLOOR_NOTE) }],
              threadStore.getNextSeq(this.sessionId),
            );
            threadStore.updateThread(this.sessionId, { message_count: before + 1 });
            this._floorNoteSeen = true;
            if (runOptions?.internal !== true) this._lastRunFloorNote = true;
          }
        } catch { /* fire-and-forget, as the notes above; the next run tries again */ }
      }

      // Auto-confirm retrieved memories on success
      if (knowledgeLayer && this._retrievedMemoryIds.length > 0) {
        try {
          knowledgeLayer.feedbackOnRetrieval(this._retrievedMemoryIds, 'useful');
        } catch { /* fire-and-forget */ }
      }

      // Fire orchestrator lifecycle hooks (for Pro extensions — includes tenant cost tracking)
      const runContext: RunContext = {
        runId: this.currentRunId!,
        contextId: context?.id ?? '',
        modelTier: ran.tier,
        durationMs,
        source: context?.source ?? 'cli',
        ...(this._tenantId ? { tenantId: this._tenantId } : {}),
        ...(runGroup !== null ? { runGroupId: runGroup } : {}),
      };
      for (const hook of this.engine.getHooks()) {
        if (hook.onAfterRun) {
          try {
            hook.onAfterRun(this.currentRunId!, costUsd, runContext);
          } catch (hookErr: unknown) {
            if (channels.costWarning.hasSubscribers) {
              channels.costWarning.publish({
                type: 'hook_error',
                hookError: hookErr instanceof Error ? hookErr.message : String(hookErr),
                runId: this.currentRunId,
                costUsd,
              });
            }
          }
        }
      }

      // Fire plugin onRunComplete hooks (fire-and-forget)
      const pluginManager = this.engine.getPluginManager();
      if (pluginManager) {
        void pluginManager.fireRunComplete(result);
      }

      // Trigger engine-level GC counter
      this.engine.incrementRunCount();

      // Auto-compact if context is filling up (soft compaction before hard truncation kicks in).
      // Track the fire-and-forget promise so the NEXT user turn serializes behind
      // it (see run() entry) — the compaction mutates session-shared state a
      // concurrent turn must not observe half-applied.
      if (!this._isCompacting) {
        this._compactionInFlight = this._autoCompactIfNeeded().finally(() => {
          this._compactionInFlight = null;
        });
        void this._compactionInFlight;
      }

      return result;
    } catch (err: unknown) {
      // An abort (user stop / 30-min wall-clock backstop / stale-run takeover)
      // now THROWS RunAbortedError from agent.send() instead of returning '' —
      // so it lands here in the failure path rather than being mis-stamped
      // `status:'completed'` with 0 tokens / NULL composition on the success
      // path. Record it distinctly as 'aborted' (not the scary 'failed') and
      // surface a calm interruption note instead of a provider-error banner.
      const isAbort = err instanceof RunAbortedError;
      const guardStop = loopGuardStopReason(err);
      // The note code and whether it is reported: a hard loop break and a continuation
      // loop each get their own calm note naming WHY, a question nobody could be asked
      // gets one naming the question (`classifyRunFailure`).
      const failure = classifyRunFailure(err);
      // Bugsink capture — structured error with tags
      if (failure.report) void import('./error-reporting.js').then(({ captureLynoxError, captureError: captureReportedError }) => {
        if (err instanceof LynoxError) {
          captureLynoxError(err);
        } else {
          captureReportedError(err);
        }
      }).catch(() => {});

      // Record the tokens this run actually spent BEFORE it failed/aborted.
      // Without this, an interrupted or errored run records cost 0, so its real
      // spend (the tokens were billed by the provider) silently drops out of the
      // thread + daily totals — under-reporting cost. With the resilience work
      // making interrupts common, this is a material gap (2026-06-05).
      // usageBefore/model are the same anchors the success path uses; partial
      // deltas are >= 0 (this.usage only grows). Computed OUTSIDE the persistence
      // try so it is also available to the debit-hook fire below even if the
      // local run-history write hiccups.
      const failedTokensIn = this.usage.input_tokens - usageBefore.input_tokens;
      const failedTokensOut = this.usage.output_tokens - usageBefore.output_tokens;
      const failedCacheRead = this.usage.cache_read_input_tokens - usageBefore.cache_read_input_tokens;
      const failedCacheWrite = this.usage.cache_creation_input_tokens - usageBefore.cache_creation_input_tokens;
      const failedCostUsd = this._runCostUsd(model, usageBefore);
      const failedRan = this._ranModel(model);

      if (runHistory && this.currentRunId) {
        // The run's end and its spend, without the error text. A run left `running` with no spend
        // undercounts the day's and the thread's cost, and a sweep at the next boot ends it as
        // failed without the spend.
        const failedEnd = {
          tokensIn: failedTokensIn,
          tokensOut: failedTokensOut,
          tokensCacheRead: failedCacheRead,
          tokensCacheWrite: failedCacheWrite,
          // Display, like the success path: the helper already debited itself, so this
          // number must include it while `onAfterRun` below must not.
          costUsd: failedCostUsd + helperCostOfRun(sentToAgent),
          modelId: failedRan.modelId,
          modelTier: failedRan.tier,
          // The tool calls this run made before it failed. The success path has
          // always stamped this; the failure path did not, so a failed run
          // reported 0 tools no matter how much work it had done. That reads as
          // "this run did nothing and still cost money" in exactly the place the
          // number matters most — a cost review looks at the priciest runs
          // first, and those are disproportionately the ones that failed. A real
          // case: a 28-minute run that made 60 http_request calls and died on
          // the per-run cost ceiling was recorded as 0 tool calls, and the first
          // reading of the day blamed a runaway loop rather than a ceiling that
          // cut off genuine work (a customer instance, 2026-08-10).
          //
          // This is now this run's OWN tool calls and nothing else. The
          // caveat that stood here — that the count came off a process-global
          // channel and so could include another session's or a child's calls
          // — was resolved by moving persistence to the injected sink: it
          // advances this counter only for calls carrying this run's id.
          toolCallCount: this.runToolCallSeq,
          durationMs: Date.now() - startTime,
          userWaitMs: this._userWaitMs,
          status: isAbort ? 'aborted' as const : 'failed' as const,
          // A loop guard's stop is an abort too; the reason tells it from a stop by the user.
          ...(guardStop !== null ? { stopReason: guardStop } : {}),
        };
        try {
          // Debug-export Tier 2: raw structured error detail (status/type/body/
          // cause) for failure-class triage. Masked for the user's KNOWN stored
          // secrets (a provider 401 body can echo the provisioned key) before it
          // is encrypted at rest. NO composition here: a failed turn rolls its
          // messages back before re-throwing, so a snapshot would pair the
          // rolled-back array with a prior call's occupancy — composition is
          // captured on the success path only.
          const secretStore = this.engine.getSecretStore();
          const errorDetail = extractErrorDetail(err);
          runHistory.updateRun(this.currentRunId, {
            responseText: getErrorMessage(err),
            ...failedEnd,
            errorText: secretStore ? secretStore.maskSecrets(errorDetail) : maskEngineEnvSecrets(errorDetail),
          });
        } catch (fullErr: unknown) {
          // The full record failed (the error text's encryption, the write): record the end and
          // the spend on their own, as the success path does.
          let endErr: unknown;
          let kept = false;
          try {
            runHistory.updateRun(this.currentRunId, failedEnd);
            kept = true;
          } catch (e: unknown) {
            endErr = e;
          }
          // The log line must not take the place of the run's own error, which is thrown below.
          try {
            // An error's text goes to the log only through the egress rule: reduced for a contained thread.
            const reduce = errorTextReduced(this.getToolContext().containment, { threadId: this.sessionId });
            const fullMsg = errorText(fullErr, reduce);
            if (kept) {
              console.warn(`[lynox] run ${this.currentRunId}: its full record failed (${fullMsg}); its end and spend are kept without the error text`);
            } else {
              console.warn(`[lynox] run ${this.currentRunId} ended ${failedEnd.status} but its end could not be recorded (${fullMsg}; ${errorText(endErr, reduce)}); it stays running`);
            }
          } catch {
            // Nothing to add: the run's own error still reaches the caller.
          }
        }
      }

      // Fire onAfterRun for the FAILED run too. The success path is the only
      // other place that fires it, and onAfterRun is where the managed hook
      // reports spend to the control plane for debit — so a run that consumed
      // tokens and then errored/interrupted was NEVER reported, and lynox
      // silently ate the provider cost (an attacker could drain the fleet budget
      // by forcing failures after burning tokens). Mirror the success-path loop
      // with the partial cost. Guarded so a hook error can never mask the
      // original `err`. onAfterRun only QUEUES here (no network), and the managed
      // hook skips costUsd<=0, so a crashed-before-any-token run is a no-op.
      // No double-debit: this fires with `this.currentRunId`, the SAME id the
      // success path would use. Whole-cent reports are deduped CP-side (debitUsage
      // is idempotent per run_id via the ledger unique index); sub-cent spend that
      // emits no report is deduped engine-side by the managed hook's accumulator
      // (it skips a run_id already accumulated) — so even the narrow window where
      // the success path fired onAfterRun and then threw before returning bills a
      // single debit either way.
      if (this.currentRunId) {
        // A provider billing/quota stop for this run's LLM call, if the agent
        // classified one before giving up. Carries to the managed hook via the
        // RunContext so the control plane learns the provider account is down —
        // the failure class that otherwise stays invisible (0-token failure, and
        // /api/health stays green).
        const providerFailure = this.agent?.getLastProviderFailure?.() ?? null;
        const failedRunContext: RunContext = {
          runId: this.currentRunId,
          contextId: context?.id ?? '',
          modelTier: failedRan.tier,
          durationMs: Date.now() - startTime,
          source: context?.source ?? 'cli',
          ...(this._tenantId ? { tenantId: this._tenantId } : {}),
          ...(providerFailure ? { failure: providerFailure } : {}),
          ...(runGroup !== null ? { runGroupId: runGroup } : {}),
        };
        for (const hook of this.engine.getHooks()) {
          if (hook.onAfterRun) {
            try {
              hook.onAfterRun(this.currentRunId, failedCostUsd, failedRunContext);
            } catch {
              // Never let a hook error mask the original failure.
            }
          }
        }
      }

      // Keep the per-thread cost/token rollup in sync after a failed/interrupted
      // run too — getThreadTotals now sums this run's partial spend, so stamp
      // the thread total (and self-heal historically-wrong rows). Mirrors the
      // success-path rollup; guarded so a persistence hiccup never masks `err`.
      if (threadStore && runHistory) {
        try {
          const threadTotals = runHistory.getThreadTotals(this.sessionId);
          threadStore.updateThread(this.sessionId, {
            total_tokens: threadTotals.tokens_in + threadTotals.tokens_out,
            total_cost_usd: threadTotals.cost_usd,
          });
        } catch {
          // Fire-and-forget
        }
      }

      // B-full: persist the failed turn as DISPLAY-ONLY so it survives reload
      // ("null Mitteilung" fix) WITHOUT lingering in the model's API context.
      // The agent already rolled its in-memory context back to before the
      // failed turn; here we (1) flip any rows this run eager-persisted to
      // display-only so the disk matches that rollback, (2) ensure the failed
      // user message survives in display history, and (3) append a structured,
      // localizable failure note. None of these re-enter the prompt because the
      // resume hydration filters display_only=1 (session-store.ts).
      // A stop keeps the run's completed prefix in the agent's context (run-stop.ts);
      // the disk keeps the same rows. A stop before the send hands the question to
      // the agent first, so both cases leave the same history.
      if (!sentToAgent && failure.noteCode === 'run_interrupted' && runOptions?.internal !== true) {
        runAgent?.keepUnsentQuestion?.(userContent as BetaMessageParam['content'], userTurnPrePersisted, runClientKey);
      }
      const keep = runOptions?.internal === true ? null : runAgent?.takeInterruptKeep?.() ?? null;
      persistFailedTurnDisplay({
        kept: keep === null || !runAgent ? undefined : {
          count: keep.count,
          before: keep.before,
          unpersisted: runAgent.getUnpersistedTail(),
          onPersisted: (n) => runAgent.markPersisted(n),
          keyOn: runAgent.currentUserTurn?.()?.message ?? null,
          clientKey: runAgent.currentUserTurn?.()?.clientKey,
        },
        // runStartSeq is the seq of this run's first row (the durably-persisted
        // user message). Flipping from here marks exactly this run's footprint
        // display-only — and won't double-add the user message (already on disk).
        threadStore,
        sessionId: this.sessionId,
        startSeq: runStartSeq,
        task,
        error: err,
        // An abort renders a calm "interrupted" note; a real error keeps the
        // provider-error banner + sanitized detail.
        noteCode: failure.noteCode,
        // An internal (compaction) run must NOT surface a visible note — the
        // success path skips persisting its messages entirely (_persistMessages +
        // the end-of-run append both no-op for an internal run), so mirror that
        // here or an aborted/errored compaction leaks its internal prompt into the
        // user's thread. Any rows a prior eager checkpoint wrote are flipped
        // display-only inside.
        internal: runOptions?.internal === true,
        clientKey: runClientKey,
      });

      throw err;
    } finally {
      // The run has stopped writing: its changeset now holds only what the review shows.
      runChangeset?.settle();
      this.currentRunId = null;
      this._onPersistCheckpoint = null;
      if (this.agent) {
        this.agent.currentRunId = undefined;
        this.agent.isInternalRun = false;
        // Restore per-run overrides to session defaults
        if (hasRunOverrides) {
          this.agent.setEffort(this._effort);
          this.agent.setThinking(this._thinking ?? { type: 'adaptive' });
        }
      }
      // Restore the live session's real tier after a `modelTier` override (see
      // above) — success or failure, so a thrown InternalRunBlockedError from a
      // blocked compaction summary can never strand the session on the cheap
      // tier. Runs even though `reset()`/`compact()` may rebuild messages again
      // right after: `this._model`/`this.agent.model` are session state, not
      // touched by `reset()`, so skipping this restore would leave every
      // subsequent turn running on `fast` until the next explicit setModel.
      if (restoreModelTierTo !== null) {
        this._model = restoreModelTierTo;
        this._runTierOverride = false;
        this._recreateAgent();
      }
    }
  }

  /** Track tool name used during current run (called from stream handler). */
  recordToolName(name: string): void {
    this._runToolNames.add(name);
  }

  private _getToolsUsed(): string[] {
    return [...this._runToolNames];
  }

  /**
   * End this session's work: its own agent, and the agents its chain created.
   *
   * ⛔ ONLY ITS OWN, and that is the fix. This used to call `abortSpawnedAgents()` and
   * `abortPipelineAgents()`, which iterated MODULE-LEVEL sets — so a stop in one thread
   * aborted another thread's fan-out and another background task's workflow steps, with
   * the victims' parents recording an abort nobody asked for. In the worker loop that
   * was worse than lost work: a trigger run recorded `failed` re-fires through the
   * backoff, so the collateral STARTED autonomous runs.
   *
   * The scope is carried by the agent and inherited by every child it builds, so this
   * reaches a whole chain — children, workflow steps, grandchildren — and nothing
   * outside it. An agentless session has nothing to abort and says so by doing nothing.
   */
  abort(): void {
    this._stopBeforeSend = true;
    this._lateFollowUps?.abort.abort();
    this.agent?.abort();
    // `?.members`, not `.members`: the chain guards the agent and the scope is only
    // guaranteed for `Agent` itself. This method runs inside a bare `setTimeout` callback
    // on the orphan-run watchdog, where a throw has nothing to catch it — and `IAgent` is
    // in the published barrel, so a duck-typed consumer implementation is the one way a
    // scope-less agent gets here.
    for (const member of this.agent?.abortScope?.members ?? []) {
      // One throwing member must not keep the rest running: `abort()` reaches into an
      // agent, and this loop is the only thing that ends the others.
      try { member.abort(); } catch { /* the next one still gets its abort */ }
    }
  }

  reset(): void {
    // The chips of the conversation being dropped must not land in the new one.
    this._lateFollowUps?.abort.abort();
    if (this.agent) {
      this.agent.reset();
    }
    // The agent replaced its set (`Agent.reset`); the next agent this session builds gets that one.
    this._conversationGrants = this.agent?.conversationGrants ?? this._conversationGrants?.renewed();
  }

  /** This conversation's grant set, built on first use: from the thread's recorded rows when
   *  there is a history, else in memory only. */
  /** The sends the last run refused because the owner did not name the target, in order. */
  getOriginRefusals(): readonly import('./origin-notices.js').OriginRefusal[] {
    return [...this._originRefusals];
  }

  /** The current run's tally of overwritten table rows, with the calls it held (`OverwriteTally`). */
  getOverwriteTally(): import('../types/index.js').OverwriteTally | undefined {
    return this._sessionCounters.dataStoreOverwrites;
  }

  /** The conversation's owner-known targets, built on first use from the engine's stores. */
  private _ownerKnownSet(): OwnerKnownTargets {
    if (this._ownerKnownBase === undefined) {
      const threadStore = this.engine.getThreadStore();
      const crm = this.engine.getCRM();
      const mail = this.engine.getMailStateDb();
      const threadId = this.sessionId;
      this._ownerKnownBase = OwnerKnownTargets.of({
        ...(threadStore ? { ownerTexts: () => threadStore.ownerTypedTexts(threadId) } : {}),
        ...(crm ? { contactOrigin: (address: string) => crm.contactOrigin(address) } : {}),
        ...(mail ? { sentToOwnerKnown: (address: string) => mail.isOwnerKnownRecipient(address) } : {}),
      });
    }
    return this._ownerKnownBase;
  }

  /** What this run counts as owner-known: the conversation's, and its trigger's instruction. */
  private _runOwnerKnown(): OwnerKnownTargets {
    return this._ownerKnownSet().withInstruction(this._runOwnerInstruction);
  }

  /** The thread's record that this conversation read outside content, built on first use. */
  private _latch(): ConversationLatch {
    if (this._conversationLatch === undefined) {
      const threadStore = this.engine.getThreadStore();
      this._conversationLatch = threadStore ? ConversationLatch.forThread(this.sessionId, threadStore) : ConversationLatch.detached();
    }
    return this._conversationLatch;
  }

  private _grantSet(): ConversationGrants {
    if (this._conversationGrants === undefined) {
      const runHistory = this.engine.getRunHistory();
      this._conversationGrants = runHistory
        ? ConversationGrants.forThread(this.sessionId, runHistory)
        : ConversationGrants.detached();
    }
    return this._conversationGrants;
  }

  /**
   * Compact the conversation: summarize history into a concise summary,
   * reset messages, and inject the summary as synthetic context.
   * Used by CLI /compact command and auto-compaction.
   */
  async compact(focus?: string, opts?: { confirmScope?: boolean; trigger?: 'auto' | 'manual' }): Promise<CompactionResult> {
    // The last run's chips must not land in the middle of a compaction: stop the call and let it clear.
    const late = this._lateFollowUps;
    if (late !== null) { late.abort.abort(); await late.done; }
    // Phase 2 Context Hygiene: do NOT clear the blob store here. Blobs retained
    // at earlier compactions are CARRIED FORWARD so a `recall_tool_result` still
    // works two+ compactions later (the old clear-on-every-compaction hard-
    // dropped them past a single window — too aggressive for long chats). The
    // memory bound is now an explicit LRU cap applied after eviction below.

    // Snapshot the pre-summary history. Large tool results live here; the
    // summary run below only *appends* (the summary prompt + reply), so the
    // snapshot still captures every result that is about to be reset away.
    const preCompactionMessages = this.saveMessages();
    // DK.1 F5: capture the sticky conversation taint at the TOP, and re-arm it on
    // every exit below.
    //
    // `reset()` further down clears it — the fresh-conversation path, whose
    // post-compaction seed carries no untrusted marker for `loadMessages` to
    // re-derive from. The summariser run below (`this.run(..., { internal: true })`)
    // rebuilds the agent around its tier swap; those rebuilds carry the latch
    // themselves (`_rebuildAgentKeepingConversation`), so the re-arm on the
    // early-return path at `if (!summary)` is a second guard there, not the only one.
    //
    // Strictly one-way: a compaction may keep the gate armed, never disarm it.
    const taintedBeforeCompaction = this.agent?.conversationSawUntrusted ?? false;
    const rearmTaint = (): void => {
      if (taintedBeforeCompaction) this.agent?.restoreConversationTaint();
    };
    // Debug-export Tier 2: capture the triggering occupancy AND the active run id
    // BEFORE the summary run below mutates the agent's last-usage anchor and (via
    // its own run() finally) nulls currentRunId. For auto-compaction this is the
    // triggering user run (the void _autoCompactIfNeeded() call runs synchronously
    // inside that run's try, so its id is still set here); a manual /compact has
    // no active run, so it is null.
    const occBefore = this.agent ? Math.round(this.agent.getEstimatedOccupancyTokens()) : 0;
    const compactionRunId = this.currentRunId;

    // S2 / INV-1: the compaction summary becomes an AUTHORITATIVE record (see
    // compaction-messages.ts), so a forged provenance marker planted in earlier
    // content must NOT be laundered into it as a real trust tag. Scan the
    // pre-summary history for marker forgery (the recall/compaction surfaces had
    // no injection scan before v3); if present, instruct the summarizer to treat
    // those tokens as ordinary content, and emit a security event.
    const forged = detectInjectionAttempt(collectMessagesText(preCompactionMessages));
    const markerForgery = forged.detected
      && forged.patterns.some(p => p.startsWith('provenance marker forgery'));
    if (markerForgery && channels.securityInjection.hasSubscribers) {
      channels.securityInjection.publish({
        event_type: 'injection_detected',
        detail: `Forged provenance marker in compaction input: ${forged.patterns.join(', ')}`,
        decision: 'flagged',
        source: 'compaction',
      });
    }

    // The summarizer prompt lives in `compaction-prompt.ts`, extracted so a harness
    // can import the exact production text rather than paraphrase it — see that
    // module's header for the A3 tagging + S2 forgery rationale that used to sit
    // here, and for why moving a prompt is where one of its clauses goes missing.
    const prompt = buildCompactionSummaryPrompt(focus);
    let summary = '';
    try {
      // noTools: the summary MUST come back as text. With tools available the
      // agent would sometimes save the summary as an artifact and reply with a
      // useless pointer ("saved as artifact …"), so the injected context lost
      // the open task and continuity broke (observed live 2026-06-03).
      // modelTier: run the summarizer on the cheap tier (Slice A, issue #72) —
      // a scoped override; `run()` restores the session's real configured tier
      // once this call returns (see the `modelTier` handling in run()).
      const compactionTier = this.engine.getUserConfig().compaction_model ?? DEFAULT_COMPACTION_MODEL;
      summary = await this.run(prompt, { noTools: true, internal: true, modelTier: compactionTier });
    } catch {
      // The summary run was blocked by a pre-run guard (InternalRunBlockedError
      // is THROWN so a guard's block string can't masquerade as a summary) OR it
      // hit a genuine provider failure. Either way leave `summary` empty and let
      // the guard below keep the thread intact.
    }

    // Nothing to compact into — a guard block, a provider failure, or an empty
    // reply all land here with `summary === ''`. Do NOT proceed to reset(): a
    // reset WITHOUT a replacement summary wipes the live thread (its whole
    // working context — decisions, open tasks — gone). `_truncateHistory`
    // already bounds context per API call, so a skipped compaction can't wedge
    // the thread; keep the full history and let compaction retry next turn.
    // (Before this guard the failed/blocked case reset anyway, discarding
    // context on a transient blip — and a returned block string was even injected
    // as the authoritative summary, corrupting the thread.)
    if (!summary) {
      rearmTaint();
      return { success: false, summary: '' };
    }

    // Mask any secret values the summarizer echoed from the conversation BEFORE the
    // summary is persisted (threads.summary) or injected as resume context. The
    // persisted copy rides backup / migration-export / debug-export and is read back
    // on resume, so a raw secret must not live there. The live agent already saw the
    // source content, so masking the in-context copy costs nothing and keeps every
    // downstream copy consistent.
    const summarySecretStore = this.engine.getSecretStore();
    summary = summarySecretStore ? summarySecretStore.maskSecrets(summary) : maskEngineEnvSecrets(summary);

    // Evict large tool results into the blob store BEFORE the reset, so the
    // verbatim payloads survive the history wipe and stay recallable via
    // `recall_tool_result`. Eviction never runs against a WARM cache — that
    // would cost a prefix invalidation between turns for nothing. Here (O4/O5)
    // the history is about to be reset anyway; the other entry point,
    // `Agent._truncateHistory`, collapses in place but only once the context is
    // already at 85%, i.e. only where a front-drop would have run and paid the
    // same invalidation.
    const thresholdChars = this.engine.getUserConfig().tool_result_blob_threshold_chars
      ?? DEFAULT_TOOL_RESULT_BLOB_THRESHOLD_CHARS;
    this._toolResultBlobStore.evictFrom(preCompactionMessages, thresholdChars);
    // Bound the carried-forward store by LRU after adding this window's blobs.
    this._toolResultBlobStore.pruneToCap();
    // List EVERY currently-retained blob (prior windows carried forward + this
    // window's new evictions), so a blob that survived an earlier compaction
    // stays discoverable + recallable — not just the ones evicted this round.
    const handles = this._toolResultBlobStore
      .entries()
      .map(({ id, blob }) => ({ id, descriptor: blob.descriptor }));

    // #4 big-image preserve: collect the most-recent user image(s) BEFORE the
    // reset so they can be re-attached inline in the post-compaction seed (a
    // user image can't ride the string-only recall channel). Bounded by count +
    // byte cap; empty for the common no-image thread (zero behaviour change).
    const carriedImages = evictImagesFrom(preCompactionMessages);

    // DK.1 F5: carry the sticky conversation taint ACROSS the rewrite.
    //
    // Compaction goes through `reset()` — the fresh-conversation path, which
    // clears the latch by design — and then `loadMessages()`, which re-derives
    // it from the new context. But the post-compaction seed is a summary: no
    // wrapped-untrusted marker, no `tool_use` block naming an external-content
    // tool. So the re-derivation lands on false and the durable-write gate
    // disarms on a conversation that HAS ingested untrusted data. Auto-compaction
    // fires on context pressure, so this hit exactly the long research threads
    // most likely to be tainted.
    //
    this.reset();
    if (summary) {
      this.loadMessages(
        buildPostCompactionMessages(summary, handles, { confirmScope: opts?.confirmScope, carriedImages }),
      );
      // Persist the visible marker for BOTH paths (auto + manual /compact) so a
      // user-triggered compaction is just as transparent on reload/export as an
      // automatic one. Best-effort — never block. (The live UI marker is streamed
      // by _autoCompactIfNeeded for auto, and pushed by compactNow() for manual.)
      const threadStore = this.engine.getThreadStore();
      persistCompactionMarker(threadStore, this.sessionId);
      // Slice B (#86/#80): persist the fact-tagged summary durably. Without this
      // it lives only in the in-memory post-compaction seed (which loadMessages
      // marks non-persistable), so an evicted/resumed session finds thread.summary
      // null (#86) and RE-summarizes the full raw history from scratch via
      // generateThreadSummary's `!thread.summary` fallback (#80 double-summarize).
      // Writing it here makes resume build on THIS (better, fact-tagged) summary
      // and suppresses the redundant re-summarize. summary_up_to = the api message
      // count now (the display-only marker just written is excluded) — the span
      // the summary covers, read back by `buildResumeContext` (session-store.ts)
      // to load every message since it. Best-effort — never block or fail the
      // compaction.
      if (threadStore) {
        try {
          threadStore.updateThread(this.sessionId, {
            summary,
            summary_up_to: threadStore.getApiMessageCount(this.sessionId),
          });
        } catch { /* fire-and-forget: a persisted summary is an optimization, not correctness */ }
      }
      // Debug-export Tier 2: record the compaction event (counts + trigger only,
      // no PII). Best-effort — never block or fail the compaction. run_id is the
      // run active when compaction fired (the triggering user run for auto; null
      // for a manual /compact with no run in progress) — captured at the top
      // before the summary run nulled currentRunId.
      // Measured once and reported twice: the ledger row and the UI must not be
      // able to disagree about what this compaction did.
      const occAfter = this.agent ? Math.round(this.agent.getEstimatedOccupancyTokens()) : 0;
      const runHistory = this.engine.getRunHistory();
      if (runHistory) {
        try {
          runHistory.insertCompactionEvent({
            sessionId: this.sessionId,
            ...(compactionRunId ? { runId: compactionRunId } : {}),
            trigger: opts?.trigger ?? 'manual',
            occupancyBefore: occBefore,
            occupancyAfter: occAfter,
            messagesBefore: preCompactionMessages.length,
            messagesAfter: this.agent ? this.agent.getMessages().length : 0,
            summaryChars: summary.length,
          });
        } catch { /* fire-and-forget */ }
      }
      rearmTaint();
      return { success: true, summary, occupancyBefore: occBefore, occupancyAfter: occAfter };
    }
    rearmTaint();
    return { success: false, summary: '' };
  }

  /**
   * Estimate current context usage percentage.
   * Sources occupancy from the agent's last real API usage when available (the
   * exact figure the UI meter shows) so auto-compaction triggers on true
   * occupancy — not a char-estimate that over-counts JSON overhead. Applies the
   * user's `max_context_window_tokens` cap via the effectiveContextWindow SSOT.
   */
  getContextUsagePercent(): number {
    if (!this.agent) return 0;
    const estimatedTokens = this.agent.getEstimatedOccupancyTokens();
    // agent.model, not MODEL_MAP[tier]: a pinned model id need not be the tier's default.
    const maxCtx = this._displayContextWindow(this.agent.model);
    return Math.round(estimatedTokens / maxCtx * 100);
  }

  /**
   * Compaction-trigger occupancy %, gated on the cost-aware ceiling = the SMALLER
   * of the real display window and the absolute carried-token budget (L1). This
   * is what `_autoCompactIfNeeded` fires on — deliberately DISTINCT from
   * `getContextUsagePercent` (the honest UI meter against the real window) so the
   * meter never misreports the model's true window even as compaction fires
   * earlier for cost protection. The budget is the PREPARE (offer) point, so the
   * effective ceiling is `budget / (PREPARE/100)` → 80% of it = budget (offer),
   * 90% = budget × 1.125 (auto). `compaction_token_budget` overrides the default.
   */
  private _compactionUsagePercent(): number {
    if (!this.agent) return 0;
    const occupancy = this.agent.getEstimatedOccupancyTokens();
    const window = this._displayContextWindow(this.agent.model);
    const budget = this.engine.getUserConfig().compaction_token_budget ?? DEFAULT_COMPACTION_TOKEN_BUDGET;
    const ceiling = Math.min(window, Math.round(budget / (COMPACT_PREPARE_PERCENT / 100)));
    if (ceiling <= 0) return 0;
    return Math.round((occupancy / ceiling) * 100);
  }

  /** Effective context window for display/metering across all tiers — the user
   *  cap applied on top of the real native window (provider + declared window
   *  resolved via the SSOT so a custom/BYOK/self-host model meters against its
   *  true size, not the 200k id-fallback). Shared by getContextUsagePercent
   *  and the turn_end stream event so the CLI footer + web UI can't drift. */
  private _displayContextWindow(modelId: string): number {
    const userConfig = this.engine.getUserConfig();
    return effectiveContextWindow(modelId, userConfig.max_context_window_tokens, {
      provider: this._profileOverride?.provider ?? userConfig.provider,
      declaredWindow: this._profileOverride?.context_window ?? userConfig.openai_context_window,
    });
  }

  /**
   * After each run(), manage context pressure in two tiers:
   *  - ≥ AUTO_COMPACT_PERCENT (90): last-resort auto-compact (with confirmScope)
   *    so a runaway never hard-truncates.
   *  - [COMPACT_PREPARE_PERCENT, AUTO): offer "prepare & compact" ONCE (a stream
   *    event the UI surfaces as a calm suggestion + button) so the USER compacts
   *    at a good moment instead of the system silently doing it mid-task.
   * A single large run can leap occupancy from below PREPARE straight past AUTO
   * in one check, skipping the [80,90) zone entirely — `_compactionOffered`
   * being still false when we reach the safety net is exactly that signal, so
   * the offer fires there too (once) before compacting, instead of the user
   * never seeing the "prepare" moment they'd have gotten by crossing 80 first.
   * Guard flag prevents recursion since compact() calls run().
   */
  private async _autoCompactIfNeeded(): Promise<void> {
    if (this._isCompacting || !this.agent) return;
    // Cost-aware trigger (L1): fire against the SMALLER of the real window and
    // the absolute carried-token budget — NOT getContextUsagePercent (which
    // stays the honest UI meter against the real window). On a 1M-window thread
    // this fires at ~150K carried tokens instead of ~800K, bounding the
    // cache-read floor that dominates heavy-thread cost.
    const usagePercent = this._compactionUsagePercent();

    // Below the prepare point: nothing to do; arm the one-shot offer for the
    // next time the context fills up again.
    if (usagePercent < COMPACT_PREPARE_PERCENT) {
      this._compactionOffered = false;
      return;
    }

    // Prepare zone [80, 90): offer once, never auto-compact — the user (or a
    // fresh turn) triggers compactNow() at a moment that suits them.
    if (usagePercent < AUTO_COMPACT_PERCENT) {
      if (!this._compactionOffered) {
        this._compactionOffered = true;
        if (this.onStream) {
          void this.onStream({ type: 'compaction_offer', usagePercent, agent: this.agent.name });
        }
      }
      return;
    }

    // Safety net (≥90): the user ignored the offer and kept going — compact now
    // to avoid hard truncation. If we got here WITHOUT ever offering (a single
    // run leaped straight from <80% to ≥90%, skipping the [80,90) zone), fire
    // the prepare offer signal first so the UI still surfaces the "prepare &
    // compact" moment it would have gotten by crossing 80 on the way up — then
    // fall through to the safety-net compact regardless (already at ≥90, so
    // waiting for the next turn to offer-only isn't safe).
    if (!this._compactionOffered) {
      this._compactionOffered = true;
      if (this.onStream) {
        void this.onStream({ type: 'compaction_offer', usagePercent, agent: this.agent.name });
      }
    }
    this._isCompacting = true;
    try {
      // confirmScope: this compaction fires mid-task (unprompted), so steer the
      // agent to restate the task and confirm scope on its next turn instead of
      // silently rebuilding from the lossy summary.
      const result = await this.compact(undefined, { confirmScope: true, trigger: 'auto' });
      if (result.success) {
        this._compactionOffered = false;
        // compact() already persisted the visible marker; here we also stream
        // the live context_compacted event (the SSE is active during auto-compaction).
        if (this.onStream) {
          void this.onStream({
            type: 'context_compacted',
            summary: result.summary,
            previousUsagePercent: usagePercent,
            ...(result.occupancyBefore !== undefined ? { occupancyBefore: result.occupancyBefore } : {}),
            ...(result.occupancyAfter !== undefined ? { occupancyAfter: result.occupancyAfter } : {}),
            agent: this.agent.name,
          });
        }
      }
    } catch {
      // Auto-compaction failed — not fatal, hard truncation will handle it
    } finally {
      this._isCompacting = false;
    }
  }

  // ── Messages ──

  saveMessages(): BetaMessageParam[] {
    return this.agent?.getMessages() ?? [];
  }

  loadMessages(messages: BetaMessageParam[]): void {
    // The chips of the history being replaced must not land in the loaded one.
    this._lateFollowUps?.abort.abort();
    if (this.agent) {
      this.agent.loadMessages(messages);
    }
  }

  /**
   * F-Eager-Persist: append any new messages from `agent.messages` into the
   * ThreadStore. Called from the Agent's `onMessageCheckpoint` hook after
   * every stable turn boundary. Idempotent — `getApiMessageCount` gives the
   * persisted API floor to slice `agent.messages` against, while new rows take
   * their seq from the total `getMessageCount` (so B-full display-only rows
   * can't misalign the delta). See eager-persist.ts.
   *
   * Safe to call concurrently (better-sqlite3 serialises writes within a
   * single process) and from the end-of-run persist block — if both fire
   * back-to-back, the second sees an updated floor and appends an empty delta.
   */
  private _persistMessages(): void {
    if (!this.agent) return;
    // CORE-5: an internal (compaction) run has no user-facing turn — its
    // summarizer prompt + raw summary are machinery, not thread history. Skip the
    // eager checkpoint so they never land as visible (display_only=0) rows that
    // render as spurious "Summarize the conversation…" bubbles and re-enter the
    // model context on reload (they were also unmasked on disk). compact() consumes
    // the returned summary string directly; the full pre-compaction history stays
    // on disk and a separate display-only compaction marker records the event.
    if (this.agent.isInternalRun) return;
    const agent = this.agent;
    // Outcome is intentionally ignored — fire-and-forget contract; helper
    // catches its own errors and returns an outcome enum for tests only.
    // Delta is computed by IDENTITY (the agent's persisted high-water-mark),
    // so post-compaction / post-resume turns are persisted instead of dropped
    // by a stale row-count floor. The mark advances only after the write
    // commits, so a failed append is retried on the next checkpoint.
    persistAgentMessages({
      threadStore: this.engine.getThreadStore(),
      sessionId: this.sessionId,
      delta: agent.getUnpersistedTail(),
      onPersisted: (count) => agent.markPersisted(count),
      clientKey: agent.currentUserTurn?.()?.clientKey,
      keyOn: agent.currentUserTurn?.()?.message,
    });
    // Stamp the durable boundary (run buffer high-water seq) into the run
    // registry so a reconnecting client replays from exactly here (Tier 2).
    // After persistAgentMessages so the seq can never claim more is durable
    // than actually was. Best-effort — never let a checkpoint hook break a run.
    if (this._onPersistCheckpoint) {
      try { this._onPersistCheckpoint(); } catch { /* checkpoint hook is additive */ }
    }
  }

  // ── Model / Effort / Thinking ──

  setModel(tier: ModelTier): string {
    this._model = tier;
    this._tierIntent = tier;
    this._rebuildAgentKeepingConversation();
    return this._resolveModel(tier, getActiveProvider()).modelId;
  }

  /**
   * The model this session's agent sends and the provider that serves it, through
   * {@link resolveAgentModel} — the rule the worker admission also resolves through
   * before any session exists (`Engine.resolveWorkerRunModel`). The agent's model, the
   * run record and `setModel` read it here. Two sites still read the profile's
   * `model_id` directly and must change with it: `checkTierWindowFit` (left alone so a
   * profiled check does not add a tier resolution) and the `openaiModelId` wire field
   * in `_createAgent` (a different fallback: without a profile it is the configured
   * OpenAI model, not the tier's).
   *
   * A model profile pins endpoint AND model as one pair. With a `_profileOverride`
   * the agent's client points at the profile's endpoint (`api_base_url`, `provider`,
   * `api_key` in `_createAgent`), so the model must be the profile's `model_id`, not
   * the tier's: a tier id at a profile's endpoint is a request for a model that host
   * does not serve (a Fireworks id sent to Mistral, a 400). Without a profile, the
   * tier's model, exactly as before. The run record and its cost read the same value,
   * so they name the model that actually ran.
   */
  private _resolveModel(tier: ModelTier, baseProvider: LLMProvider): ReturnType<typeof resolveAgentModel> {
    return resolveAgentModel({
      tier,
      baseProvider,
      profile: this._profileOverride,
      configProvider: this.engine.getUserConfig().provider,
      backgroundSlot: this._backgroundSlot,
    });
  }

  /**
   * Would running this session on `targetTier` overflow that tier's context
   * window? Used by the mid-thread re-pick (PATCH /api/sessions/:id/model, §5.1b)
   * to BLOCK a downgrade that would silently truncate the occupied context
   * (D20, F9 > F8). Compares the LIVE agent's current occupancy (no rebuild —
   * `getEstimatedOccupancyTokens`) against the target tier's EFFECTIVE window.
   *
   * Two correctness pins:
   *  - `effectiveContextWindow` takes a MODEL-ID, not a tier (a bare tier string
   *    silently falls back to the 200k default), so resolve `targetTier → modelId`
   *    first — via the active `_profileOverride` if one is set (a profiled session
   *    keeps its endpoint across a tier change), else `resolveTierModel`.
   *  - `_displayContextWindow` already folds in the user cap AND an active
   *    profile's pinned window, so a "downgrade" on a PROFILED session (whose
   *    window is tier-independent) does not false-refuse (RP1 — Axis A / Axis B
   *    stay separate; the §1 conflation must not re-enter through this guard).
   */
  checkTierWindowFit(targetTier: ModelTier): { fits: boolean; occupancy: number; window: number } {
    const occupancy = this.agent ? Math.round(this.agent.getEstimatedOccupancyTokens()) : 0;
    const targetModelId = this._profileOverride?.model_id
      ?? resolveTierModel(targetTier, getActiveProvider()).modelId;
    const window = this._displayContextWindow(targetModelId);
    return { fits: occupancy <= window, occupancy, window };
  }

  /**
   * Mid-thread re-pick — the SECOND half of the ask ("continue a historical chat
   * on another model"). Ordered per §5.1b (the caller MUST already have refused
   * 409 if a run is in flight — this method does not see `runningSessions`):
   *  0. CLAMP the requested tier — `setModel` (A5) is the one unclamped Axis-A
   *     writer, so without this a managed user could re-pick above `max_tier`
   *     and bill the higher tier (S1, money-safety). Ships in P1, not P2.
   *  1. DOWNGRADE-OVERFLOW pre-check on the clamped tier (the tier that will
   *     actually run) — refuse BEFORE any write if the occupied context wouldn't
   *     fit (D20/F9, data-safety). New code that PREVENTS reaching the pre-existing
   *     truncation path, so it needs no F9 dependency (§5.3 wave-split → P1).
   *  2. PERSIST the REQUESTED (unclamped) pick + source='user' — the row records
   *     INTENT; every resume re-clamps it against the fresh ceiling
   *     (session-store → ctor clamp), so persisting an over-ceiling pick never
   *     causes an over-ceiling RUN, while a later ceiling-RAISE restores the real
   *     choice (RF-ARCH4). Persist-before-setModel: on a setModel throw the row is
   *     already correct and resume self-heals.
   *  3. `setModel(clamped)` on the live session — money-safe live tier.
   * Not a transaction (an in-memory rebuild + a SQLite write can't share one);
   * the order + failure handling are what's defined, not atomicity (A3).
   */
  repickModel(requestedTier: ModelTier):
    | { ok: true; tier: ModelTier; modelId: string }
    | { ok: false; reason: 'overflow'; targetTier: ModelTier; occupancy: number; window: number } {
    const uc = this.engine.getUserConfig();
    const clampedTier = resolveRunModel({
      requested: requestedTier,
      defaultTier: this.engine.config.model ?? 'balanced',
      accountTier: uc.account_tier,
      maxTier: uc.max_tier,
      blockedModelIds: uc.blocked_model_ids,
      provider: uc.provider ?? 'anthropic',
    }).tier;

    const fit = this.checkTierWindowFit(clampedTier);
    if (!fit.fits) {
      return { ok: false, reason: 'overflow', targetTier: clampedTier, occupancy: fit.occupancy, window: fit.window };
    }

    // Persist the REQUESTED tier (intent), stamped 'user' — the sole sanctioned
    // writer of model_tier/model_tier_source (the widened updateThread whitelist,
    // guarded by thread-store.write-restriction.test.ts).
    this.engine.getThreadStore()?.updateThread(this.sessionId, {
      model_tier: requestedTier,
      model_tier_source: 'user',
    });

    const modelId = this.setModel(clampedTier);
    // The pick, not its clamped form, is what a later ceiling change clamps from.
    this._tierIntent = requestedTier;
    return { ok: true, tier: clampedTier, modelId };
  }

  getModelTier(): ModelTier {
    return this._model;
  }

  /** Token/cost totals of the most recently completed run, or null if no run
   *  has finished. The HTTP API echoes this in the `done` SSE event so the
   *  live per-message footer survives a lost `turn_end` frame. */
  getLastRunUsage(): RunUsageSummary | null {
    return this._lastRunUsage;
  }

  /** Whether the last run wrote the contained-chat floor line (see `_lastRunFloorNote`). */
  getLastRunFloorNote(): boolean {
    return this._lastRunFloorNote;
  }

  /** Whether the last run the person started ended with a sentence of lynox's own — a request
   *  the content check refused, or one the budget or a run hook blocked — rather than with a model reply, and
   *  which. Set only by the engine at those returns; the HTTP API echoes it in the `done` event
   *  so the chat does not mark that sentence as written by the AI model. */
  getLastRunNotice(): EngineNoticeCode | undefined {
    return this._lastRunNotice;
  }

  /** For a last run the instance's own spending cap blocked: which cap, its limit and the spend
   *  against it. The HTTP API sends it with the `done` event so the chat words the note as a
   *  reload words it. */
  getLastRunBudget(): BudgetNoteRef | undefined {
    return this._lastRunBudget;
  }

  /** Whether the last run the person or a trigger started was refused because nothing of the AI
   *  budget was free for it (the `hold_exhausted` refusal): a background run says so to its owner
   *  rather than naming a check before the run. Set only there, cleared at every such run's start. */
  getLastRunHoldExhausted(): boolean {
    return this._lastRunHoldExhausted;
  }

  /** The bound an admission hook (the control plane's balance) set on the last run the person or a
   *  trigger started, in USD; undefined when no hook bounded it. A background run reads it to tell
   *  which limit stopped the run: a stop under this bound is not one a new day or month lifts. */
  getLastRunHookCeilingUSD(): number | undefined {
    return this._lastRunHookCeilingUSD;
  }

  /**
   * A thread whose message was blocked before the model is named from the person's words, as any
   * thread is — without the title model: the run was blocked by a cap or a hook, and a title call
   * would spend past it. Only a thread with no name yet: a name the person gave stays, and an
   * accepted turn later keeps this one (it does not upgrade it either).
   */
  private _titleBlockedThread(threadStore: ReturnType<Engine['getThreadStore']>, taskText: string): void {
    if (!threadStore) return;
    try {
      if ((threadStore.getThread(this.sessionId)?.title ?? '') !== '') return;
      const { title } = firstThreadTitle(taskText, {
        language: noticeLanguage(this.engine.config.language), at: new Date(), timeZone: this._userTimezone,
      });
      threadStore.updateThread(this.sessionId, { title });
    } catch { /* best-effort: the thread keeps no title, as before */ }
  }

  setEffort(level: EffortLevel): void {
    this._effort = level;
    this._rebuildAgentKeepingConversation();
  }

  getEffort(): EffortLevel {
    return this._effort;
  }

  setThinking(mode: ThinkingMode | undefined): void {
    this._thinking = mode;
    this._rebuildAgentKeepingConversation();
  }

  getThinking(): ThinkingMode | undefined {
    return this._thinking;
  }

  setSkipMemoryExtraction(skip: boolean): void {
    this._skipMemoryExtractionOverride = skip;
    if (this.agent) this.agent.skipMemoryExtraction = skip;
  }

  // ── Agent creation (internal) ──

  /**
   * The language the marker names for this turn ({@link withCurrentTimePrefix}), or `null` for none.
   * Read from the user's own words: without a loaded-context preamble, and for a scheduled run the
   * task's title and description alone ({@link runTaskWords}). None for an internal run (a compaction
   * or a summary writes in the thread's language, which its own prompt asks for; its English lead
   * would read as English) and none where the instance has a language set (`config.language`): that
   * explicit preference is in the system prompt and must not be contradicted turn by turn.
   */
  private _writtenIn(task: string | unknown[], runOptions: RunOptions | undefined): MessageLanguage | null {
    if (runOptions?.internal === true) return null;
    if (languageOverrideSuffix(this.engine.config.language) !== '') return null;
    const words = Array.isArray(task)
      ? task.flatMap(b => (typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'text'
        && typeof (b as { text?: unknown }).text === 'string' ? [(b as { text: string }).text] : [])).join('\n')
      : task;
    const own = runTaskTitle(words) !== null ? runTaskWords(words) ?? '' : stripLoadedContext(words);
    return messageLanguage(own);
  }

  /**
   * Best-effort upgrade of the auto-generated thread title to an LLM-written one
   * on the `fast` tier — a cheap inline-background consumer like memory
   * extraction. Fire-and-forget: never throws, never blocks the run, and only
   * writes if the title is still the placeholder we set, so a manual rename or a
   * later run that raced in is never clobbered. Private mode is gated by the
   * caller. `fast` resolves against the active provider, so under hybrid it
   * follows the configured fast-tier model.
   */
  private async _generateLLMTitle(firstMessage: string, placeholder: string, isRetry = false): Promise<void> {
    try {
      const provider = getActiveProvider();
      // `fast` may map to a different provider under a hybrid tier_set — build
      // the per-tier client (same as the memory/entity/retrieval fast-utils) so
      // a fast→Mistral slot reaches Mistral instead of sending a Mistral model
      // id to the ambient Anthropic client (a 404 that this best-effort path
      // would silently swallow). Same-provider/standard → the ambient client
      // (byte-identical). Betas come from the snapshot (none for the openai wire).
      const fastSnap = resolveTierModel('fast', provider);
      const titleClient = clientForTierSnapshot(fastSnap, this.engine.client, provider);
      // Gate this pool-key call through the managed credit lifecycle: on a
      // credit-exhausted (or fail-closed) managed tenant, skip the LLM title and
      // keep the heuristic placeholder — the title is best-effort enrichment, not
      // worth spending against an empty balance. The gate also checks the
      // instance's spending caps, which this run already passed at its start.
      const titleGate = await fireBeforeRunGate(this.engine, 'fast');
      if (titleGate.blockedReason !== null) {
        // Refused only because the balance is held by a run of this session (the run that
        // asked for the title holds all of it while it runs): wait for that run to give it
        // back and try ONCE more, through the same gate. Refused again, it stays silent.
        if (titleGate.refusedWithinBalance && !isRetry) {
          this._whenBalanceFree(() => {
            // Only while the thread still carries the placeholder: a rename or a later title wins.
            if (this.engine.getThreadStore()?.getThread(this.sessionId)?.title !== placeholder) return;
            void this._generateLLMTitle(firstMessage, placeholder, true);
          });
        }
        return;
      }
      const prompt = llmTitlePrompt(firstMessage, this.engine.config.language);
      const stream = titleClient.beta.messages.stream({
        model: fastSnap.modelId,
        max_tokens: 64,
        ...(fastSnap.betas ? { betas: fastSnap.betas } : {}),
        messages: [{ role: 'user', content: prompt + firstMessage.slice(0, 2000) }],
      });
      const response = await stream.finalMessage();
      // Debit the actual spend to the tenant balance, keyed on the gate run id
      // (the CP dedups on it). Priced by the resolved fast-tier model; normalize
      // the SDK's `null` cache fields to `undefined`.
      const u = response.usage;
      if (u) {
        reportMeteredCost(
          this.engine,
          titleGate.runId,
          calculateCost(fastSnap.modelId, {
            input_tokens: u.input_tokens,
            output_tokens: u.output_tokens,
            cache_creation_input_tokens: u.cache_creation_input_tokens ?? undefined,
            cache_read_input_tokens: u.cache_read_input_tokens ?? undefined,
          }),
          'fast',
        );
      }
      const textBlock = response.content.find(b => b.type === 'text');
      if (!textBlock || textBlock.type !== 'text') return;
      const title = sanitizeLLMTitle(textBlock.text);
      if (title.length === 0) return;
      // Only overwrite if nothing (a manual rename, a later run) changed it meanwhile.
      const store = this.engine.getThreadStore();
      if (store?.getThread(this.sessionId)?.title === placeholder) {
        store.updateThread(this.sessionId, { title });
      }
    } catch {
      // Best-effort: keep the placeholder title on any failure (browse-only mode,
      // provider/rate-limit error, …).
    }
  }

  /** Recreate agent with overrides (preserves conversation history) */
  _recreateAgent(overrides?: {
    maxIterations?: number | undefined;
    continuationPrompt?: string | undefined;
    excludeTools?: string[] | undefined;
    systemPromptSuffix?: string | undefined;
    autonomy?: import('../types/index.js').AutonomyLevel | undefined;
    /** Named model profile — overrides provider to OpenAI-compatible for this session. */
    profile?: string | undefined;
    /** The user's admitted background model (see `_backgroundSlot`). Beats `profile`. */
    backgroundSlot?: import('../types/index.js').TierSlot | undefined;
  }): void {
    // The overrides split into TWO classes, and conflating them was the bug:
    //
    //   • SESSION-LIFETIME — who this session *is*: its budget, its autonomy, its
    //     iteration cap, its system-prompt suffix, its named model profile. Set
    //     once (at createSession, or once by the WorkerLoop right after) and it
    //     must OUTLIVE every rebuild. A rebuild is infrastructural — a registry
    //     hot-reload, a provider swap, a tier change — and must not make the
    //     session forget who it is.
    //   • PER-REBUILD — a transient isolation for one agent instance:
    //     `excludeTools`, `continuationPrompt`. A caller *lifts* these by
    //     recreating without them; `session-disabled-tools-invariant.test.ts`
    //     pins that lift, so they must NOT be carried.
    //
    // This used to replace `agentOverrides` wholesale — i.e. treat every field as
    // per-rebuild. So a background task silently lost its `autonomy` (→ it starts
    // hitting approval gates that nobody is there to answer), its `maxIterations`
    // budget, and its named model profile (→ it falls off the cheaper EU model
    // onto the main provider: a data-RESIDENCY change, not just a cost one) on the
    // very next registry bump or compaction override. `costGuard` alone
    // was patched for this; the rule was never about costGuard.
    // Spelled out field by field rather than spread-merged, for two reasons: the
    // two classes stay visible to the next reader, and `??` means a key passed as
    // an explicit `undefined` does NOT erase carried identity (a spread would
    // have — re-introducing this very bug for any caller that forwards an
    // optional value).
    const { profile, backgroundSlot, ...supplied } = overrides ?? {};
    this.agentOverrides = {
      // session-lifetime — carried unless this call supplies a new value
      maxIterations: supplied.maxIterations ?? this.agentOverrides.maxIterations,
      systemPromptSuffix: supplied.systemPromptSuffix ?? this.agentOverrides.systemPromptSuffix,
      // Travels WITH the suffix: the suffix asks for the chips, this recovers
      // them. A rebuild that dropped it would silently stop recovering mid-thread.
      followUpFallback: this.agentOverrides.followUpFallback,
      captureFallback: this.agentOverrides.captureFallback,
      autonomy: supplied.autonomy ?? this.agentOverrides.autonomy,
      costGuard: this.agentOverrides.costGuard, // never a caller's to set here
      // per-rebuild — reset unless this call supplies one
      excludeTools: supplied.excludeTools,
      continuationPrompt: supplied.continuationPrompt,
    };
    // A named profile is resolved once and then belongs to the session. Supplying
    // one re-resolves it; omitting one leaves it in place. A bare rebuild never
    // clears it — one that dropped it WAS the bug above. The background slot follows
    // the same rule, and the two are exclusive: supplying one clears the other.
    if (backgroundSlot !== undefined) {
      this._backgroundSlot = backgroundSlot;
      this._profileOverride = null;
    } else if (profile !== undefined) {
      this._profileOverride = resolveNamedProfile(this.engine.getUserConfig(), profile);
      this._backgroundSlot = null;
    }
    this._rebuildAgentKeepingConversation();
  }

  /**
   * Build a new Agent for the SAME conversation: history saved and reloaded, and the sticky
   * conversation taint latch carried one way — a rebuild may keep the durable-write gate armed,
   * never disarm it.
   *
   * `loadMessages` re-derives the latch from history, but some sources leave nothing there to
   * find: a compaction summary, a workflow or a spawned child whose taint was handed back
   * without a marker. A rebuild is routine (a model, effort or thinking change, a registry or
   * config change, the per-run changeset rebuild), so the new agent must not start clean on a
   * thread that is not. The latch is re-armed AFTER the reload because the reload assigns it.
   */
  private _rebuildAgentKeepingConversation(): void {
    const messages = this.saveMessages();
    const tainted = this.agent?.conversationSawUntrusted ?? false;
    const searched = this.agent?.heldProviderSearch() ?? false;
    this._createAgent();
    this.loadMessages(messages);
    if (tainted) this.agent?.restoreConversationTaint();
    // Likewise a server tool the provider ran (its web search), whose blocks the context window
    // may have dropped.
    if (searched) this.agent?.restoreProviderSearch();
  }

  /**
   * THIS instance's resolved fast/balanced/deep → model map for the model-identity
   * context. Resolved through the SAME `resolveTierModel(tier, baseProvider)` the
   * runtime dispatch uses, so the map the agent PLANS against is the map it runs
   * (fixes the fast/balanced hallucination). Both the prompt-snapshot mirror in
   * `run()` and the real Agent build in `_createAgent` call this with the same
   * `getActiveProvider()` base, so their identity context stays byte-identical
   * (the Fix-C snapshot==agent invariant). Carries no per-slot creds — only the
   * tier, model id, and provider-family label reach the prompt.
   */
  private _identityTierMap(baseProvider: LLMProvider): TierModelInfo[] {
    return (['fast', 'balanced', 'deep'] as const).map((tier) => {
      const snap = resolveTierModel(tier, baseProvider);
      return { tier, modelId: snap.modelId, providerLabel: providerFamilyLabel(snap.provider) };
    });
  }

  /**
   * The whole identity block for a run — provider line AND tier map.
   *
   * ONE expression, called by both `_createAgent` and the run-snapshot mirror,
   * because "both call the same helpers" was not enough: the mirror had drifted
   * to the wrong provider.
   *
   * ⚠ This is a smaller guarantee than it looks. Sharing the expression removes
   * the drift that comes from editing one site's ARGUMENTS; it does not stop
   * someone replacing the call. A review verified that: re-introducing the exact
   * pre-fix bug at the mirror still passes every test that touches the identity
   * prompt.
   */
  private _identityContext(
    tierSnap: ReturnType<typeof resolveTierModel>,
    baseProvider: LLMProvider,
    modelId: string,
  ): string {
    return modelIdentityContext(
      this._identityProvider(tierSnap, baseProvider),
      modelId,
      this._identityTierMap(baseProvider),
    );
  }

  /**
   * The provider this run effectively uses — which is therefore also the one its
   * prompt must name. Thin binding over {@link effectiveProviderForRun}.
   *
   * ⚠ `_createAgent` also passes this value as the AgentConfig `provider` and
   * resolves the API key on it, so it selects the WIRE. Not prompt cosmetics.
   */
  private _identityProvider(tierSnap: ReturnType<typeof resolveTierModel>, baseProvider: LLMProvider): LLMProvider | undefined {
    return effectiveProviderForRun(tierSnap, baseProvider, {
      profileOverrideProvider: this._profileOverride?.provider,
      hasProfileOverride: this._profileOverride !== undefined && this._profileOverride !== null,
      configProvider: this.engine.getUserConfig().provider,
    });
  }

  /**
   * Feature-gated proactive-deep escalation suffix. Resolves the deep-slot
   * provider so the Anthropic (premium) cost-gate applies. Empty unless the
   * `proactive-deep` flag is on AND the deep slot is cheap (or the Anthropic
   * flag is also on). Appended to BOTH the live agent prompt AND the
   * snapshot/hash via this single helper so the two never diverge (mirrors the
   * DURABLE_MEMORY_PROMPT_SUFFIX pattern — see the run-snapshot note).
   */
  private _proactiveDeepSuffix(baseProvider: LLMProvider): string {
    return proactiveDeepGuidance({
      proactiveDeep: isFeatureEnabled('proactive-deep'),
      proactiveDeepAnthropic: isFeatureEnabled('proactive-deep-anthropic'),
      deepSlotProvider: resolveTierModel('deep', baseProvider).provider,
    });
  }

  /**
   * The first turn's briefing for the principal of the run in flight (or of the last one). The
   * task overview names plans as the person it was built for may read them; a turn of anyone else
   * gets the briefing without it rather than another person's view of the plans.
   */
  private _turnBriefing(): string | undefined {
    if (this.briefingTaskFor === undefined) return this.briefing;
    if (principalTag(this._principal) !== this.briefingTaskFor) return this.briefingWithoutTask;
    // Within the run of a plan, the overview gives the run the plans it names whole: noted for the
    // run it is delivered to, not when it was built, since a session is reused across runs. A note
    // that fails leaves the overview out of the turn (`noteRunReadChats`).
    try {
      noteRunReadChats(this.briefingPlanWords);
    } catch {
      return this.briefingWithoutTask;
    }
    return this.briefing;
  }

  /**
   * The floor model the agent moved to (`Agent._applyContainedFloor`), or undefined: it did not
   * move. A partial agent double (several suites, the pipeline path) has neither field.
   */
  private _floorModel(): string | undefined {
    const agent = this.agent as { containedFloorRaised?: unknown; model?: unknown } | null;
    return agent?.containedFloorRaised === true && typeof agent.model === 'string' ? agent.model : undefined;
  }

  /**
   * The model and tier that served this run's answer: the floor model on Balanced once the agent
   * moved to it, the run's own model and tier otherwise. The one source for what the footer, the
   * run record and the live event say ran, so they cannot name different models; the cost comes
   * from the same move (`_runCostUsd`).
   */
  private _ranModel(model: string): { modelId: string; tier: ModelTier } {
    const raised = this._floorModel();
    return raised === undefined ? { modelId: model, tier: this._model } : { modelId: raised, tier: 'balanced' };
  }

  /**
   * What this run spent since `before`, priced on the model that served each part: a run whose
   * agent moved to its contained-chat floor model (`Agent._applyContainedFloor`) pays its tokens
   * before the move on the run's model and the rest on the floor model; an agent that moved in an
   * earlier run pays the whole run on the floor model.
   */
  private _runCostUsd(model: string, before: AccumulatedUsage): number {
    const since = (now: AccumulatedUsage, from: AccumulatedUsage) => ({
      input_tokens: now.input_tokens - from.input_tokens,
      output_tokens: now.output_tokens - from.output_tokens,
      cache_creation_input_tokens: now.cache_creation_input_tokens - from.cache_creation_input_tokens,
      cache_read_input_tokens: now.cache_read_input_tokens - from.cache_read_input_tokens,
    });
    const raised = this._floorModel();
    if (raised === undefined) return calculateCost(model, since(this.usage, before));
    const mark = this._floorUsageMark;
    if (mark === null) return calculateCost(raised, since(this.usage, before));
    return calculateCost(model, since(mark, before)) + calculateCost(raised, since(this.usage, mark));
  }

  /**
   * What the agent built now does once its chat is contained (`contained-tier-floor.ts`): only a
   * chat agent on the fast tier has a floor. Not one on a named profile (it pins its own model),
   * and not the compaction summarizer's tier swap (`_runTierOverride`).
   */
  private _containedFloor(agentSnap: TierProviderSnapshot, baseProvider: LLMProvider): ContainedFloor | undefined {
    if (this._profileOverride || this._runTierOverride) return undefined;
    return instanceContainedFloor({
      userConfig: this.engine.getUserConfig(),
      language: noticeLanguage(this.engine.config.language),
      tier: this._model,
      agentSnap,
      baseProvider,
    });
  }

  private _createAgent(): void {
    const engine = this.engine;
    const userConfig = engine.getUserConfig();
    const registry = engine.getRegistry();
    this._registryVersion = registry.version;
    // Snapshot the engine's LLM-client version at the same moment the Agent
    // captures engine.client — `run()` compares this against
    // engine.getConfigVersion() to detect a swap and trigger a rebuild.
    this._configVersionAtAgentBuild = engine.getConfigVersion();
    const pluginManager = engine.getPluginManager();
    const toolContext = engine.getToolContext();

    // Keep tool context in sync
    toolContext.tools = registry.getEntries();
    toolContext.streamHandler = this.onStream ?? null;

    // Provider-agnostic routing: resolve the FULL per-tier snapshot, not just
    // the model id. Under a hybrid tier_set a tier can map to a DIFFERENT
    // provider than the base — then the Agent's client + identity must follow
    // the slot (see hybridSlotClientConfig). A `_profileOverride` (explicit
    // sub-agent profile) always wins, so the slot is ignored there. Standard /
    // same-provider → crossProviderSlot=false → the base values below are
    // byte-identical to the previous single-provider behavior.
    const baseProvider = getActiveProvider();
    const agentModel = this._resolveModel(this._model, baseProvider);
    const tierSnap = agentModel.tierSnap;
    const model = agentModel.modelId;
    const slotCfg = this._profileOverride
      ? { crossProviderSlot: false as const }
      : hybridSlotClientConfig(tierSnap, baseProvider);
    // Same resolution the run-snapshot mirror uses — see `_identityProvider`.
    const effectiveProvider: LLMProvider | undefined = this._identityProvider(tierSnap, baseProvider);
    const entries = registry.getEntries();
    // Wrap handlers with the plugin gate while PRESERVING every ToolEntry field
    // (endsTurn, detailedGuidance, …) — see applyPluginToolGate for why the spread
    // is load-bearing (a dropped endsTurn made suggest_follow_ups loop).
    const tools = pluginManager ? applyPluginToolGate(entries, pluginManager) : entries;

    // Emitting on BOTH sides: this wrapper receives what core produced and
    // forwards it to the session's sink, so widening it here would launder the
    // decision back into an unknown. It is one of five such choke points — the
    // spawn forwarder is the second; http-api's SSE closure the third; the raw
    // SSE writer in http-api's catch is the fourth and is not typed at all, so
    // only a test holds that one; the run buffer's replay writer is the fifth.
    // The count went three -> four -> five across two delta rounds, each time
    // because someone forwarded core-produced events through the WIDE union.
    // Written out rather than left as "several" precisely because it kept
    // being wrong.
    const streamHandler: EmittingStreamHandler = async (event: EmittedStreamEvent) => {
      if (event.type === 'turn_end') {
        // Inject actual model so the client can compute correct costs: the floor model once a
        // contained chat moved to it (`contained-tier-floor.ts`), the agent's own model otherwise.
        (event as { model?: string }).model = this._ranModel(model).modelId;
        // Inject the effective context window so the CLI footer (+ any client)
        // meters usage against the real per-tier window instead of a hardcoded
        // 200k — managed Mistral 262k, self-host/BYOK declared, user-cap, etc.
        (event as { contextWindow?: number }).contextWindow = this._displayContextWindow(model);
        this.usage.input_tokens += event.usage.input_tokens;
        this.usage.output_tokens += event.usage.output_tokens;
        this.usage.cache_creation_input_tokens += event.usage.cache_creation_input_tokens ?? 0;
        this.usage.cache_read_input_tokens += event.usage.cache_read_input_tokens ?? 0;
        void import('./error-reporting.js').then(({ addLLMBreadcrumb }) => {
          addLLMBreadcrumb(model, event.usage.input_tokens, event.usage.output_tokens);
        }).catch(() => {});
      }
      // Track tool names for thread insights
      if (event.type === 'tool_call' && 'name' in event) {
        this.recordToolName(event.name as string);
      }
      if (event.type === 'context_budget') {
        // Inject the cost-aware budget occupancy alongside the honest window-fill
        // `usagePercent` the Agent already computed — the SAME figure
        // `_autoCompactIfNeeded` triggers the offer/auto-compact on, so a
        // consumer wanting "how close to a compaction is this thread, cost-wise"
        // reads this instead of re-deriving it (and drifting) from totalTokens/
        // maxTokens. Cheap: reuses the agent's already-fresh occupancy read.
        (event as { budgetPercent?: number }).budgetPercent = this._compactionUsagePercent();
      }
      if (this.onStream) {
        await this.onStream(event);
      }
    };

    let basePrompt = this._systemPrompt ?? SYSTEM_PROMPT;
    // An explicitly configured language, on the prompt the model actually gets.
    // `run()` has mirrored this line into the recorded snapshot since v1.5.2,
    // but this assembly — the real one — never added it, so `LYNOX_LANGUAGE`
    // was a setting the run history showed as sent and no model ever saw.
    basePrompt += languageOverrideSuffix(engine.config.language);
    // Append the Google docs only when the tenant has a GRANT — not when a
    // credential merely resolves. The tools are registered from boot either way
    // (PRD Stage 1 §3.2); the suffix names them as usable, and the model
    // believes it, so this one keys on the connection.
    if (engine.getGoogleAuth()?.isAuthenticated() === true) {
      basePrompt += GOOGLE_PROMPT_SUFFIX;
    }
    // The endpoint the agent's client uses (passed as `apiBaseURL` below): on an endpoint on the lock
    // list (`PLAN_LOCKED_ENDPOINTS`), bulk_plan is withheld; the bulk suffix says so, and the Shopify
    // preset leaves out its planning steps rather than contradict that.
    const agentApiBaseURL = slotCfg.crossProviderSlot ? slotCfg.apiBaseURL : (this._profileOverride?.api_base_url ?? userConfig.api_base_url);
    const bulkRunsOn = engine.getBulkLedger() !== null;
    const bulkPlanLocked = bulkPlanLockedFor(bulkRunsOn, agentApiBaseURL);
    // The Shopify preset, named only while the token exchange is switched on. Read here, at
    // each agent build, not at import: the switch is the exchange's own predicate.
    basePrompt += shopifyPresetSuffix(shopifyExchangeSwitchOn(), bulkPlanLocked, bulkRunsOn, keepsStoreData(engine));
    // What a bulk run is, and whether it is off: the switch moves the registry's version, so the
    // agent is rebuilt with the other sentence on the next turn.
    basePrompt += bulkRunsPromptSuffix(bulkRunsOn, bulkPlanLocked);
    // Append pipeline docs only when pipeline tools are registered
    if (engine.getPipelinesEnabled()) {
      basePrompt += PIPELINE_PROMPT_SUFFIX;
    }
    // Append data store docs only when data store tools are registered
    if (engine.getDataStoreEnabled()) {
      basePrompt += DATASTORE_PROMPT_SUFFIX;
      // Append CRM docs only when contacts/deals have actual records
      if (engine.hasCrmData()) {
        basePrompt += CRM_PROMPT_SUFFIX;
      }
    }
    // Append developer mode suffix when experience is set to 'developer'
    if (userConfig.experience === 'developer') {
      basePrompt += DEVELOPER_PROMPT_SUFFIX;
    }
    // Honesty-fallback for web-search availability — prevents the silent-
    // fabrication failure mode where the agent invents arxiv IDs / news /
    // prices instead of telling the user the capability is missing.
    //  - 'none'      → `web_research` not registered at all (no SearXNG
    //                  AND DDG fallback init also failed). Hard-refuse
    //                  with explicit "how to enable" guidance.
    //  - 'fallback'  → DDG HTML-scrape registered. Tool works but is
    //                  best-effort; warn the agent to caveat findings.
    //  - 'configured'→ SearXNG wired. No suffix needed while the network settings allow it.
    //  Under network settings that refuse the registered provider, or a SearXNG the boot refused by
    //  an egress rule, the suffix names those settings instead of SearXNG (`web-search-prompt.ts`).
    basePrompt += webSearchPromptSuffixFor(engine, isProvisionedInstance());
    // DK.1: re-point the capture/recall duty onto remember/recall/memory_block_edit when the
    // durable substrate is on. Additive suffix → flag-OFF is byte-identical.
    if (userConfig.durable_memory_enabled === true) {
      basePrompt += DURABLE_MEMORY_PROMPT_SUFFIX;
    }
    // Anchor the model identity so a third-party adapter (Mistral, custom)
    // doesn't hallucinate "I am Claude Haiku" from training-data bias. The
    // resolved tier map (built from the same `baseProvider`) tells the agent
    // which concrete model each fast/balanced/deep tier maps to, so it plans
    // against the real routing instead of a hallucinated per-provider table.
    const identityContext = this._identityContext(tierSnap, baseProvider, model);
    const systemPrompt = (this.agentOverrides.systemPromptSuffix
      ? basePrompt + this.agentOverrides.systemPromptSuffix
      : basePrompt) + identityContext + this._proactiveDeepSuffix(baseProvider) + currentDateContext();

    // Apply hook-based tool filtering (for Pro extensions)
    let effectiveTools = tools;
    for (const hook of engine.getHooks()) {
      if (hook.onBeforeCreateAgent) {
        effectiveTools = hook.onBeforeCreateAgent(effectiveTools);
      }
    }

    this.agent = new Agent({
      conversationGrants: this._grantSet(),
      conversationRoot: true,
      // The same objects for every agent of this conversation, a rebuilt one included.
      ownerKnown: this._runOwnerKnown(),
      sendOrigin: this._runSendOrigin,
      confirmedReadHosts: this._runConfirmedReadHosts,
      noticeLanguage: noticeLanguage(this.engine.config.language),
      containedFloor: this._containedFloor(tierSnap, baseProvider),
      onContainedFloorRaised: () => { this._floorUsageMark = { ...this.usage }; },
      conversationLatch: this._latch(),
      onOriginRefused: (refusal) => { this._originRefusals.push(refusal); },
      // Every agent this session builds is built for the principal of the run in flight, or
      // of the last run: a rebuild in the middle of a mandate's run (compaction, a tier
      // override, a registry change) must not hand the model the tools the lock withholds.
      principal: this._principal,
      // Who the rebuilt agent writes as: the run in flight's author, as the principal above.
      writeAuthor: this._runAuthor,
      // ⛔ CARRIED ACROSS THE REBUILD. Without this line every rebuild mints a fresh,
      // empty scope and orphans whatever is registered — a later `abort()` then reaches
      // nothing. `_createAgent` is reached from the ctor, `addTool` and every rebuild that
      // keeps the conversation (`setModel`, `setEffort`, `setThinking`, `reloadUserConfig`,
      // `_recreateAgent`, through `_rebuildAgentKeepingConversation`), most of them public
      // methods, none checking for an in-flight run. The module-level set this
      // replaced was immune by construction, so the scope only became a thing a rebuild
      // can lose when it started living on the agent — which is what `_recreateAgent`'s
      // own comment is about: a rebuild is infrastructural and must not make the session
      // forget who it is.
      //
      // ⚠ On the first rebuild `this.agent` is null and this is `undefined`, which the
      // constructor turns into a fresh scope — the same result as omitting the key, and
      // the reason the plain read replaced a conditional spread that was doing nothing.
      abortScope: this.agent?.abortScope,
      name: 'lynox',
      language: this.engine.config.language,
      // A rebuild in the middle of a run keeps that run's page language.
      runLanguage: this._runPageLanguage,
      model,
      // A background slot on another endpoint pins the pair the same way a profile does.
      modelPinnedByProfile: this._profileOverride !== null || (this._backgroundSlot !== null && slotCfg.crossProviderSlot),
      systemPrompt,
      tools: effectiveTools,
      thinking: this._thinking,
      effort: this._effort,
      maxTokens: this._maxTokens,
      memory: engine.getMemory() ?? undefined,
      // DK.1: when on, the Agent stands down the legacy end-of-turn extraction (capture moves
      // to the `remember` tool). Default off = byte-identical.
      durableMemoryEnabled: userConfig.durable_memory_enabled === true,
      costGuard: this.agentOverrides.costGuard,
      onStream: streamHandler,
      // The handler adds each `turn_end` usage into `this.usage` (above), which the run's cost
      // line and debit are priced from.
      turnEndUsageCounted: true,
      // F-Eager-Persist (2026-05-18): Persist messages to the ThreadStore at
      // each stable point in the agent loop (after assistant reply, after
      // tool_results). Without this the end-of-run persist (line 506-526)
      // was the ONLY save point — a container restart / OOM kill mid-loop
      // lost every turn since the last completed run. Idempotent: each
      // checkpoint reads existingCount from SQLite and only appends the
      // delta, so duplicate fires are no-ops.
      onMessageCheckpoint: () => this._persistMessages(),
      // Extended debug capture (operator surface). Gated by the owner-consent
      // `debug_wire_capture` setting: pass the persist sink ONLY when it is on, so a
      // normal turn never builds the snapshot (the Agent seam checks callback presence).
      // Resolves RunHistory lazily at emit time so it always targets the live store; a
      // persist failure is swallowed — debug capture must never break a real turn.
      // See pro docs/internal/prd/extended-debug-capture.md §9 step 2.
      onWireSnapshot: userConfig.debug_wire_capture === true
        ? (snapshot) => {
            try { engine.getRunHistory()?.insertWireSnapshot(snapshot); }
            catch { /* never break a turn on a debug-capture persist failure */ }
          }
        : undefined,
      promptUser: this._promptUser
        ? (q: string | PromptText, opts?: string[], meta?: PromptMeta) => this._promptUser!(q, opts, meta)
        : undefined,
      promptTabs: this._promptTabs
        ? (qs: TabQuestion[], meta?: PromptMeta) => this._promptTabs!(qs, meta)
        : undefined,
      promptSecret: this._promptSecret
        ? (name: string, prompt: string, keyType?: string, meta?: PromptMeta) => this._promptSecret!(name, prompt, keyType, meta)
        : undefined,
      promptMailConnect: this._promptMailConnect
        ? (data: MailConnectPromptData, meta?: PromptMeta) => this._promptMailConnect!(data, meta)
        : undefined,
      approvalFiling: this._approvalFiling ?? undefined,
      maxIterations: this.agentOverrides.maxIterations,
      continuationPrompt: this.agentOverrides.continuationPrompt,
      // Merge user-disabled tools (Settings → Integrations → Tool Toggles)
      // with any session-specific excludes. Server-side enforcement: the
      // Agent never sees disabled tools so a prompt-injected agent cannot
      // call them — stronger than a runtime "tool disabled" error.
      excludeTools: [
        ...(userConfig.disabled_tools ?? []),
        ...(this.agentOverrides.excludeTools ?? []),
      ],
      // User-preferred max context window — clamps the agent's trim budget
      // below the model's native window (LLM Advanced UI offers 200k/500k/1M
      // at `/app/settings/llm/advanced` post P3-PR-X).
      maxContextWindowTokens: userConfig.max_context_window_tokens,
      // Declared native window for a custom/BYOK/self-host model whose id the
      // registry doesn't know: a named profile's `context_window`, else the
      // self-host `openai_context_window`. Undefined for managed/Anthropic
      // (registry knows the size). Lets the agent trim against the real window.
      nativeContextWindow: this._profileOverride?.context_window ?? userConfig.openai_context_window,
      // Provider-aware key resolution via `llm/provider-keys.ts` — pre-1.5.2 this
      // read `userConfig.api_key` directly, which is empty for Mistral/Custom.
      // Cross-provider hybrid slot → use the slot's enriched creds (the vault/CP
      // key + Mistral host injected by enrichTierSetCreds / applyManagedTierSet-
      // Constraints). A SAME-provider slot that carries only an `api_base_url` is
      // ALSO reported crossProviderSlot but is left key-LESS by enrichTierSetCreds
      // (same-provider slots relied on the ambient key) → resolve the provider's
      // key here or the main Agent gets an empty key → 401 (mirror of the spawn
      // path's `resolveSpawnChildProviderConfig`). Otherwise the base resolution,
      // unchanged (a key-bearing slot short-circuits → byte-parity).
      apiKey: slotCfg.crossProviderSlot
        ? (slotCfg.apiKey ?? resolveProviderApiKey({
            provider: effectiveProvider,
            // Same endpoint the client below is pointed at — resolving the key on
            // the provider alone would lend a Mistral key to a Groq slot.
            apiBaseURL: slotCfg.apiBaseURL,
            secretStore: engine.getSecretStore(),
            userConfig,
          }))
        : (this._profileOverride?.api_key ?? resolveProviderApiKey({
            provider: this._profileOverride?.provider ?? userConfig.provider,
            apiBaseURL: this._profileOverride?.api_base_url ?? userConfig.api_base_url,
            secretStore: engine.getSecretStore(),
            userConfig,
          })),
      apiBaseURL: agentApiBaseURL,
      provider: effectiveProvider,
      gcpProjectId: userConfig.gcp_project_id,
      gcpRegion: userConfig.gcp_region,
      // For the openai wire the adapter falls back to this id when the per-call
      // model looks Anthropic; a cross-provider slot pins it to the slot model.
      openaiModelId: slotCfg.crossProviderSlot ? slotCfg.openaiModelId : (this._profileOverride?.model_id ?? userConfig.openai_model_id),
      // The run's prologue sets the briefing again for the principal of the run before the agent
      // sends; this is the same choice for an agent built outside a run.
      briefing: this._briefingConsumed ? undefined : this._turnBriefing(),
      briefingOwnBlocks: this._briefingConsumed ? undefined : this.briefingOwnBlocks,
      secretsBriefing: this._briefingConsumed ? undefined : this.secretsBriefing,
      autonomy: this.agentOverrides.autonomy,
      secretStore: engine.getSecretStore() ?? undefined,
      userId: engine.getUserId() ?? undefined,
      activeScopes: engine.getActiveScopes().length > 0 ? engine.getActiveScopes() : undefined,
      changesetManager: this._changesetManager ?? undefined,
      changesetReviewedAfterRun: this._changesetManager !== null && this._runShowsReview,
      toolContext,
      sessionCounters: this._sessionCounters,
      // The same record of what this conversation's searches listed, for every agent built for it.
      searchResultAddresses: this._searchResultAddresses,
      // The same record of the files this conversation's create calls made.
      createdDocuments: this._createdDocuments,
      // The hosts the owner allowed for further reads in a chat, kept in its thread.
      readHostYes: this._readHostYes,
      connectionHostYes: this._connectionHostYes,
      allowedTargets: this._allowedTargets,
      // Phase 2: same blob-store reference across every Agent recreation so
      // `recall_tool_result` resolves handles minted by a prior `compact()`.
      toolResultBlobStore: this._toolResultBlobStore,
      // H-024 shadow mode: same tracker reference across Agent recreation so
      // the rolling 20-call window survives setModel / setEffort / spawn paths.
      toolCallTracker: this._toolCallTracker,
      userTimezone: this._userTimezone ?? undefined,
    });
    this._agentChangeset = this._changesetManager;
    this.agent.deferUntilBalanceFree = (retry) => { this._whenBalanceFree(retry); };
    // Kept across a rebuild: the chat route sets it for each run it starts (`ownerWatching`).
    this.agent.ownerWatching = this._ownerWatching;

    // Respect memory_extraction config (default: true)
    if (userConfig.memory_extraction === false) {
      this.agent.skipMemoryExtraction = true;
    }
    // Per-thread override takes precedence over global config
    if (this._skipMemoryExtractionOverride !== null) {
      this.agent.skipMemoryExtraction = this._skipMemoryExtractionOverride;
    }
    // Web-UI surfaces only: catch a turn that ended without the chips.
    if (this.agentOverrides.followUpFallback === true) {
      this.agent.followUpFallback = true;
    }
    if (this.agentOverrides.captureFallback === true) {
      this.agent.captureFallback = true;
    }
  }

  // ── Engine delegation (so CLI commands can call session.getMemory() etc.) ──

  getRegistry(): ToolRegistry { return this.engine.getRegistry(); }
  getMemory(): Memory | null { return this.engine.getMemory(); }
  getRunHistory(): RunHistory | null { return this.engine.getRunHistory(); }
  getContext(): LynoxContext | null { return this.engine.getContext(); }
  getUserConfig(): LynoxUserConfig { return this.engine.getUserConfig(); }
  getKnowledgeLayer(): KnowledgeLayer | null { return this.engine.getKnowledgeLayer(); }
  getSecretStore(): SecretStore | null { return this.engine.getSecretStore(); }
  getGoogleAuth(): import('../integrations/google/google-auth.js').GoogleAuth | null { return this.engine.getGoogleAuth(); }
  getTaskManager(): import('./task-manager.js').TaskManager | null { return this.engine.getTaskManager(); }
  getDataStore(): DataStore | null { return this.engine.getDataStore(); }
  getPluginManager(): PluginManager | null { return this.engine.getPluginManager(); }
  getActiveScopes(): MemoryScopeRef[] { return this.engine.getActiveScopes(); }
  getUserId(): string | null { return this.engine.getUserId(); }
  getEmbeddingProvider(): EmbeddingProvider | null { return this.engine.getEmbeddingProvider(); }
  getToolContext(): ToolContext { return this.engine.getToolContext(); }
  getApiConfig(): ReturnType<import('./engine.js').Engine['getApiConfig']> { return this.engine.getApiConfig(); }
  getBatchIndex(): BatchIndex { return this.engine.getBatchIndex(); }
  getBriefing(): string | undefined { return this.briefing; }
  /**
   * Whether the agent this session runs its next turn on may not plan a bulk run
   * (`bulk-plan-model-lock.ts`), decided from whether bulk runs are on and the endpoint
   * `_createAgent` gives its client. Read by
   * the run route before the agent is built, so a chat's loaded context does not tell a locked
   * model to plan one.
   */
  bulkPlanLocked(): boolean {
    return chatBulkPlanLocked(this.engine, this._model, this._profileOverride, this._backgroundSlot);
  }

  getAgent(): Agent | null { return this.agent; }

  /**
   * Why and how the last NON-INTERNAL `run()` on this session ended, or `null`.
   *
   * ⚠ Read this rather than `getAgent()?.getLastStop()`. The two are not equivalent and
   * the difference is not theoretical: `this.agent` is replaced synchronously by
   * `run()`'s own prologue and by the fire-and-forget auto-compaction `run()` starts
   * just before returning, so the agent a caller finds afterwards may never have made
   * the run it is asking about — and its `_lastStop` is then `null`, which reads as
   * "ended cleanly". The failure is silent and correlates with long runs, i.e. with
   * exactly the runs whose ending a caller cares about.
   */
  getLastRunStop(): SendStop | null { return this._lastRunStop; }
  getChangesetManager(): ChangesetManager | null { return this._changesetManager; }
  getPromptTabs(): ((questions: TabQuestion[]) => Promise<string[]>) | null { return this._promptTabs; }

  // ── Engine delegation — tool registration ──

  registerTool<T>(entry: ToolEntry<T>): void { this.engine.registerTool(entry); }
  registerPipelineTools(): void { this.engine.registerPipelineTools(); }
  /** @deprecated The engine registers the data-store tools itself at boot, as soon
   *  as the store opens, so there is nothing left for this to do. Kept for library
   *  consumers; a call changes neither the tool list nor the registry version. */
  registerDataStoreTools(): void { this.engine.registerDataStoreTools(); }
  registerHooks(hooks: LynoxHooks): void { this.engine.registerHooks(hooks); }
  addTool<T>(entry: ToolEntry<T>): void {
    this.engine.addTool(entry);
    this._createAgent();
  }

  // ── Engine delegation — batch ──

  async batch(reqs: BatchRequest[]): Promise<string> {
    return this.engine.batch(reqs, { systemPromptSuffix: this.agentOverrides.systemPromptSuffix });
  }
  async awaitBatch(batchId: string): Promise<BatchResult[]> { return this.engine.awaitBatch(batchId); }
  async batchAndAwait(reqs: BatchRequest[]): Promise<BatchResult[]> {
    return this.engine.batchAndAwait(reqs, { systemPromptSuffix: this.agentOverrides.systemPromptSuffix });
  }
  getLastBatchParentId(): string | null { return this.engine.getLastBatchParentId(); }

  // ── Engine delegation — config ──

  async reloadUserConfig(): Promise<void> {
    await this.engine.reloadUserConfig();
    this._rebuildAgentKeepingConversation();
  }

  // ── Shutdown (delegates to engine, plus session-level teardown) ──

  async shutdown(): Promise<void> {
    await this.engine.shutdown();
  }
}

/**
 * The title a thread gets from its first message, and whether the LLM may upgrade it. A chat
 * opened on an approval entry whose draft loaded is titled by the engine alone
 * (`approval-chat-title.ts`): its first line is the same for every entry, and the draft's
 * subject must not become a title. No LLM upgrade there either — it would read that same first
 * line and name every such chat alike again. Exported so the dictation test drives the same
 * derivation the run does.
 */
export function firstThreadTitle(
  taskText: string,
  opts: { language: NoticeLanguage; at: Date; timeZone?: string | null | undefined },
): { title: string; llmUpgrade: boolean } {
  if (opensLoadedApprovalDraft(taskText)) {
    return { title: approvalChatTitle(opts.language, opts.at, opts.timeZone), llmUpgrade: false };
  }
  return { title: generateThreadTitle(taskText), llmUpgrade: true };
}

/** Generate a short thread title from the first user message. Exported for
 *  unit-testing the framing-strip (a context-chat's `[Loaded …]` preamble must
 *  not become the nav title). */
export function generateThreadTitle(taskText: string): string {
  // A scheduled run's opening turn is named by its task, never by the engine's lead above it.
  const runTask = runTaskTitle(taskText);
  if (runTask !== null) taskText = runTask;
  // Strip engine framing that isn't the user's words: the loaded-context preamble
  // (context-opened chats) and onboarding prompts. stripLoadedContext no-ops when
  // there is no preamble.
  let title = stripLoadedContext(taskText).replace(/^\[ONBOARDING \d+\/\d+\][\s\S]*?\n\n/i, '');

  // Strip markdown, trim, and take first meaningful line. Only the start is read: the title is
  // one line of at most 80 characters.
  title = title
    .slice(0, 2000)
    .replace(/^#+\s*/gm, '')
    .replace(/\[[^\]\n]*\]\([^)\n]*\)/g, '')
    .replace(/[*_`~]/g, '')
    .trim();

  // Take the first line if multi-line
  const firstLine = title.split('\n')[0] ?? title;
  title = firstLine.trim();

  // Cap at 80 chars
  if (title.length > 80) {
    title = title.slice(0, 77) + '...';
  }

  return title || 'New Chat';
}

/**
 * The text the fast model titles. A scheduled run's opening turn starts with the engine's English
 * lead (`run-task-turn.ts`); the title follows the language of the message, so the model gets the
 * task's own words, as the heuristic title does. Other chats lose only the loaded-context preamble.
 */
export function llmTitleSource(taskText: string): string {
  return runTaskTitle(taskText) ?? stripLoadedContext(taskText);
}

/**
 * What the fast model is asked for a thread's title. The title is in the language of the first
 * message: a German conversation listed under an English title reads as someone else's. Title
 * Case is an English rule, so it is asked only for an English title. Exported for the test that
 * pins it.
 *
 * The fast models do not follow "the language of that message" on their own (one titled English
 * messages in Portuguese, German or Russian in more than half its runs), so where the words decide
 * it ({@link messageLanguage}) the prompt names the language. Elsewhere it keeps the general
 * sentence.
 *
 * Where the words do not decide (too short, or German and English mixed: `messageReading` → null)
 * and the instance has a language set (`config.language`,
 * passed as `setLanguage`), the prompt names that language: a short first message ("ok, mach") on a
 * German instance gets a German title. The words come first because the chat model answers in the
 * user's language (the prompt's Voice rule), set language or not; a message in a third language
 * (`messageReading` → `'other'`) keeps the general sentence, set language or not.
 */
export const LLM_TITLE_PROMPT =
  'Write a concise 3-6 word title for a conversation that begins with the message below. ' +
  'Write it in the language of that message; use Title Case only for an English title. ' +
  'No quotes, no trailing punctuation. Reply with ONLY the title.\n\n';

const LLM_TITLE_IN: Record<MessageLanguage, string> = {
  de: 'Write it in German, as a German speaker would; do not use Title Case. ',
  en: 'Write it in English, in Title Case. ',
};

export function llmTitlePrompt(firstMessage: string, setLanguage?: string | null | undefined): string {
  const reading = messageReading(firstMessage);
  if (reading === 'other') return LLM_TITLE_PROMPT;
  const setName = reading === null ? configuredLanguageName(setLanguage) : undefined;
  const setCode = String(setLanguage ?? '').toLowerCase();
  const language: MessageLanguage | null = reading
    ?? (setName !== undefined && (setCode === 'de' || setCode === 'en') ? setCode : null);
  const rule = language !== null ? LLM_TITLE_IN[language]
    : setName !== undefined ? `Write it in ${setName}. `
    : null;
  if (rule === null) return LLM_TITLE_PROMPT;
  return 'Write a concise 3-6 word title for a conversation that begins with the message below. ' +
    rule +
    'No quotes, no trailing punctuation. Reply with ONLY the title.\n\n';
}

/**
 * Clean a raw LLM title response into a usable thread title: take the first
 * line, strip wrapping quotes/whitespace and trailing punctuation, and cap the
 * length. Returns '' when nothing usable remains (caller keeps the placeholder).
 * Pure — exported for unit testing the `_generateLLMTitle` sanitization.
 */
export function sanitizeLLMTitle(raw: string): string {
  let title = (raw.split('\n')[0] ?? '').replace(/^["'\s]+|["'\s.]+$/g, '');
  if (title.length > 80) title = title.slice(0, 77) + '...';
  return title;
}

// `hybridSlotClientConfig` moved to `tier-resolver.ts` (it is pure tier-routing
// logic, now shared with spawn.ts for Slice 2). Imported above for session's own
// use; re-exported here so existing importers of `session.js` keep resolving it.
export { hybridSlotClientConfig };

/**
 * Flatten the readable text of a message array (string content, text blocks,
 * and tool_result text) for a content scan. Used by compaction's forged-marker
 * check (A3 / S2). Best-effort — skips block shapes it doesn't recognise.
 */
function collectMessagesText(messages: BetaMessageParam[]): string {
  const parts: string[] = [];
  for (const msg of messages) {
    const content = msg.content;
    if (typeof content === 'string') {
      parts.push(content);
      continue;
    }
    for (const block of content) {
      if (block.type === 'text') {
        parts.push(block.text);
      } else if (block.type === 'tool_result') {
        const inner = block.content;
        if (typeof inner === 'string') {
          parts.push(inner);
        } else if (Array.isArray(inner)) {
          for (const sub of inner) {
            if (sub.type === 'text') parts.push(sub.text);
          }
        }
      }
    }
  }
  return parts.join('\n');
}
