import { OWNER_PRINCIPAL, workflowAuthorTag, type RequestPrincipal } from '../core/request-principal.js';
import { NestedRunEndedError, heldSource, isAuthorStop, type RunSource } from './run-source.js';
import { MANDATE_WITHHELD_TOOLS, toolLockFor } from '../core/mandate-tool-lock.js';
import type { CallApiCost, CallConnection, CallContract, CallFiled, GrantLift } from '../core/call-connection.js';
import type { BetaTool } from '@anthropic-ai/sdk/resources/beta/messages/messages.js';
import { pinnedModelOfConfig } from '../core/profile-pair.js';
import { Agent } from '../core/agent.js';
import { getModelId, clampTier, normalizeTier, modelIdIsDeepBand } from '../types/index.js';
import type { IAgent, ToolEntry, ToolContext, LynoxUserConfig, ModelTier, ThinkingMode, StreamEvent, InlinePipelineStep, CapabilityContract, LLMProvider, SecretStoreLike, AutonomyLevel } from '../types/index.js';
import type { PromptUserFn, PromptTabsFn, PromptSecretFn, PromptMeta } from '../types/agent.js';
import type { AbortScope, ChangesetWriter } from '../types/config.js';
import type { IMemory } from '../types/memory.js';
import { getActiveProvider } from '../core/llm-client.js';
import type { ManifestStep, AgentDef, AgentTool, GateAdapter, Manifest } from '../types/orchestration.js';
import { isRefusedRead, type OriginRefusal } from '../core/origin-notices.js';
import { GateRejectedError, NestedLimitStopError, StepReadRefusedError, type ReplayRefusal, failedOnlyOnRefusedReads, StepReportedFailureError, reportedFailureNotice, reportedErrorStep, limitStopOf } from '../types/orchestration.js';
import { getRole, getRoleNames, roleToolProfile, statedToolGrant } from '../core/roles.js';
import { resolveRunModel, resolveCrossProviderSlotCreds } from '../core/tier-resolver.js';
import { resolveProviderApiKey } from '../core/llm/provider-keys.js';
import { resolveTools } from '../tools/resolve-tools.js';
import { isHumanInTheLoopTool } from './human-in-the-loop.js';
import type { PromptBudget } from './prompt-budget.js';
import { withCurrentTimePrefix, GROUNDING_PROMPT_BLOCK } from '../core/prompts.js';
import { withNoWebSentence } from '../core/sub-agent-web.js';
import { describeTurnUntrusted } from '../core/untrusted-signals.js';
import type { UntrustedCause, UntrustedSignals } from '../core/untrusted-signals.js';
import { ConversationGrants } from '../core/conversation-grants.js';
import { escapeHiddenInJson, stripHidden } from '../core/hidden-text.js';
import { wrapHandler } from '../tools/wrap-handler.js';

const INLINE_EXCLUDED_TOOLS = new Set(['spawn_agent', 'run_workflow']);

// Core tools sufficient for most pipeline steps — avoids loading ~20 tool
// definitions (~3000 tokens/turn). `knowledge_search` was the pre-B1 memory
// API and no longer exists in the tool registry (dropped to flat-file via
// PR #540); without an explicit memory_* entry here, workflow sub-steps
// silently degraded with "Tool not available: memory_recall" when a step
// tried to recall what a previous step stored. memory_recall + memory_store
// + memory_update + memory_list are read-or-tenant-scoped and safe in the
// inline sandbox. memory_delete + memory_promote stay opt-in via per-step
// allowTools because they're destructive / confidence-changing.
// `http_request` + `web_research` are the external-fetch tools a workflow step
// needs to call an API or research the web. `http_request` was listed as `'http'`
// here since v1.2.2 (2026-04-20) — but the registered tool is `http_request`, so
// the name never matched and the filter SILENTLY stripped it out of every inline
// step (a workflow that called an external API got "tool not available", not a
// security block). `web_research` was never added at all. Both are read-only /
// SSRF- and network-policy-gated, so they are safe in the inline sandbox.
export const INLINE_CORE_TOOLS = new Set([
  'bash', 'read_file', 'write_file', 'http_request', 'web_research', 'ask_user',
  'data_store_query', 'data_store_insert',
  'memory_recall', 'memory_store', 'memory_update', 'memory_list',
  // Durable Knowledge Substrate (DK.1): only the READ side (recall) is inline-safe. `remember`
  // is deliberately NOT inline — a pipeline step builds a FRESH Agent with the untrusted-taint
  // latches cleared, so an inline `remember` of an upstream step's external content would write
  // it as ACTIVE (an H4 pending_review bypass) instead of queuing it. Durable writes stay
  // opt-in per-step, like memory_block_edit.
  'recall',
]);

/**
 * Tools a workflow step gets ONLY by naming them in its `tools`. They are not in the default
 * pool, a captured replay step cannot replay them, and a role's `allowTools` does not hand them
 * over: a step that plans a bulk run says so in its own declaration, or it cannot. Replay is
 * refused because a recorded `bulk_plan` call would plan a fresh run over the recorded
 * targets. The bulk tools exist only while bulk runs are turned on, so a step that names one
 * on an instance without them is refused when it starts (`spawnInline`), not left to run
 * without the tool.
 */
export const INLINE_NAMED_ONLY_TOOLS: ReadonlySet<string> = new Set(['bulk_plan', 'bulk_status']);

/**
 * Run-level untrusted-content accumulator for a pipeline run — the cross-step
 * counterpart of spawn.ts's parent↔child taint seed. Each step runs as a FRESH
 * Agent whose latches start clean, and a step's final answer flows into later
 * steps' input WITHOUT the wrapped-untrusted marker (the marker rides tool
 * RESULTS inside a step, never its output). Without a run-scoped signal, a
 * workflow whose step 1 reads external content and whose step 2 records a fact
 * lands that fact as trusted/active — an H4 pending_review bypass one seam over
 * from the spawn one that IS closed.
 *
 * `seeded` is the caller's cause at run start ('none' for headless runs);
 * `earned` is the most specific cause any STEP acquired during the run. The
 * split does two jobs: {@link noteStepTaint} needs it to tell a step's OWN
 * external read apart from our seed reflected back off a fresh agent (only the
 * former escalates), and the retry path carries the original run's taint —
 * BOTH halves — forward so a re-run fed that run's cached outputs stays armed
 * even under a clean caller.
 * The way back to the caller is NOT this object's job — the `run_workflow`
 * handler already taints the caller unconditionally after every run (H-002).
 */
export interface RunTaint {
  seeded: UntrustedCause;
  earned: UntrustedCause;
  /**
   * The run's LIVE step agents — registered at spawn, removed in the spawn's
   * finally. Same-phase PARALLEL siblings are all spawned before any of them
   * folds (runner.ts `Promise.allSettled`), so the spawn-time seed alone leaves
   * a sibling that spawned clean unprotected against a sibling that reads
   * external content mid-phase. When {@link noteStepTaintLive} arms the
   * accumulator, every live agent's sticky latch is armed too — arming only,
   * never disarming (the one-way rule the compaction path already states).
   * Lazily created by the spawners so the plain `{seeded, earned}` shape of
   * {@link newRunTaint} — which callers and tests compare structurally — is
   * unchanged for runs that never spawn a step.
   */
  live?: Set<TaintPeer>;
  /**
   * The conversation's grant set (PRD connection-attribution A5), the same object the calling
   * agent holds, so every step adds to the conversation that started the run. A run with no
   * calling conversation (a schedule) gets its own set, held for the run only: at its start when
   * its parameters seed `unknown` (`headlessRunTaint`), else at its first step.
   * Optional and filled lazily for the same reason as {@link live}. Read through {@link runGrantSet}.
   */
  grants?: ConversationGrants;
  /** The calling conversation's owner-known targets, read-only and by reference: a step adds
   *  nothing, and its task and what it reads never count. Absent for a run with no calling
   *  conversation: then only a reviewed contract's hosts are owner-known, for its own run. */
  ownerKnown?: import('../core/owner-known-targets.js').OwnerKnownReader | undefined;
  /** The calling conversation's record of what its searches listed, by reference. */
  searchResults?: import('../core/search-result-addresses.js').SearchResultAddresses | undefined;
  /** The calling conversation's record of the files its create calls made, by reference. */
  createdDocuments?: import('../core/created-documents.js').CreatedDocuments | undefined;
  /** The calling conversation's allowed link targets, by reference. A run without a chat has its own, kept under its run id (`runTargetSink`). */
  allowedTargets?: import('../core/allowed-targets.js').AllowedTargets | undefined;
  /** The calling conversation's record that it read outside content, by reference. */
  latch?: import('../core/conversation-latch.js').ConversationLatch | undefined;
  /** The language of the steps' own questions: the calling conversation's. */
  noticeLanguage?: import('../core/notice-language.js').NoticeLanguage | undefined;
  /** The page language of the calling run (`IAgent.runLanguage`): the steps' questions to a person follow it. */
  runLanguage?: import('../core/notice-language.js').NoticeLanguage | undefined;
  /** Told of every send a step refused because the owner did not name its target: the calling
   *  run's, so its result says so. */
  onOriginRefused?: ((refusal: import('../core/origin-notices.js').OriginRefusal) => void) | undefined;
  /** Set for a run nobody watches: a step that was refused a page fails (`watchRefusedReads`).
   *  A nested run shares this object, so its steps fail the same way and with them the step above. */
  failOnRefusedRead?: true | undefined;
  /** The hosts the owner was shown when stamping this workflow's steps, which its steps may read
   *  from without asking (`stampedReadHosts`): set only by the run of a saved workflow whose stamp
   *  holds on the copy it runs, and only for the owner. Never taken from a calling agent, whose
   *  hosts were stamped onto other words ({@link newRunTaint} leaves it out). */
  confirmedReadHosts?: ReadonlySet<string> | undefined;
  /** Set for a run for the owner whose only cause is a saved workflow without a recorded origin
   *  (`seedFromAuthor`): a write its clean-only grant then withholds says that is why, while the run
   *  has read nothing itself. Never taken from a calling agent. */
  unrecordedOrigin?: true | undefined;
  /** Set by a step agent when it refused a write because the grant was withheld only for the
   *  unrecorded origin (`IAgent.noteUnrecordedWithheld`): the run's report then names the way.
   *  Nothing a step reads or returns sets it. */
  unrecordedWithheld?: true | undefined;
  /** With `unrecordedOrigin`: the owner can confirm the workflow as theirs (`origin-confirm.ts`), so
   *  the run's report names that way for writes the grant withheld. Never taken from a calling agent. */
  originConfirmable?: true | undefined;
}

/** A live step agent the run can arm mid-flight — the one capability the
 *  cross-sibling push needs. */
export interface TaintPeer {
  restoreConversationTaint(): void;
}

/** Build a run's taint accumulator, seeded from the calling agent (or clean when headless). */
export function newRunTaint(caller?: (UntrustedSignals & {
  readonly conversationGrants?: ConversationGrants | undefined;
  readonly ownerKnown?: import('../core/owner-known-targets.js').OwnerKnownReader | undefined;
  readonly searchResultAddresses?: import('../core/search-result-addresses.js').SearchResultAddresses | undefined;
  readonly createdDocuments?: import('../core/created-documents.js').CreatedDocuments | undefined;
  readonly allowedTargets?: import('../core/allowed-targets.js').AllowedTargets | undefined;
  readonly conversationLatch?: import('../core/conversation-latch.js').ConversationLatch | undefined;
  readonly noticeLanguage?: import('../core/notice-language.js').NoticeLanguage | undefined;
  readonly runLanguage?: import('../core/notice-language.js').NoticeLanguage | undefined;
  readonly onOriginRefused?: ((refusal: import('../core/origin-notices.js').OriginRefusal) => void) | undefined;
}) | undefined): RunTaint {
  const taint: RunTaint = { seeded: caller ? describeTurnUntrusted(caller) : 'none', earned: 'none' };
  if (caller?.conversationGrants !== undefined) taint.grants = caller.conversationGrants;
  if (caller?.ownerKnown !== undefined) taint.ownerKnown = caller.ownerKnown;
  if (caller?.searchResultAddresses !== undefined) taint.searchResults = caller.searchResultAddresses;
  if (caller?.createdDocuments !== undefined) taint.createdDocuments = caller.createdDocuments;
  if (caller?.allowedTargets !== undefined) taint.allowedTargets = caller.allowedTargets;
  if (caller?.conversationLatch !== undefined) taint.latch = caller.conversationLatch;
  if (caller?.noticeLanguage !== undefined) taint.noticeLanguage = caller.noticeLanguage;
  if (caller?.runLanguage !== undefined) taint.runLanguage = caller.runLanguage;
  if (caller?.onOriginRefused !== undefined) taint.onOriginRefused = caller.onOriginRefused;
  return taint;
}

/** The grant set a run's step agents add to: the calling conversation's, or the run's own. */
export function runGrantSet(taint: RunTaint | undefined): ConversationGrants | undefined {
  if (taint === undefined) return undefined;
  return taint.grants ??= ConversationGrants.detached();
}

/** What a step agent gets for the check before a send: the calling conversation's sources, and
 *  where a target it was not given comes from (the workflow, when its name is known). */
function stepOriginConfig(runTaint: RunTaint | undefined, parentPrompt: SubAgentPromptHandles | undefined): {
  ownerKnown?: import('../core/owner-known-targets.js').OwnerKnownReader;
  searchResultAddresses?: import('../core/search-result-addresses.js').SearchResultAddresses;
  createdDocuments?: import('../core/created-documents.js').CreatedDocuments;
  allowedTargets?: import('../core/allowed-targets.js').AllowedTargets;
  conversationLatch?: import('../core/conversation-latch.js').ConversationLatch;
  noticeLanguage?: import('../core/notice-language.js').NoticeLanguage;
  runLanguage?: import('../core/notice-language.js').NoticeLanguage;
  sendOrigin?: import('../core/origin-notices.js').SendOrigin;
  onOriginRefused?: (refusal: import('../core/origin-notices.js').OriginRefusal) => void;
  confirmedReadHosts?: ReadonlySet<string>;
  unrecordedOrigin?: { holds: () => boolean; withheld: () => void };
} {
  const name = parentPrompt?.workflowName;
  const taint = runTaint;
  return {
    ...(runTaint?.ownerKnown !== undefined ? { ownerKnown: runTaint.ownerKnown } : {}),
    ...(runTaint?.searchResults !== undefined ? { searchResultAddresses: runTaint.searchResults } : {}),
    ...(runTaint?.createdDocuments !== undefined ? { createdDocuments: runTaint.createdDocuments } : {}),
    ...(runTaint?.allowedTargets !== undefined ? { allowedTargets: runTaint.allowedTargets } : {}),
    ...(runTaint?.latch !== undefined ? { conversationLatch: runTaint.latch } : {}),
    ...(runTaint?.noticeLanguage !== undefined ? { noticeLanguage: runTaint.noticeLanguage } : {}),
    ...(runTaint?.runLanguage !== undefined ? { runLanguage: runTaint.runLanguage } : {}),
    ...(runTaint?.onOriginRefused !== undefined ? { onOriginRefused: runTaint.onOriginRefused } : {}),
    ...(runTaint?.confirmedReadHosts !== undefined ? { confirmedReadHosts: runTaint.confirmedReadHosts } : {}),
    // Read when a write is withheld: a page any step read since the run started is a cause of its own.
    // Read when a write is withheld; and the one place a refused write is recorded for the run.
    ...(taint?.unrecordedOrigin === true ? { unrecordedOrigin: { holds: () => taint.earned === 'none', withheld: () => { taint.unrecordedWithheld = true; } } } : {}),
    ...(name !== undefined && name !== '' ? { sendOrigin: { kind: 'workflowRun' as const, name } } : {}),
  };
}

/**
 * Notes, for one step, whether it was refused a page. Per step and not per run: steps of a phase run
 * at the same time, and only the one that was refused fails. What the step spawns reports through the
 * step's agent (`spawn.ts`), so it counts for the step. Every refusal still reaches the run's result.
 */
function watchRefusedReads(runTaint: RunTaint | undefined): {
  readonly config: { onOriginRefused?: (refusal: OriginRefusal) => void };
  outcome(): { readRefused?: true };
} {
  if (runTaint?.failOnRefusedRead !== true) return { config: {}, outcome: () => ({}) };
  let refused = false;
  return {
    config: {
      // A refusal with a reader may be read in a chat as it happens: it fails no step and is not the run's.
      onOriginRefused: (refusal) => {
        if (refusal.reader === true) return;
        if (isRefusedRead(refusal)) refused = true;
        runTaint.onOriginRefused?.(refusal);
      },
    },
    outcome: () => (refused ? { readRefused: true } : {}),
  };
}

/** Whether any signal — seed or step-earned — puts this run on the untrusted side. */
export function runTaintArmed(taint: RunTaint): boolean {
  return taint.seeded !== 'none' || taint.earned !== 'none';
}

/**
 * Fold a finished step's signals into the run accumulator. Only causes the step
 * EARNED itself (marker / external-tool) escalate; 'conversation' is what our own
 * seed reflects back off a fresh step agent and carries no new information.
 */
export function noteStepTaint(taint: RunTaint, stepAgent: UntrustedSignals): void {
  const cause = describeTurnUntrusted(stepAgent);
  if (cause === 'marker') taint.earned = 'marker';
  else if (cause === 'external-tool' && taint.earned !== 'marker') taint.earned = 'external-tool';
}

/**
 * The MID-RUN fold: called from a step's stream handler on every tool event,
 * so an external read escalates the accumulator at the moment it happens —
 * not in the step's `finally`, which for same-phase parallel siblings is too
 * late (all siblings are spawned before any finally runs). On the transition
 * to armed, every LIVE sibling's sticky latch is armed as well, so a sibling
 * already mid-send routes its durable writes to `pending_review` from here on.
 *
 * Why this closes the race completely for the store-then-recall chain: the
 * leak needs sibling A's external content to reach sibling B via the shared
 * memory (A: external read → A: memory_store → B: memory_recall → B: durable
 * write). A's `tool_result` stream event fires before A can dispatch the
 * store, and this fold runs synchronously inside that event — so B is armed
 * strictly before the leaked value is even writable, let alone readable.
 * A `tool_call` event fires before the dispatch arms A's own latch and folds
 * nothing yet; it is included so the hook does not depend on emit order.
 */
export function noteStepTaintLive(taint: RunTaint, stepAgent: UntrustedSignals): void {
  const wasArmed = runTaintArmed(taint);
  noteStepTaint(taint, stepAgent);
  if (!wasArmed && runTaintArmed(taint) && taint.live) {
    for (const peer of taint.live) {
      // Per-peer isolation: a throwing peer must not leave the REMAINING
      // siblings unarmed — the transition fires exactly once (`earned` is set
      // now, so `wasArmed` is true on every later call), so a skipped peer
      // would stay clean for good, and the throw would surface inside the
      // EMITTING step's stream handler. Unreachable for real Agents (the
      // restore is a boolean set), guarded because the failure direction is
      // silent under-tainting.
      try { peer.restoreConversationTaint(); } catch { /* arm the rest */ }
    }
  }
}

/**
 * Per-step live-taint wiring, shared by `spawnViaAgent` and `spawnInline` so
 * the two paths cannot diverge: the stream hook that folds mid-run, the live
 * registration at spawn, and the finally-side release (deregister + the
 * backstop fold for arming sources that emit no tool event, e.g. spawn's
 * child hand-off). The holder exists because the stream handler is an Agent-
 * constructor argument, so the agent binding does not exist yet when the
 * closure is built; events only fire during send(), after `register` ran.
 */
function wireStepTaint(runTaint: RunTaint | undefined): {
  onToolActivity: (() => void) | undefined;
  register: (agent: Agent) => void;
  release: (agent: Agent) => void;
} {
  const holder: { agent?: Agent } = {};
  return {
    onToolActivity: runTaint
      ? () => { if (holder.agent) noteStepTaintLive(runTaint, holder.agent); }
      : undefined,
    register: (agent) => {
      holder.agent = agent;
      if (runTaint) (runTaint.live ??= new Set()).add(agent);
    },
    release: (agent) => {
      runTaint?.live?.delete(agent);
      if (runTaint) noteStepTaintLive(runTaint, agent);
    },
  };
}

/**
 * The chat a run was started from, for private mode. Set by `run_workflow` from the calling
 * agent; absent for a run no chat started (scheduled, headless, the Run button).
 *
 * `skipsCapture` is a function, not a value, and that is the point: private mode can be
 * switched on while a step runs, and a value copied at spawn would keep the step capturing
 * for the rest of its turn. It is the same defect `spawn_agent` had before its child read
 * the parent's flag live.
 *
 * Not carried by {@link RunTaint}: taint is about untrusted content and folds back into the
 * run; this is about whose chat it is and never changes direction.
 */
export interface ChatOrigin {
  /** The chat's thread, which `privateThreadRefusal` looks up as the step's `originThreadId`. */
  readonly threadId: string | undefined;
  /** Whether the chat has private mode on right now. */
  readonly skipsCapture: () => boolean;
  /** The chat run whose turn started the workflow, recorded on the pipeline run so the chat's
   *  footer counts the paid API calls of its steps (`RunHistory.getApiCallsOfRun`). */
  readonly runId?: string | undefined;
}

/**
 * The {@link ChatOrigin} of a calling agent, read live — from the agent's flag AND from the
 * thread row. The row is what the private-mode switch writes, and it outlives the agent: the
 * session rebuilds its agent on a model or thinking change, and the switch then flips the NEW
 * agent while this origin still holds the old one. The flag also carries the global
 * `memory_extraction: false`, which stands a step's capture down as it does the chat's.
 */
export function chatOriginOf(
  agent: Pick<IAgent, 'currentThreadId' | 'originThreadId' | 'skipMemoryExtraction'> & Partial<Pick<IAgent, 'toolContext' | 'currentRunId'>>,
): ChatOrigin {
  const threadId = agent.currentThreadId ?? agent.originThreadId;
  return {
    threadId,
    runId: agent.currentRunId,
    skipsCapture: () => agent.skipMemoryExtraction === true
      || (threadId !== undefined && agent.toolContext?.threadStore?.getThread(threadId)?.skip_extraction === 1),
  };
}

/**
 * Give a step agent its chat's private mode: the thread its memory tools check, and an
 * end-of-turn capture that stops as soon as the chat goes private. The step's own switch
 * still counts for the step, and setting it never reaches the chat. Applied after the
 * Agent is built, as `spawn_agent` does for its child.
 */
export function applyChatOrigin(agent: Agent, origin: ChatOrigin | undefined): void {
  if (!origin) return;
  agent.originThreadId = origin.threadId;
  let stepSkipsCapture = agent.skipMemoryExtraction === true;
  Object.defineProperty(agent, 'skipMemoryExtraction', {
    configurable: true,
    enumerable: true,
    get: (): boolean => stepSkipsCapture || origin.skipsCapture(),
    set: (value: boolean): void => { stepSkipsCapture = value; },
  });
}

/**
 * F1 (PRD-COST-CONTROLS-V2, D1): a pipeline step that declares no tier runs
 * `fast`. A step is a scoped, described unit of work — if neither the step nor
 * its role justifies a premium tier, the default must not supply one silently.
 * The session `default_tier` deliberately does NOT reach steps: an undeclared
 * step inheriting the session's `balanced` is exactly how a 2000-contact
 * pagination loop ran on Sonnet. The main conversation loop keeps its own
 * default; agent-runtime steps keep their declared `AgentDef.defaultTier`.
 */
const UNDECLARED_STEP_TIER: ModelTier = 'fast';

/**
 * The tier an inline step runs on when `step.model` is absent: the role's
 * declared tier, else `fast`. Shared by the spawn path, the runner's budget
 * check, the step-row record and the plan-time estimate so none of the four
 * can disagree about what an undeclared step costs.
 */
export function undeclaredInlineStepTier(step: Pick<ManifestStep, 'role'>): ModelTier {
  return (step.role ? getRole(step.role)?.model : undefined) ?? UNDECLARED_STEP_TIER;
}

/**
 * F2 (PRD-COST-CONTROLS-V2, D2): which tool NAMES an inline step may draw from
 * the parent set. A step that declares `tools` gets exactly the declared names
 * that exist in the inline-safe pool — a declaration can NARROW the pool or opt
 * into `bash`, never widen past the sandbox (destructive opt-ins like
 * `memory_delete` still require a role's allowTools). A step that declares
 * nothing (legacy manifests, hand-written YAML without roles) gets the pool
 * minus `bash`: bash is granted only by declaration, never silently — four
 * unexplainable bash approval dialogs on a customer's pagination step are how
 * this rule got here. A declared EMPTY array is a declaration too — a
 * pure-reasoning step that names zero tools gets zero, not the default pool.
 * A captured replay step's `tool` is always admitted from the pool (the step
 * exists to replay exactly that call). A name from `INLINE_NAMED_ONLY_TOOLS` is
 * admitted only from the declaration, never as a replay tool.
 */
const INLINE_DEFAULT_TOOL_NAMES: ReadonlySet<string> = new Set(
  [...INLINE_CORE_TOOLS].filter(name => name !== 'bash'),
);

export function inlineStepToolNames(step: Pick<ManifestStep, 'tools' | 'tool'>): ReadonlySet<string> {
  const replayTool = step.tool !== undefined && INLINE_CORE_TOOLS.has(step.tool) ? step.tool : undefined;
  if (!step.tools && replayTool === undefined) return INLINE_DEFAULT_TOOL_NAMES;
  const admitted = new Set(
    step.tools ? step.tools.filter(name => INLINE_CORE_TOOLS.has(name) || INLINE_NAMED_ONLY_TOOLS.has(name)) : INLINE_DEFAULT_TOOL_NAMES,
  );
  if (replayTool !== undefined) admitted.add(replayTool);
  return admitted;
}

/**
 * A2 observability: a step's tool calls are recorded under its own
 * `pipeline_step` run id. The runner builds this callback (closing over the
 * step run id + RunHistory + a sequence counter) and threads it into the
 * direct-Agent spawners; `null`/absent = recording disabled (no RunHistory,
 * e.g. ad-hoc tests). Recording is best-effort and never breaks the run.
 */
export type StepToolRecorder = (call: {
  toolName: string;
  inputJson: string;
  outputJson: string;
  durationMs: number;
  isError: boolean;
  /** The write grant that let this call's write through; absent means no grant did (`GrantLift`). */
  grant?: GrantLift | undefined;
  /** Where the call stood toward the run's contract (`CallContract`); absent when the event carried none. */
  contract?: CallContract | undefined;
  /** How the call's filing for the owner's approval ended (`CallFiled`); absent when it filed nothing. */
  filed?: CallFiled | undefined;
  /** The API request the call sent and its cost, from the result event (`CallApiCost`). */
  apiCost?: CallApiCost | undefined;
  /** The connection and grant the call resolved its URL to, from the result event; absent when
   *  nothing was resolved (`CallConnection`). */
  connection?: CallConnection | undefined;
  /** The id of the `tool_use` block this call answers: the result event's own
   *  id, not the id the pairing matched. A required key, so a producer cannot
   *  leave it out by accident; `undefined` only where the event carried none. */
  toolUseId: string | undefined;
}) => void;

/** Bounded, crash-safe JSON for tool-call previews (no PII guarantees here —
 * the inputs are tool arguments already redacted upstream where needed). */
function boundedJson(value: unknown, max = 4000): string {
  if (value === undefined) return '{}';
  try {
    const s = typeof value === 'string' ? value : JSON.stringify(value) ?? 'null';
    return s.length > max ? s.slice(0, max) : s;
  } catch {
    return '"[unserializable]"';
  }
}

/**
 * Build the per-Agent `onStream` handler shared by `spawnInline` /
 * `spawnViaAgent`. It (a) tallies `turn_end` token usage via `onTokens` and
 * (b) — when a recorder is present — captures the step agent's OWN tool calls
 * (`!subAgent`, so forwarded child events aren't double-recorded). Per-Agent
 * closure ⇒ race-safe for parallel STEPS (the global `channels.toolEnd` carries
 * no run id and would mis-attribute concurrent steps).
 *
 * A `tool_result` is paired to its `tool_call` by `toolUseId` AND name, and
 * self-timed. Both, because an id alone is not proven unique: provider-given
 * ids are taken as they come, and a call whose result is never streamed stays
 * pending, so a later call of ANOTHER tool could carry the same id. With the name as well, a pairing is never worse than
 * the name-only FIFO it replaces. An event without an id falls back to that FIFO,
 * and only among calls that carried none.
 */
export function createStepStreamHandler(opts: {
  onTokens: (inputDelta: number, outputDelta: number) => void;
  recordToolCall?: StepToolRecorder | undefined;
  /** Called on every tool event (call AND result) so the spawner can fold the
   *  step's taint into the run accumulator MID-RUN — see {@link noteStepTaintLive}.
   *  Runs for sub-agent events too: a child's taint reaches this step's own
   *  latch via spawn's hand-off, and the fold reads the latch, so the extra
   *  calls are cheap re-checks, never a mis-attribution. */
  onToolActivity?: (() => void) | undefined;
}): (event: StreamEvent) => void {
  const pending: Array<{ name: string; input: unknown; start: number; toolUseId?: string | undefined }> = [];
  return (event: StreamEvent): void => {
    if (event.type === 'turn_end') {
      opts.onTokens(event.usage.input_tokens, event.usage.output_tokens);
      return;
    }
    if (event.type === 'tool_call' || event.type === 'tool_result') {
      opts.onToolActivity?.();
    }
    const record = opts.recordToolCall;
    if (!record) return;
    if (event.type === 'tool_call' && !event.subAgent) {
      pending.push({ name: event.name, input: event.input, start: Date.now(), toolUseId: event.toolUseId });
    } else if (event.type === 'tool_result' && !event.subAgent) {
      // By id and name first. Results arrive in completion order, so pairing two
      // calls of the same tool by name gave each row the other call's input. The
      // name stays in the match because an id can repeat (see the doc above). The
      // name alone is only a fallback for a call that carried no id, and it never
      // takes a call that did: that one belongs to the result bearing its id.
      let idx = event.toolUseId !== undefined ? pending.findIndex(p => p.toolUseId === event.toolUseId && p.name === event.name) : -1;
      if (idx < 0) idx = pending.findIndex(p => p.name === event.name && p.toolUseId === undefined);
      const matched = idx >= 0 ? pending.splice(idx, 1)[0] : undefined;
      record({
        toolName: event.name,
        inputJson: boundedJson(matched?.input),
        outputJson: boundedJson(event.result),
        durationMs: matched ? Math.max(0, Date.now() - matched.start) : 0,
        isError: event.isError === true || event.softFailure === true,
        ...(event.grant !== undefined ? { grant: { ...event.grant } } : {}),
        ...(event.contract !== undefined ? { contract: { ...event.contract } } : {}),
        ...(event.filed !== undefined ? { filed: { ...event.filed } } : {}),
        ...(event.apiCost !== undefined ? { apiCost: { ...event.apiCost } } : {}),
        ...(event.connection !== undefined ? { connection: { ...event.connection } } : {}),
        toolUseId: event.toolUseId,
      });
    }
  };
}

/**
 * Per-pipeline-run sub-agent prompt callbacks + budget tracking.
 * Stitched together by `runManifest` and forwarded into spawners.
 */
export interface SubAgentPromptHandles {
  parentPromptUser?: PromptUserFn | undefined;
  /** The question channel of `ask_user` alone (`Agent.askUserPrompt`), for a step of a
   *  scheduled workflow: the step may ask, but no consent gate in it can use the channel. */
  parentAskUserPrompt?: PromptUserFn | undefined;
  parentPromptTabs?: PromptTabsFn | undefined;
  parentPromptSecret?: PromptSecretFn | undefined;
  /** What a run nobody watches files with (`approval-filing.ts`): set by `runSavedWorkflow` for a
   *  trigger's run alone, never derived from the prompt callbacks, so a run a chat started (its
   *  `run_workflow`) has none. Every step agent of the run, nested ones included, gets it. */
  approvalFiling?: import('../core/approval-filing.js').ApprovalFilingContext | undefined;
  promptBudget?: PromptBudget | undefined;
  /** Name of the workflow whose steps these callbacks serve. Stamped onto every
   *  prompt a step raises so the dialog can say which workflow asked — see
   *  {@link PromptOrigin}. Set by `runManifest`; undefined for callers that
   *  spawn a step outside a manifest. */
  workflowName?: string | undefined;
}

/**
 * Build the per-step Agent prompt callbacks. Wraps the parent callbacks so
 * each prompt is tagged with the originating workflow name, step id and task.
 * Returns undefined for callbacks the parent didn't provide (autonomous run).
 *
 * If a PromptBudget is attached, every successful prompt consumes one slot;
 * once the budget is exhausted the wrapper throws PromptBudgetExceededError
 * which surfaces back to the sub-agent as a tool error — the agent learns
 * to plan within the budget on the next turn.
 */
export function buildSubAgentPromptCallbacks(
  step: ManifestStep,
  parent: SubAgentPromptHandles | undefined,
): { promptUser?: PromptUserFn | undefined; askUserPrompt?: PromptUserFn | undefined; promptTabs?: PromptTabsFn | undefined; promptSecret?: PromptSecretFn | undefined } {
  if (!parent) return {};
  const meta: PromptMeta = { stepId: step.id, stepTask: step.task, workflowName: parent.workflowName };
  const budget = parent.promptBudget;
  // Budget is checked up-front (so a saturated budget rejects without ever
  // touching the parent), then refunded if the parent rejects/aborts —
  // a flaky network can't drain the cap without the user actually seeing
  // a prompt.
  return {
    promptUser: parent.parentPromptUser
      ? async (q, opts, m) => {
          if (budget) budget.consume();
          try {
            return await parent.parentPromptUser!(q, opts, { ...meta, ...m });
          } catch (err) {
            if (budget) budget.refund();
            throw err;
          }
        }
      : undefined,
    askUserPrompt: parent.parentAskUserPrompt
      ? async (q, opts, m) => {
          if (budget) budget.consume();
          try {
            return await parent.parentAskUserPrompt!(q, opts, { ...meta, ...m });
          } catch (err) {
            if (budget) budget.refund();
            throw err;
          }
        }
      : undefined,
    promptTabs: parent.parentPromptTabs
      ? async (qs, m) => {
          if (budget) budget.consume();
          try {
            return await parent.parentPromptTabs!(qs, { ...meta, ...m });
          } catch (err) {
            if (budget) budget.refund();
            throw err;
          }
        }
      : undefined,
    promptSecret: parent.parentPromptSecret
      ? async (n, p, k, m) => {
          if (budget) budget.consume();
          try {
            return await parent.parentPromptSecret!(n, p, k, { ...meta, ...m });
          } catch (err) {
            if (budget) budget.refund();
            throw err;
          }
        }
      : undefined,
  };
}

/** A step's time limit when its manifest sets no `timeout_ms`. The pipeline tool's schema
 *  names it to the model, so both read it from here. */
export const DEFAULT_STEP_TIMEOUT_MS = 1_800_000;

/**
 * A step's time limit, held while the step waits for its owner's answer (PRD 3b-2 G5 (a)). A
 * scheduled workflow's question may wait up to the prompt's TTL, and only one clock may bound
 * that wait; outside a question the limit runs as before, so a step that hangs on anything else
 * still times out. Holds nest: parallel questions of one step keep it held until the last ends.
 */
export class StepTimeout {
  readonly ms: number;
  #remaining: number;
  #armedAt = 0;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #held = 0;
  #fired = false;
  #cleared = false;
  #onFire: (() => void) | undefined;

  constructor(ms: number) {
    this.ms = ms;
    this.#remaining = ms;
  }

  /** Whether the limit ran out. */
  get fired(): boolean { return this.#fired; }

  start(onFire: () => void): void {
    this.#onFire = onFire;
    if (this.#held === 0) this.#arm();
  }

  hold(): void {
    this.#held++;
    if (this.#held > 1 || this.#timer === undefined) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#remaining -= Date.now() - this.#armedAt;
  }

  release(): void {
    if (this.#held === 0) return;
    this.#held--;
    if (this.#held === 0) this.#arm();
  }

  clear(): void {
    this.#cleared = true;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #arm(): void {
    if (this.#cleared || this.#fired || this.#onFire === undefined) return;
    this.#armedAt = Date.now();
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#fired = true;
      this.#onFire?.();
    }, Math.max(0, this.#remaining));
  }
}

/** The step's question channel, holding its time limit while a question waits (G5 (a)). */
export function holdingTimeoutWhileAsking(ask: PromptUserFn | undefined, timeout: StepTimeout): PromptUserFn | undefined {
  if (!ask) return undefined;
  return async (q, opts, meta) => {
    timeout.hold();
    try {
      return await ask(q, opts, meta);
    } finally {
      timeout.release();
    }
  };
}

/** Whether a step keeps a human-in-the-loop tool. With `promptUser` it keeps all of them, as
 *  before: `ask_secret` without `promptSecret` answers with a pointer to Settings rather than
 *  asking, and that answer keeps a model from asking for the key in plain text. With the
 *  question channel alone (a step of a scheduled workflow) it keeps `ask_user` and nothing
 *  else: a scheduled run never asks for a secret. Without either it keeps none. */
export function keepsHumanInTheLoopTool(name: string, parent: SubAgentPromptHandles | undefined): boolean {
  if (parent?.parentPromptUser !== undefined) return true;
  return name === 'ask_user' && parent?.parentAskUserPrompt !== undefined;
}

/** Drops each human-in-the-loop tool the step may not use (`keepsHumanInTheLoopTool`). */
export function stripHumanInTheLoopToolsWithout(tools: ToolEntry[], parent: SubAgentPromptHandles | undefined): ToolEntry[] {
  const drop = (name: string): boolean => isHumanInTheLoopTool(name) && !keepsHumanInTheLoopTool(name, parent);
  if (!tools.some(t => drop(t.definition.name))) return tools;
  return tools.filter(t => !drop(t.definition.name));
}

// The module-level `activePipelineAgents` set and `abortPipelineAgents()` are GONE, for
// the reason given at `AbortScope`: they made any session's abort reach every step agent
// in the process. A step now registers in the scope its caller supplies — threaded as the
// last optional parameter, the same shape `runTaint` already uses here — and a run with no
// session supplies none, which is the honest state and not a process-wide default.

interface GateMeta {
  manifestName: string;
  stepId: string;
  agentName: string;
  runId: string;
}

/**
 * Wrap a ToolEntry handler with gate approval logic.
 * Zero changes to Agent — tool_gates handled entirely here.
 *
 * Spreading `...tool` rather than naming the fields to keep is load-bearing, and the
 * sibling on the session side (`applyPluginToolGate`) carries the receipt: a
 * `{definition, handler}` reconstruction there dropped `endsTurn` once, so a terminal
 * tool never ended its turn, and dropped `detailedGuidance`, so on-use guidance never
 * fired. This function was the same shape — it kept `definition` and `handler` and
 * dropped every other field.
 *
 * On today's path that drop has no named effect: the only caller in this repo wraps the
 * output of `convertAgentTools`, which builds `{definition, handler}` and sets none of
 * ToolEntry's optional fields, so there is nothing here to lose yet. This is a
 * hardening, and what makes it right without a present symptom is where the field set
 * is declared — `ToolEntry` in `types/tools.ts`, not at this call site. A reconstruction
 * here silently decides which fields survive, and that decision has to be re-made
 * correctly every time a field is added; the spread does not.
 *
 * The spread is what covers a field added to ToolEntry LATER; the test only covers the
 * fields that exist today, and no test can cover a wrapper nobody has written yet.
 */
export function wrapWithGate(tool: ToolEntry, gateAdapter: GateAdapter, meta: GateMeta): ToolEntry {
  return wrapHandler(tool, async (input, _agent, run): Promise<string> => {
      const approvalId = await gateAdapter.submit({
        ...meta,
        context: { tool: tool.definition.name, input },
      });
      const decision = await gateAdapter.waitForDecision(approvalId);
      if (decision.status === 'rejected') {
        const reason = decision.status === 'rejected' ? (decision as { reason?: string }).reason : undefined;
        throw new Error(`Tool "${tool.definition.name}" rejected by gate${reason ? `: ${reason}` : ''}`);
      }
      if (decision.status === 'timeout') {
        throw new Error(`Tool "${tool.definition.name}" gate timed out`);
      }
      return run();
  });
}

/**
 * Convert AgentTool[] (from agent definition modules) to ToolEntry[].
 */
export function convertAgentTools(tools: AgentTool[]): ToolEntry[] {
  return tools.map(t => ({
    definition: {
      name: t.name,
      description: t.description,
      input_schema: t.input_schema,
    } as BetaTool,
    handler: async (input: unknown): Promise<string> => {
      const result = await t.execute(input as Record<string, unknown>);
      return typeof result === 'string' ? result : JSON.stringify(result);
    },
  }));
}

/**
 * Model resolution: step.model overrides agentDef.defaultTier.
 * If step.model is a ModelTier key, map it. Otherwise use as full model ID.
 * When maxTier is set (managed hosting), tiers are clamped before resolution.
 */
export function resolveModel(stepModel: string | undefined, defaultTier: ModelTier, maxTier?: ModelTier | undefined): string {
  const provider = getActiveProvider();
  if (!stepModel) {
    const clamped = clampTier(defaultTier, maxTier);
    return getModelId(clamped, provider);
  }
  // Accept a tier name in either the current (fast/balanced/deep) or the legacy
  // Anthropic-brand (haiku/sonnet/opus) form — manifests + inline pipelines
  // persisted before the 2026-05-29 rename store the old names. A genuine
  // model id (normalizeTier → undefined) passes through unchanged so callers
  // can still pin an explicit id like `claude-opus-4-7`.
  const tier = normalizeTier(stepModel);
  if (tier) {
    const clamped = clampTier(tier, maxTier);
    return getModelId(clamped, provider);
  }
  return stepModel;
}

/**
 * Deep-consent parity for pipeline steps (the spawn-side D2 control, applied at
 * the step-resolution sites). A headless (`autonomy: 'autonomous'`) run never
 * executes the deep tier without explicit consent: the spawn gate cannot fire
 * there (the permission-guard check returns null in autonomous), and until this
 * clamp the SAME fan-out expressed as workflow steps bypassed the gate
 * spawn_agent got — a consent boundary a sibling tool bypasses is not a
 * boundary.
 *
 * Returns the (possibly rewritten) `requested` for the caller to hand to
 * `resolveRunModel` — the clamp is a REQUEST rewrite, exactly like spawn's
 * `spec.model = 'balanced'`, NOT a post-hoc substitution of the resolved pair.
 * That distinction is load-bearing: resolveRunModel re-applies `maxTier` +
 * `blockedModelIds` to the rewritten request, so the consent clamp can never
 * land a step ABOVE the tenant ceiling or on a blocked model (a substituting
 * clamp would have).
 *
 * Two paths, mirroring `specResolvesDeep` + the spawn handler in spawn.ts:
 *  1. a SUBSTITUTABLE deep request — `step.model` naming the deep tier (or its
 *     legacy alias), or a deep default reaching an undeclared step (including
 *     `model: ''`, which resolveRunModel already treats as "no override") — is
 *     rewritten down to `balanced`.
 *  2. a deep-band RAW model id pins a specific endpoint and cannot be
 *     substituted down, so it is REFUSED headless — the same rule the spawn
 *     profile guard applies. Unknown-band ids are deliberately PASSED: they are
 *     overwhelmingly self-host pins (local gateways absent from
 *     MODEL_CAPABILITIES), the per-step cost guard still bounds them, and
 *     refusing them would break every existing autonomous workflow on a local
 *     model. (The spawn profile rule treats unknown as deep because profiles
 *     are operator-managed entries; a step pin is not.)
 *     What "unknown" must NOT cover is a REGISTERED deep model wearing a date
 *     suffix — see {@link modelIdIsDeepBand}.
 *
 * Interactive requests are returned UNCHANGED: clamping interactively would
 * silently change runs a user is watching.
 */
export function headlessStepModelOverride(
  requested: string | undefined,
  defaultTier: ModelTier,
  autonomy: AutonomyLevel | undefined,
): string | undefined {
  if (autonomy !== 'autonomous') return requested;
  // Same empty-string coercion resolveRunModel applies: `model: ''` is
  // type-legal and means "no override", so the deep DEFAULT must reach it.
  const req = requested ? requested : undefined;
  if (req !== undefined) {
    const requestedTier = normalizeTier(req);
    if (requestedTier === undefined) {
      // A raw id: only a REGISTERED deep band refuses headless (see note above),
      // where "registered" tolerates a dated snapshot suffix.
      if (modelIdIsDeepBand(req)) {
        const shownId = req.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 80);
        throw new Error(
          `Step model "${shownId}" is in the deep cost band and cannot run autonomously without explicit consent — a specific model id pins an endpoint and cannot be substituted down to balanced. Run this workflow interactively (where you can approve it), or declare the step's model as a tier (fast/balanced) instead.`,
        );
      }
      return req;
    }
    if (requestedTier !== 'deep') return req;
    return 'balanced';
  }
  return defaultTier === 'deep' ? 'balanced' : req;
}

/**
 * Resolve the per-step Agent wire + creds for an already-resolved tier under the
 * active routing mode. In STANDARD mode (no hybrid tier_set) the result is
 * `crossProviderSlot:false` and the caller keeps its base `config.*` values, so
 * the built Agent is BYTE-IDENTICAL to pre-hybrid behavior. Under a hybrid
 * tier_set with a cross-provider slot for `tier`, the slot drives provider +
 * model + creds so the step lands on the right wire instead of silently running
 * on base (or 404-ing on a model/endpoint mismatch — the #66 pipeline gap).
 *
 * `resolveKey` reads the provider key from env + config (the orchestrator has no
 * SecretStore in scope — unlike spawn.ts, which binds it to the parent agent's
 * vault). It is consulted ONLY on the cross-provider path (`crossProviderSlot`),
 * never in standard mode, so it can never perturb byte-parity. It matters only
 * for a SAME-provider keyless cross slot (one that carries just an api_base_url):
 * `enrichTierSetCreds` injects the key for cross-DIFFERENT-provider slots at
 * config-load, so `hybrid.apiKey` is already populated there and the fallback
 * short-circuits. In the same-provider case `config.api_key` IS the base key, so
 * the fallback lends it only to the base provider — never to a different one.
 */
/**
 * Exported ONLY so a test can pin that the slot's endpoint reaches the key
 * resolver. It cannot be guaranteed by types: TypeScript happily assigns a
 * one-parameter closure where a two-parameter one is expected, so a `(provider)`
 * signature silently drops `apiBaseURL` and resolves against the base endpoint —
 * which is exactly how a Groq slot came to be handed a Mistral key. The compiler
 * will never catch that. A test has to.
 */
export function resolveStepSlotCreds(config: LynoxUserConfig, tier: ModelTier): ReturnType<typeof resolveCrossProviderSlotCreds> {
  const baseProvider = config.provider ?? getActiveProvider();
  // `apiBaseURL` is the SLOT's endpoint, which is not necessarily the base one —
  // a hybrid slot may point at a different vendor entirely. Declaring the closure
  // with only `(provider)` silently drops it (TS allows lower arity), which would
  // resolve the key against the BASE endpoint and hand, say, a Mistral key to a
  // Groq slot. Take it explicitly.
  const resolveKey = (provider: LLMProvider, apiBaseURL?: string): string | undefined => {
    const endpoint = apiBaseURL ?? config.api_base_url;
    const resolved = resolveProviderApiKey({ provider, apiBaseURL: endpoint, secretStore: undefined, userConfig: config });
    if (resolved) return resolved;

    // Legacy `config.api_key` fallback. It used to be safe to lend it whenever
    // the slot named the BASE provider — "same provider" then implied "same
    // endpoint". Presets break that: a Groq slot and a Mistral base are both
    // `provider: 'openai'`. So require the endpoint to match too, or the legacy
    // key walks straight into the leak this whole change closes.
    const sameEndpoint = endpoint === config.api_base_url;
    return (provider === baseProvider && sameEndpoint) ? config.api_key : undefined;
  };
  return resolveCrossProviderSlotCreds(tier, baseProvider, resolveKey);
}

/** What a step spawn returns. `reportedFailure`: the step's agent called its `fail_step`, with
 *  this (sanitised) reason — the runner fails the step after stamping its cost. */
export interface StepSpawnResult {
  result: string;
  tokensIn: number;
  tokensOut: number;
  durationMs: number;
  reportedFailure?: string | undefined;
  /** The step was refused a page in a run nobody watches (`watchRefusedReads`). */
  readRefused?: true | undefined;
  /** A replaying step that did not make its recorded call — the runner fails it after stamping
   *  its cost (`StepReplayRefusedError`). */
  replayRefused?: ReplayRefusal | undefined;
}

/**
 * Spawn a real agent for a manifest step and capture token usage.
 */
export async function spawnViaAgent(
  step: ManifestStep,
  agentDef: AgentDef,
  stepContext: Record<string, unknown>,
  config: LynoxUserConfig,
  gateAdapter: GateAdapter | undefined,
  runId: string,
  autonomy?: import('../types/index.js').AutonomyLevel | undefined,
  parentPrompt?: SubAgentPromptHandles | undefined,
  userTimezone?: string | undefined,
  capabilityContract?: CapabilityContract | undefined,
  stepRunId?: string | undefined,
  recordToolCall?: StepToolRecorder | undefined,
  secretStore?: SecretStoreLike | undefined,
  runTaint?: RunTaint | undefined,
  /** The session whose abort may reach this step, if any — see `AbortScope`. */
  abortScope?: AbortScope | undefined,
  /** Who started the run; the step agent is built for it (PRD customer-granted-operator-access
   *  D1, §3.13 E5). After `abortScope` for the reason given there. Absent = the owner. */
  principal?: RequestPrincipal | undefined,
  /** The engine's ToolContext, handed to the step agent as `spawnInline` does. Last because
   *  it was added last; absent = the Agent builds an empty one. */
  parentToolContext?: ToolContext | undefined,
  /** The chat the run was started from, for private mode — see {@link ChatOrigin}. Last for
   *  the reason given above; absent = no chat. It changes nothing observable today: this agent
   *  has no `memory`, so its capture stands down as `no_memory`, and an `AgentTool` is handed
   *  its input only, never the agent. Applied anyway so the two step paths cannot diverge. */
  chatOrigin?: ChatOrigin | undefined,
  /** The review of the chat run that started the workflow, as its writer view; absent = none. */
  parentChangeset?: ChangesetWriter | undefined,
  /** The run's tally of overwritten data-table rows (`SessionCounters.dataStoreOverwrites`), so
   *  every step counts into the same one; absent = this step's own. */
  overwriteTally?: { count: number } | undefined,
): Promise<StepSpawnResult> {
  let tokensIn = 0;
  let tokensOut = 0;
  const startTime = Date.now();

  // A role that states anything about the child's tools cannot be honoured on THIS
  // runtime, so it is refused.
  //
  // The grant here is `convertAgentTools(agentDef.tools)` — module-provided functions
  // rather than registry entries, so a role's grant is a list of REGISTRY names about a
  // namespace that belongs to the definition. Of the three ways to respond, refusing is
  // the only one that leaves the author informed: granting the definition's tools would
  // carry a label the grant does not support, and withholding them would leave a step
  // that runs and does nothing.
  //
  // Keyed on the stated GRANT rather than on `readOnly` since 2026-10-01. The flag was
  // never what made a grant unapplicable here — `creator` denying `bash` and `collector`
  // naming an allowlist make the same promise about the child's tools, and this runtime
  // can keep none of the three. A name-wise subtraction over a foreign namespace would
  // be the worst of the responses rather than a partial one: it binds the NAME and
  // reports the capability.
  //
  // This discards a part of the role the runtime COULD honour — model, effort, autonomy
  // — and does so on purpose: those are visible in the manifest next to the step, and
  // the tool promise is the part a reader cannot check there. `role` is permitted on any
  // `ManifestStep`, and this repo holds no manifest that declares one on
  // `runtime: 'agent'` — it holds no manifests at all, they are user-supplied, which is
  // the stronger statement and the honest one: the whole reach of this refusal is in
  // trees nobody here can grep. It lands loudly, with the remedy in the message.
  const declaredRole = step.role ? getRole(step.role) : undefined;
  // A name no role has is refused here as it is on the inline runtime (below) and in
  // `spawn_agent`. Without it a TYPO reached the refusal as `declaredRole === undefined`,
  // which reads as "states nothing about tools" — so the step ran with the definition's
  // tools, and the author who wrote `role: 'reseacher'` was told nothing. The one
  // outcome this block exists to prevent, reached through a misspelling of the thing
  // that prevents it.
  if (step.role !== undefined && declaredRole === undefined) {
    throw new Error(`Unknown role "${step.role}" on step "${step.id}". Available roles: ${getRoleNames().join(', ')}.`);
  }
  const statedGrant = declaredRole === undefined ? null : statedToolGrant(declaredRole);
  if (statedGrant !== null) {
    throw new Error(
      `Step "${step.id}" declares the role "${step.role ?? ''}" on the agent runtime, `
      + `which grants the agent definition's own tools — and that role ${statedGrant}, `
      + `which cannot be applied to them: the names there are the definition's own, so a `
      + `name-wise subtraction would bind the name and not the capability. Use `
      + `runtime: 'inline' for a role with a tool grant, or drop the role from this step.`,
    );
  }

  // Single chokepoint: override gate (now a pass-through, D8) + clamp to
  // max_tier + map to the provider's id. The clamp is the cost cap that applies.
  // Headless deep-consent parity: the step-side twin of spawn's D2 clamp, as a
  // REQUEST rewrite BEFORE resolution — resolveRunModel then re-applies the
  // tenant ceiling + model blocklist to the rewritten request, so the consent
  // clamp can never land a step above max_tier or on a blocked model.
  const runModel = resolveRunModel({
    requested: headlessStepModelOverride(step.model, agentDef.defaultTier, autonomy),
    defaultTier: agentDef.defaultTier,
    accountTier: config.account_tier,
    maxTier: config.max_tier,
    blockedModelIds: config.blocked_model_ids,
    provider: getActiveProvider(),
  });
  const model = runModel.modelId;
  // #66: steer this step by the hybrid tier_set. Standard mode (no tier_set) →
  // crossProviderSlot=false → the base config.* values below are byte-identical
  // to before; a cross-provider slot drives the wire + creds so the step lands
  // on the right provider/model instead of running on base (or 404-ing).
  const creds = resolveStepSlotCreds(config, runModel.tier);
  // A config overlay from a profiled caller pins the model to its endpoint (core/profile-pair.ts).
  const pinnedModel = creds.crossProviderSlot ? undefined : pinnedModelOfConfig(config);
  const agentModel = creds.crossProviderSlot ? creds.model : (pinnedModel ?? model);

  let tools = convertAgentTools(agentDef.tools ?? []);

  // Wrap tool_gates entries with approval logic
  if (gateAdapter && step.tool_gates?.length) {
    const meta: GateMeta = {
      manifestName: stepContext['_manifestName'] as string ?? '',
      stepId: step.id,
      agentName: step.agent,
      runId,
    };
    tools = tools.map(t =>
      step.tool_gates!.includes(t.definition.name) ? wrapWithGate(t, gateAdapter, meta) : t,
    );
  }

  // Strip each human-in-the-loop tool the step may not use (`keepsHumanInTheLoopTool`): all of
  // them in an autonomous run, all but ask_user in a scheduled workflow that may ask.
  tools = stripHumanInTheLoopToolsWithout(tools, parentPrompt);

  // Honour user-disabled tools (Settings → Integrations → Tool Toggles).
  // Pipeline steps were previously bypassing this gate — see #401 follow-up.
  const disabledTools = config.disabled_tools ?? [];
  if (disabledTools.length > 0) {
    const disabled = new Set(disabledTools);
    tools = tools.filter(t => !disabled.has(t.definition.name));
  }

  // The step's own fail_step, after every filter above, on this step's list only: `tools` is a new
  // array built from the definition, which is shared by every run that loads it and stays as it is.
  // A definition tool of the same name is refused, not shadowed.
  refuseFailStepCollision(step.id, tools.map(t => t.definition.name));
  const failStep = createFailStepTool();
  tools = [...tools, failStep.entry];

  // Resolve thinking from step hint, fallback to adaptive. The legacy
  // `'enabled'` hint maps to adaptive: the manual `{type:'enabled',
  // budget_tokens}` shape 400s on Sonnet 5 / Opus 4.7+ (manual extended
  // thinking removed in the 4.7/5 generation); adaptive is safe on 4.6 too.
  const thinking: ThinkingMode = step.thinking === 'disabled'
    ? { type: 'disabled' }
    : { type: 'adaptive' };

  const promptCallbacks = buildSubAgentPromptCallbacks(step, parentPrompt);
  const stepTimeout = new StepTimeout(step.timeout_ms ?? DEFAULT_STEP_TIMEOUT_MS);
  const taintWiring = wireStepTaint(runTaint);
  const reads = watchRefusedReads(runTaint);

  const agent = new Agent({
    // By reference: what this step fetches is in the run's set before a later step writes.
    conversationGrants: runGrantSet(runTaint),
    // The calling conversation's owner-known targets and its record of outside reads, by
    // reference and read-only; a step's own task adds nothing.
    ...stepOriginConfig(runTaint, parentPrompt),
    ...reads.config,
    name: step.agent,
    language: config.language,
    // The review of the chat that started the workflow: the step's writes are in it.
    changesetManager: parentChangeset,
    model: agentModel,
    modelPinnedByProfile: pinnedModel !== undefined,
    // A2: ground the named-agent pipeline path too. Prepend the block to the
    // agent definition's prompt (or use it standalone when none is defined).
    // A step the network settings keep off the web is told so, as a spawned child is
    // (`withNoWebSentence`). Read from the step's tools without its own fail_step, which is the
    // engine's and reaches nothing: counted among the definition's tools it would always read as one
    // that runs its own code.
    systemPrompt: withNoWebSentence(`${agentDef.systemPrompt
      ? `${GROUNDING_PROMPT_BLOCK}\n\n${agentDef.systemPrompt}`
      : GROUNDING_PROMPT_BLOCK}\n\n${FAIL_STEP_PROMPT}`, tools.filter(t => t !== failStep.entry), parentToolContext, { step: true, ownCodeTools: true }),
    tools,
    stepFailTool: failStep.entry,
    thinking,
    // Default 'high' matches agent.ts:271 main-agent default (non-Haiku,
    // non-custom-proxy). Pre-2026-05-24 the orchestrator defaulted to 'medium'
    // here while the main-agent defaulted to 'high' — silent split that
    // contradicted the "Gründlich (empfohlen)" UI label.
    effort: step.effort ?? config.effort_level ?? 'high',
    maxIterations: 10,
    excludeTools: disabledTools,
    maxContextWindowTokens: config.max_context_window_tokens,
    costGuard: { maxBudgetUSD: runModel.tier === 'deep' ? 10 : 2, maxIterations: 10 },
    // #66: a cross-provider hybrid slot drives creds from the slot; standard mode
    // (crossProviderSlot=false) keeps the base config.* values → byte-parity.
    apiKey: creds.crossProviderSlot ? creds.apiKey : config.api_key,
    apiBaseURL: creds.crossProviderSlot ? creds.apiBaseURL : config.api_base_url,
    provider: creds.crossProviderSlot ? creds.provider : config.provider,
    gcpProjectId: config.gcp_project_id,
    gcpRegion: config.gcp_region,
    openaiModelId: creds.crossProviderSlot ? creds.openaiModelId : config.openai_model_id,
    autonomy,
    capabilityContract,
    // One flag governs the whole run: a step on a DK-on tenant must stand its
    // legacy end-of-turn extraction down exactly like the main agent and
    // spawned children do (spawn.ts threads the same flag). This path builds
    // the agent without `memory`, so the extractor is inert here either way —
    // the flag rides along so the two step paths cannot diverge.
    durableMemoryEnabled: config.durable_memory_enabled === true,
    // Share the parent agent's SecretStore so this step's tools resolve
    // `secret:NAME` refs against the vault AND the fail-loud unresolved-secret
    // guard (agent.ts) fires. Without it the whole secret block is skipped: the
    // literal `secret:NAME` is sent to the external service and the model then
    // papers over the empty/4xx result. Mirrors spawn.ts threading it for
    // `spawn_agent`. Undefined for callers that supply none → unchanged.
    secretStore,
    // A2: the step's own run id (reuses the Agent's `currentRunId` attribution
    // tag), so an isDangerous guard decision during this step is stamped onto
    // the append-only audit with the run it occurred in.
    currentRunId: stepRunId,
    // Counters of its own, as before, but the run's one tally of overwritten table rows.
    sessionCounters: { httpRequests: 0, writeBytes: 0, costUSD: 0, ...(overwriteTally !== undefined ? { dataStoreOverwrites: overwriteTally } : {}) },
    // The engine's context, as for an inline step. Without it the Agent builds an empty
    // one: its guard decisions reach no audit trail, its helper model calls go unmetered,
    // and it sees no API profiles. (The definition's own tools are called with their input
    // only and never read it.)
    toolContext: parentToolContext,
    promptUser: promptCallbacks.promptUser,
    askUserPrompt: holdingTimeoutWhileAsking(promptCallbacks.askUserPrompt, stepTimeout),
    promptTabs: promptCallbacks.promptTabs,
    promptSecret: promptCallbacks.promptSecret,
    approvalFiling: parentPrompt?.approvalFiling,
    userTimezone,
    // Inherited, so anything THIS step spawns is reachable by the same abort.
    abortScope,
    // And the run's principal, so a mandate's step runs under the mandate's lock. Absent is the
    // public API's owner, resolved here so the agent is never handed an undefined one (1173).
    principal: principal ?? OWNER_PRINCIPAL,
    // A workflow step writes as the workflow, never as the owner who started or saved it.
    writeAuthor: workflowAuthorTag(stepRunId),
    onStream: createStepStreamHandler({
      onTokens: (i, o) => { tokensIn += i; tokensOut += o; },
      recordToolCall,
      onToolActivity: taintWiring.onToolActivity,
    }),
  });

  failStep.attach(agent);
  // Register as a LIVE peer so a same-phase parallel sibling's external read
  // arms this agent mid-run (the spawn-time seed below covers only taint that
  // existed BEFORE this step spawned).
  taintWiring.register(agent);
  applyChatOrigin(agent, chatOrigin);
  // Cross-step taint seed (mirror of spawn.ts's parent→child seed): once the
  // run's accumulator is armed — by the caller's own taint or by an earlier
  // step reading external content — this step starts with its STICKY latch
  // armed, so a durable write inside it routes to pending_review instead of
  // landing active. `restoreConversationTaint`, never `noteUntrustedData`: the
  // step inherited the taint, it did not read external content itself, and the
  // run-scoped marker is what the review chip REPORTS as the cause.
  if (runTaint && runTaintArmed(runTaint)) {
    agent.restoreConversationTaint();
  }
  const timeoutMs = stepTimeout.ms;
  stepTimeout.start(() => { agent.abort(); });
  try {
    // ⛔ INSIDE the try, paired with the `finally` that removes it. Outside it, a throw
    // in the lines between add and try left a dead agent in a set that lives as long as
    // the SESSION — nothing bulk-clears it, so it would be aborted again at every later
    // stop. No-op while no producer supplied a scope; live now that they do.
    abortScope?.members.add(agent);
    // Sub-agent gets the same per-turn time anchor as top-level chat,
    // so a pipeline step that schedules "in 5 min" via run_at lands at
    // wallclock + 5 min, not session-start + 5 min.
    const result = await agent.send(withCurrentTimePrefix(JSON.stringify(stepContext), userTimezone));
    const reportedFailure = failStep.reported();
    if (reportedFailure !== undefined) {
      return { result: '', tokensIn, tokensOut, durationMs: Date.now() - startTime, reportedFailure, ...reads.outcome() };
    }
    if (stepTimeout.fired) {
      throw new Error(`Step "${step.id}" timed out after ${timeoutMs}ms`);
    }
    return { result, tokensIn, tokensOut, durationMs: Date.now() - startTime, ...reads.outcome() };
  } catch (err) {
    // The step's fail_step aborted its agent: the abort is the report, not an error. Read before
    // the timeout, since a report that came first is what the step said.
    const reportedFailure = failStep.reported();
    if (reportedFailure !== undefined) {
      return { result: '', tokensIn, tokensOut, durationMs: Date.now() - startTime, reportedFailure, ...reads.outcome() };
    }
    // A timeout aborts the agent mid-send → send() now THROWS RunAbortedError
    // instead of returning ''; surface the clearer "timed out" message. Any
    // other abort/error (e.g. the parent workflow was stopped) propagates as-is
    // so the step is recorded as interrupted/failed, not a silent empty success.
    if (stepTimeout.fired) {
      throw withStepSpend(new Error(`Step "${step.id}" timed out after ${timeoutMs}ms`), tokensIn, tokensOut, stoppedCallUsd(agent));
    }
    throw withStepSpend(err, tokensIn, tokensOut, stoppedCallUsd(agent));
  } finally {
    stepTimeout.clear();
    abortScope?.members.delete(agent);
    // Deregister + fold what this step SAW into the run accumulator — in
    // finally, because a step that read external content and then failed/timed
    // out still read it, and under on_failure:'continue' later steps still
    // run. Over-taints only in the safe direction. The fold stays alongside
    // the mid-run one as the backstop for arming sources that emit no tool
    // event (e.g. spawn's child hand-off).
    taintWiring.release(agent);
  }
}

/** The name of a workflow step's own tool for reporting that it could not complete its task. */
export const FAIL_STEP_TOOL_NAME = 'fail_step';
/** Longest reason kept from a `fail_step` call, in characters. */
export const FAIL_STEP_REASON_MAX = 500;
/**
 * The text both step runtimes append to the step agent's system prompt. The line between a
 * finding and a failure is the task's goal: a check's negative answer completes it, a fetch that
 * did not succeed does not (eval r4). The verify check wins over the negative answer.
 */
export const FAIL_STEP_PROMPT = `If you could not complete the task, or its "verify" check is not met, call ${FAIL_STEP_TOOL_NAME} with a short reason: that ends this step as failed, and nothing else you call in the same response runs. Judge by the task's goal. If it asks you to find out or check something, the finding completes it, even a negative one ("no results", "0 orders", or "not reachable" when it asks whether something is reachable): report it and do not call ${FAIL_STEP_TOOL_NAME}, unless its verify check is not met. If it needs something to succeed (fetch data to use or report, send, write, create) and that did not succeed when it was needed, call ${FAIL_STEP_TOOL_NAME}, even if you can describe the failure. Do not call it when an error was expected and you handled it the way the task intends.`;

/**
 * The reason of a `fail_step` call, as it is stored: model text, so control characters become
 * spaces, invisible characters are removed, runs of whitespace collapse, and it is cut to
 * {@link FAIL_STEP_REASON_MAX} characters (whole code points). Empty → a fixed placeholder.
 */
export function sanitizeFailStepReason(raw: unknown): string {
  const text = typeof raw === 'string' ? raw : '';
  // eslint-disable-next-line no-control-regex
  const cleaned = stripHidden(text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')).replace(/\s+/g, ' ').trim();
  if (cleaned === '') return 'No reason given.';
  const points = [...cleaned];
  return points.length > FAIL_STEP_REASON_MAX ? `${points.slice(0, FAIL_STEP_REASON_MAX).join('')}…` : cleaned;
}

/** A step's own `fail_step` tool: one per step spawn, never registered anywhere else. */
export interface FailStepTool {
  /** The entry handed to the step agent, and to it as `stepFailTool` — matched by identity. */
  readonly entry: ToolEntry;
  /** Bind the agent this tool ends. A call from any other agent is refused and ends nothing. */
  attach(agent: Agent): void;
  /** The reported reason, once the step's agent called the tool; undefined until then. */
  reported(): string | undefined;
}

/**
 * Build a fresh `fail_step` for one step spawn. The handler records the reason (first call wins)
 * and aborts the step's agent, so the call is the step's last word: the spawn reads the reason
 * back after the abort and returns it as `reportedFailure`; the runner then fails the step.
 */
export function createFailStepTool(): FailStepTool {
  let reason: string | undefined;
  let owner: Agent | undefined;
  const entry: ToolEntry = {
    definition: {
      name: FAIL_STEP_TOOL_NAME,
      description: 'Report that this workflow step could not complete its task (or its verify check is not met). Ends the step as failed. Not for an error the task expected and you handled as it intends.',
      input_schema: {
        type: 'object' as const,
        properties: {
          reason: { type: 'string', description: 'One or two sentences: what could not be done, and why.' },
        },
        required: ['reason'],
      },
    },
    handler: async (input: unknown, agent: IAgent): Promise<string> => {
      // The agent must be the one this tool is bound to, and it must hold this entry as its own:
      // only then does the call end the step (the agent's flag is set here, before the abort).
      if (owner === undefined || agent !== owner || !owner.markStepFailReported(entry)) {
        return 'Error: fail_step is not available to this agent.';
      }
      if (reason === undefined) {
        const raw = input !== null && typeof input === 'object' ? (input as { reason?: unknown }).reason : undefined;
        reason = sanitizeFailStepReason(raw);
      }
      owner.abort();
      return 'Recorded: this step is reported as failed. Stop here.';
    },
    // The reason is stored (errorText, the run's error): a `secret:NAME` in it stays the
    // reference, never the value it would resolve to.
    secretRefs: 'verbatim',
  };
  return {
    entry,
    attach: (agent) => { owner = agent; },
    reported: () => reason,
  };
}

/**
 * A step's tools must not already hold a tool named `fail_step` (a plugin's, an MCP server's, a
 * profile's): the step's own would be shadowed by it, or shadow it. Refused, never resolved
 * silently.
 */
function refuseFailStepCollision(stepId: string, names: Iterable<string>): void {
  for (const name of names) {
    if (name === FAIL_STEP_TOOL_NAME) {
      throw new Error(
        `Step "${stepId}" has a tool named "${FAIL_STEP_TOOL_NAME}" from its tool set, which is the `
        + `name of the step's own tool for reporting a failure. Rename or remove that tool for this step.`,
      );
    }
  }
}

/**
 * Build the literal-replay instruction for a captured step. Given the captured
 * tool name + (param-substituted) input object, produces a task that pins the
 * step agent to executing exactly that call — the determinism seam that
 * replaces re-interpreting `description` prose. The prose is appended as
 * read-only context so the agent knows what the call is for. Pure + exported
 * for unit testing.
 */
export function buildReplayInstruction(
  tool: string,
  inputTemplate: Record<string, unknown>,
  description: string | undefined,
): string {
  const lines = [
    'Execute exactly this tool call and return its result. Do not add, omit, rename, or reinterpret any argument, and do not call any other tool first or instead.',
    `Tool: ${tool}`,
    // A character that renders as nothing is written as its escape: the same JSON to the tool,
    // and no instruction the model reads but nobody sees (an imported workflow's arguments).
    `Input (JSON): ${escapeHiddenInJson(JSON.stringify(inputTemplate))}`,
  ];
  const trimmed = description?.trim();
  if (trimmed) {
    lines.push(`(Context — what this step accomplishes: ${trimmed})`);
  }
  return lines.join('\n');
}

/** Whether two inputs are the same value: an object key whose value is undefined counts as absent, key order does not count. */
function sameInput(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => sameInput(v, b[i]));
  }
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const keys = (r: Record<string, unknown>): string[] => Object.keys(r).filter((k) => r[k] !== undefined).sort();
  const ka = keys(ra);
  const kb = keys(rb);
  return ka.length === kb.length && ka.every((k, i) => k === kb[i] && sameInput(ra[k], rb[k]));
}

/**
 * Whether a call a replaying step makes is the recorded call: the same input, every field —
 * address, method, headers, body, a command — with one allowance, the method, which is compared
 * without case and whose absence is the request tool's own default, GET. `recorded` is the input
 * this run rendered from the step's template; both are read as written, a `secret:NAME`
 * reference unresolved. Pure + exported for unit testing.
 */
export function replayCallMatches(recorded: Record<string, unknown>, input: unknown): boolean {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return false;
  const method = (v: unknown): unknown => (v === undefined ? 'GET' : typeof v === 'string' ? v.trim().toUpperCase() : v);
  const call = input as Record<string, unknown>;
  return method(recorded['method']) === method(call['method'])
    && sameInput({ ...recorded, method: undefined }, { ...call, method: undefined });
}

/**
 * What a replaying step's tool answers for a call that is not the recorded one. The model reads it;
 * the run shows the step's own last answer, so it names the way on for the owner too.
 */
export const REPLAY_CALL_MOVED_REFUSAL =
  'Not run: this workflow step repeats one recorded call, and this call is not that call. '
  + 'Make exactly the recorded call. If it no longer fits, end the step and say why. '
  + 'The owner can change this step under Workflows, with Edit on this workflow.';

/** What a replaying step's tool answers when its recording holds no call to repeat (an empty input). */
export const REPLAY_NO_CALL_REFUSAL =
  'Not run: this workflow step repeats a recorded call, and the recording carries no call. '
  + 'End the step and say so. The owner can change this step under Workflows, with Edit on this workflow.';

/**
 * `entry` for a replaying step: a call that is not the recorded one is refused before anything of
 * it runs (`ToolEntry.admitCall`, asked by `Agent` before its gates). Compared as written, in the
 * form the recording has: a `secret:NAME` reference must be the same reference, never resolved
 * here — a value is never compared, so no call can learn one by being let through. A recording
 * with no input holds no call, and every call is refused with that reason (`spawnInline` fails such a
 * step before an agent is built; the refusal stays so the tool never admits a call on one). `tally` keeps what the
 * check answered, so a step that was only refused fails (`StepSpawnResult.replayRefused`).
 */
function heldToRecordedCall(entry: ToolEntry, recorded: Record<string, unknown>, tally: ReplayTally): ToolEntry {
  const empty = Object.keys(recorded).length === 0;
  return {
    ...entry,
    admitCall: (input) => {
      const refusal = empty ? REPLAY_NO_CALL_REFUSAL : replayCallMatches(recorded, input) ? null : REPLAY_CALL_MOVED_REFUSAL;
      if (refusal === null) tally.admitted = true; else tally.refused = true;
      return refusal;
    },
  };
}

/** What a replaying step's held tool answered in one spawn: whether a call was let through, and
 *  whether one was refused. One per `spawnInline` call, so a retry starts empty. */
interface ReplayTally { admitted: boolean; refused: boolean }

/**
 * Spawn an inline agent from a task description (no disk agent def needed).
 * Inherits parent tools minus recursion-prone ones.
 */
export async function spawnInline(
  step: ManifestStep,
  stepContext: Record<string, unknown>,
  config: LynoxUserConfig,
  parentTools: ToolEntry[],
  autonomy?: import('../types/index.js').AutonomyLevel | undefined,
  parentToolContext?: ToolContext | undefined,
  parentPrompt?: SubAgentPromptHandles | undefined,
  userTimezone?: string | undefined,
  parentMemory?: IMemory | null | undefined,
  capabilityContract?: CapabilityContract | undefined,
  stepRunId?: string | undefined,
  recordToolCall?: StepToolRecorder | undefined,
  secretStore?: SecretStoreLike | undefined,
  runTaint?: RunTaint | undefined,
  parentActiveScopes?: import('../types/index.js').MemoryScopeRef[] | undefined,
  /**
   * The session whose abort may reach this step, if any — see `AbortScope`.
   *
   * ⛔ LAST in the list, and that is not cosmetic: these are POSITIONAL parameters, so a
   * new one inserted between two existing ones re-binds every caller that stops short of
   * it. Measured: putting it before `parentActiveScopes` makes `tsc` refuse it with two
   * errors, and fails the tests that assert the sibling field arrives.
   *
   * ⚠ Two corrections to earlier versions of this sentence, kept because both are the
   * same mistake: it said the re-binding was "silent" (the type system catches the shape
   * — what it cannot catch is a caller that stops short on purpose), and it named a test
   * COUNT that the very commit rewriting it invalidated by adding another such test. A
   * number in a comment is a claim with no mechanism behind it; the compiler error is the
   * part that holds.
   */
  abortScope?: AbortScope | undefined,
  /** Who started the run; the step agent is built for it (PRD customer-granted-operator-access
   *  D1, §3.13 E5). After `abortScope` for the reason given there. Absent = the owner. */
  principal?: RequestPrincipal | undefined,
  /** The chat the run was started from, for private mode — see {@link ChatOrigin}. Last
   *  because it was added last; absent = no chat. */
  chatOrigin?: ChatOrigin | undefined,
  /** The review of the chat run that started the workflow, as its writer view; absent = none. */
  parentChangeset?: ChangesetWriter | undefined,
  /** The run's tally of overwritten data-table rows (`SessionCounters.dataStoreOverwrites`), so
   *  every step counts into the same one; absent = this step's own. */
  overwriteTally?: { count: number } | undefined,
): Promise<StepSpawnResult> {
  let tokensIn = 0;
  let tokensOut = 0;
  const startTime = Date.now();

  // Load role if specified
  const resolved = step.role ? getRole(step.role) : undefined;
  if (step.role && !resolved) {
    throw new Error(`Unknown role "${step.role}" on step "${step.id}". Available roles: ${getRoleNames().join(', ')}.`);
  }

  // Single chokepoint: step > role > `fast` (F1/D1 — the session default_tier
  // deliberately does not reach steps), then the override gate (now a
  // pass-through, D8) + CLAMP to max_tier + map to the provider's id. The
  // cost-guard bucket below uses the same resolved tier so the budget can't
  // disagree with the chosen model. Headless deep-consent parity (see
  // spawnViaAgent): the inline path is the run_workflow fan-out — without this
  // rewrite it ran `model: 'deep'` headless where spawn_agent clamps to
  // balanced; rewriting the REQUEST (not the resolved pair) keeps ceiling +
  // blocklist applied to the clamped run.
  const runModel = resolveRunModel({
    requested: headlessStepModelOverride(step.model, undeclaredInlineStepTier(step), autonomy),
    defaultTier: undeclaredInlineStepTier(step),
    accountTier: config.account_tier,
    maxTier: config.max_tier,
    blockedModelIds: config.blocked_model_ids,
    provider: getActiveProvider(),
  });
  const model = runModel.modelId;
  // #66: steer this inline step by the hybrid tier_set (see spawnViaAgent).
  // Standard mode → crossProviderSlot=false → byte-parity with the base config.*.
  const creds = resolveStepSlotCreds(config, runModel.tier);
  // A config overlay from a profiled caller pins the model to its endpoint (core/profile-pair.ts).
  const pinnedModel = creds.crossProviderSlot ? undefined : pinnedModelOfConfig(config);
  const agentModel = creds.crossProviderSlot ? creds.model : (pinnedModel ?? model);
  // A2: pipeline steps carry the grounding block too (they previously ran on a
  // bare task prompt with no provenance discipline).
  const systemPrompt = `${GROUNDING_PROMPT_BLOCK}\n\nYou are a focused task agent. Complete the task precisely. Return structured data (JSON, Markdown tables) over verbose prose. When creating artifacts, keep HTML/SVG minimal — use plain data + CSS, avoid large JS chart libraries inline. Optimize for clarity, not visual complexity.`;
  // Tool grant (narrowest wins): a role's allowTools passes the full parent set
  // to the profile filter (existing YAML surface, can widen deliberately);
  // otherwise the step draws from `inlineStepToolNames` — its declared set, or
  // the inline pool minus bash when it declared nothing (F2/D2).
  const roleProfile = resolved ? roleToolProfile(resolved) : null;
  const stepToolNames = inlineStepToolNames(step);
  // A named-only tool is called, never replayed. Refused here and not only in the validator:
  // a nested pipeline step's schema carries no `tool`, and a manifest that skipped validation
  // still reaches this spawn with whatever the raw step said.
  if (step.tool !== undefined && INLINE_NAMED_ONLY_TOOLS.has(step.tool)) {
    throw new Error(
      `Step "${step.id}" replays "${step.tool}", which a step may call but not replay. `
      + `Drop \`tool\` and \`input_template\` from this step and name "${step.tool}" in its tools.`,
    );
  }
  // Named but not offered: the parent set has no such tool. For the bulk tools that means bulk
  // runs are not turned on, the owner turned the tool off, or the role of an enclosing pipeline
  // step withholds it; the parent set cannot tell which, so the message names all three.
  // Without this the step would run and do nothing.
  const missingNamedOnly = (step.tools ?? []).filter(
    name => INLINE_NAMED_ONLY_TOOLS.has(name) && !parentTools.some(t => t.definition.name === name),
  );
  if (missingNamedOnly.length > 0) {
    throw new Error(
      `Step "${step.id}" names [${[...new Set(missingNamedOnly)].join(', ')}], which this run `
      + `does not offer: bulk runs are not turned on, the tool is turned off in settings, or the `
      + `role of an enclosing pipeline step withholds it.`,
    );
  }
  // Keyed on the DECLARED `allowTools` and explicitly NOT on the profile's derived
  // allowlist, which every `readOnly` role has: switching it would widen an inline
  // step from its declared set to the whole parent set. The `readOnly` term carries
  // the same rule for the one shape that has both — a role with `readOnly` AND its
  // own `allowTools` — so such a role narrows to the step's declared set like any
  // other readOnly role instead of bypassing it. `resolveTools` then intersects with
  // the surface, so a readOnly step lands on (declared ∩ surface ∩ allowTools), which
  // is narrower than the surface either way.
  const roleGrantsFullParent = resolved?.allowTools !== undefined && resolved.readOnly !== true;
  // A run for a mandate gets that mandate's tools (`toolLockFor`), so the parent set lacks what
  // the lock withholds, and the filter below would drop such a tool from the step without a
  // word: the step runs and cannot do what it was written to do. Refused here instead, by name
  // and reason, for a tool the step names. Only the lock's own withholdings count: a name the
  // parent lacks for any other reason (the owner turned it off, a role of an enclosing step
  // bounds it, a flag leaves it unregistered) is dropped as before. A role's grant is a ceiling,
  // not a request, so a withheld tool in it narrows the step as it narrows the mandate's own
  // agents (`collector` lists `read_file` among nine). The pattern writers the lock also holds
  // back (`MANDATE_PATTERN_WRITE_TOOLS`) are dropped, not refused: they are registered only beside
  // the legacy memory, so on the engines a mandate signs in to the step names a tool that is not
  // there, and the planners still offer `memory_update` for steps.
  // Absent is the owner only because `spawnInline` is public API; the engine's own runs always
  // pass one (`buildRunCtx`). The lock is asked either way, so the owner's null comes from
  // `toolLockFor`, not from a branch that skips it.
  const lock = toolLockFor(principal ?? OWNER_PRINCIPAL);
  if (lock !== null) {
    const named = [...(step.tools ?? []), ...(step.tool !== undefined ? [step.tool] : [])];
    const withheld = [...new Set(named.filter(n => !lock.has(n) && Object.hasOwn(MANDATE_WITHHELD_TOOLS, n)))];
    if (withheld.length > 0) {
      throw new Error(
        `Step "${step.id}" needs ${withheld.map(n => `${n} (${MANDATE_WITHHELD_TOOLS[n]})`).join(', ')}, which this `
        + `run does not get: it runs for a person with delegated access, with that person's tools.`,
      );
    }
  }
  // The full parent set still holds a named-only tool back unless the step itself names it.
  const filteredParent = roleGrantsFullParent
    ? parentTools.filter(t => !INLINE_NAMED_ONLY_TOOLS.has(t.definition.name) || stepToolNames.has(t.definition.name))
    : parentTools.filter(t => stepToolNames.has(t.definition.name));
  let tools = resolveTools(undefined, roleProfile, filteredParent, INLINE_EXCLUDED_TOOLS);
  // Symmetry with the agent runtime's refusal above: a step that NAMES tools and
  // cannot do the thing it named runs and does nothing, which is the one outcome both
  // runtimes should reach loudly or not at all.
  //
  // Scoped to a `readOnly` role on purpose, and NOT because the ceiling is the only
  // way to empty a grant — it is not. A declared empty `tools: []` empties it
  // deliberately (a pure-reasoning step, see `inlineStepToolNames`), and a declared
  // name outside `INLINE_CORE_TOOLS` empties it with no role involved. Both predate
  // this and neither is the claim being kept here.
  //
  // `step.tool` counts as a declaration alongside `step.tools`: a captured replay step
  // exists to make exactly that one call, so a non-empty grant that happens to lack it
  // is the same silent no-op one level down. The filters below (human-in-the-loop,
  // user-disabled tools) may still empty a step — those are the operator's choices.
  const declaredToolNames = [
    ...(step.tools ?? []),
    ...(step.tool !== undefined ? [step.tool] : []),
  ];
  if (resolved?.readOnly === true) {
    const roleName = step.role ?? '';
    const ceilingNames = new Set(roleProfile?.allowedTools ?? []);
    const deniedNames = new Set(roleProfile?.deniedTools ?? []);
    // Name the ROLE only for what the role did, or the message sends the author to the
    // wrong fix. A declared name the inline pool never admits (`INLINE_CORE_TOOLS`) is
    // absent whatever role is on the step, and so is one the parent set does not carry;
    // both are role-independent and both predate this. The role is the cause exactly
    // when the pool DID admit the name and the role's own grant then removed it —
    // either because its ceiling does not hold it or because its denylist names it.
    //
    // This set carries the whole condition, and deliberately alone. A filter over
    // `declaredToolNames` cannot be non-empty when that list is empty, and both throws
    // below require it — so an outer length check would be a term no test could
    // distinguish from its own removal, and a term like that absorbs the coverage the
    // condition beside it was supposed to carry.
    const removedByRole = declaredToolNames.filter(
      n => stepToolNames.has(n) && (!ceilingNames.has(n) || deniedNames.has(n)),
    );
    if (removedByRole.length > 0 && tools.length === 0) {
      throw new Error(
        `Step "${step.id}" declares the read-only role "${roleName}" together with `
        + `[${[...new Set(declaredToolNames)].join(', ')}]. That role's grant does not hold `
        + `[${[...new Set(removedByRole)].join(', ')}], so the step would run with no tools `
        + `at all. Name tools the role can hold, or drop the role from this step.`,
      );
    }
    if (step.tool !== undefined && removedByRole.includes(step.tool)) {
      throw new Error(
        `Step "${step.id}" replays "${step.tool}" and declares the read-only role `
        + `"${roleName}", whose grant does not hold that tool — the step would run without `
        + `the one call it exists to make. Drop the role from this step, or replay a tool `
        + `the role can hold.`,
      );
    }
  }
  // Strip each human-in-the-loop tool the step may not use (`keepsHumanInTheLoopTool`): all of
  // them in an autonomous run, all but ask_user in a scheduled workflow that may ask.
  tools = stripHumanInTheLoopToolsWithout(tools, parentPrompt);
  // Honour user-disabled tools (Settings → Integrations → Tool Toggles).
  const disabledToolsInline = config.disabled_tools ?? [];
  if (disabledToolsInline.length > 0) {
    const disabledSet = new Set(disabledToolsInline);
    tools = tools.filter(t => !disabledSet.has(t.definition.name));
  }
  // A captured step replays its one call and calls nothing else, so it gets no fail_step: its
  // outcome is the call's. Decided on the same terms as the replay instruction below.
  const replays = step.tool !== undefined
    && step.input_template !== undefined
    && tools.some(t => t.definition.name === step.tool);
  // And it gets that one tool alone, held to the recorded call's address: the instruction below
  // is only words to the model, and a step that kept the request tool could send a request to
  // any host, which the preview that marks the step by its recorded address does not show.
  const replayTally: ReplayTally = { admitted: false, refused: false };
  if (replays && step.tool !== undefined && step.input_template !== undefined) {
    const recorded = step.input_template;
    // A recording that holds no call cannot be repeated: the step fails before a model is asked.
    if (Object.keys(recorded).length === 0) {
      return { result: '', tokensIn, tokensOut, durationMs: Date.now() - startTime, replayRefused: 'no-call' };
    }
    tools = tools.filter(t => t.definition.name === step.tool).map(t => heldToRecordedCall(t, recorded, replayTally));
  }
  // The step's own fail_step, after every filter above (role, declared set, `tools: []`, human in
  // the loop, disabled), so none of them drops it. A tool of the same name already among the
  // step's tools — from a plugin, an MCP server, a profile — is refused, not shadowed.
  if (!replays) refuseFailStepCollision(step.id, tools.map(t => t.definition.name));
  const failStep = replays ? undefined : createFailStepTool();
  if (failStep !== undefined) tools = [...tools, failStep.entry];
  // Resolve thinking: step hint > adaptive default. Haiku 4.5 has no
  // extended-thinking support — force disabled regardless of step hint to
  // avoid Anthropic 400 "model does not support" errors. Keyed on the EFFECTIVE
  // model (agentModel): `model` in standard mode unless a profiled caller pinned
  // the step to its profile model, and the slot model under a cross-provider
  // hybrid tier_set — so Haiku is detected on whatever actually runs.
  const isHaikuStep = agentModel.includes('haiku');
  let thinking: ThinkingMode;
  if (isHaikuStep) {
    thinking = { type: 'disabled' };
  } else if (step.thinking === 'disabled') {
    thinking = { type: 'disabled' };
  } else {
    // Legacy `'enabled'` hint → adaptive: the manual `{type:'enabled',
    // budget_tokens}` shape 400s on Sonnet 5 / Opus 4.7+ (manual extended
    // thinking removed in the 4.7/5 generation); adaptive is safe on 4.6 too.
    thinking = { type: 'adaptive' };
  }
  // Parity with agent.ts:271 main-agent default (non-Haiku, non-custom-proxy).
  const effort = step.effort ?? resolved?.effort ?? config.effort_level ?? 'high';
  const maxIter = 10;

  const promptCallbacks = buildSubAgentPromptCallbacks(step, parentPrompt);
  const stepTimeout = new StepTimeout(step.timeout_ms ?? DEFAULT_STEP_TIMEOUT_MS);
  const taintWiring = wireStepTaint(runTaint);
  const reads = watchRefusedReads(runTaint);

  const agent = new Agent({
    // By reference: what this step fetches is in the run's set before a later step writes.
    conversationGrants: runGrantSet(runTaint),
    // The calling conversation's owner-known targets and its record of outside reads, by
    // reference and read-only; a step's own task adds nothing.
    ...stepOriginConfig(runTaint, parentPrompt),
    ...reads.config,
    name: step.id,
    language: config.language,
    // The review of the chat that started the workflow: the step's writes are in it.
    changesetManager: parentChangeset,
    model: agentModel,
    modelPinnedByProfile: pinnedModel !== undefined,
    // The same sentence for an inline step, read from the tools it is left with.
    systemPrompt: withNoWebSentence(failStep !== undefined ? `${systemPrompt}\n\n${FAIL_STEP_PROMPT}` : systemPrompt, tools, parentToolContext, { step: true }),
    tools,
    stepFailTool: failStep?.entry,
    thinking,
    effort,
    // A replaying step is offered no provider-side search either: without `web_research` in its one
    // tool the agent would add it (`Agent`'s built-in search), and the step makes one recorded call.
    excludeTools: replays ? [...disabledToolsInline, 'web_search'] : disabledToolsInline,
    maxContextWindowTokens: config.max_context_window_tokens,
    // #66: cross-provider hybrid slot drives creds; standard mode keeps the base
    // config.* values → byte-parity.
    apiKey: creds.crossProviderSlot ? creds.apiKey : config.api_key,
    apiBaseURL: creds.crossProviderSlot ? creds.apiBaseURL : config.api_base_url,
    provider: creds.crossProviderSlot ? creds.provider : config.provider,
    gcpProjectId: config.gcp_project_id,
    gcpRegion: config.gcp_region,
    openaiModelId: creds.crossProviderSlot ? creds.openaiModelId : config.openai_model_id,
    autonomy,
    capabilityContract,
    // One flag governs the whole run (mirror of spawn.ts:555): this step shares
    // the parent's Memory below, so WITHOUT the flag a step on a DK-on tenant
    // still ran the legacy end-of-turn extraction the main agent stands down —
    // the one sub-agent path where the decoupling story had a hole.
    durableMemoryEnabled: config.durable_memory_enabled === true,
    // A2: stamp guard decisions during this inline step onto the audit (see spawnViaAgent).
    currentRunId: stepRunId,
    // Counters of its own, as before, but the run's one tally of overwritten table rows.
    sessionCounters: { httpRequests: 0, writeBytes: 0, costUSD: 0, ...(overwriteTally !== undefined ? { dataStoreOverwrites: overwriteTally } : {}) },
    toolContext: parentToolContext,
    // The step runs the parent's task and memory tools, which filter by `agent.activeScopes`:
    // inherit the calling session's scopes so a step sees no more than its caller.
    activeScopes: parentActiveScopes,
    // Share the parent agent's SecretStore so this inline step's tools resolve
    // `secret:NAME` refs AND the fail-loud unresolved-secret guard (agent.ts)
    // fires — instead of silently sending the literal `secret:NAME` to the
    // external service. Mirrors spawn.ts for `spawn_agent`; undefined for
    // callers that supply none → unchanged.
    secretStore,
    maxIterations: maxIter,
    costGuard: { maxBudgetUSD: runModel.tier === 'deep' ? 10 : 2, maxIterations: maxIter },
    promptUser: promptCallbacks.promptUser,
    askUserPrompt: holdingTimeoutWhileAsking(promptCallbacks.askUserPrompt, stepTimeout),
    promptTabs: promptCallbacks.promptTabs,
    promptSecret: promptCallbacks.promptSecret,
    approvalFiling: parentPrompt?.approvalFiling,
    userTimezone,
    // Parent-memory wiring: PR #548 added memory_* to INLINE_CORE_TOOLS but
    // a sub-agent constructed without `memory:` has `agent.memory === null`,
    // so every memory_* handler short-circuits with "Memory is not configured
    // for this agent." (caught 2026-05-23 live verification). Pass-through
    // null when parent had no memory — that's strictly equivalent to the
    // previous behaviour and keeps headless callers + ad-hoc tests untouched.
    memory: parentMemory ?? undefined,
    // Inherited, so anything THIS step spawns is reachable by the same abort.
    abortScope,
    // And the run's principal, so a mandate's step runs under the mandate's lock. Absent is the
    // public API's owner, resolved here so the agent is never handed an undefined one (1173).
    principal: principal ?? OWNER_PRINCIPAL,
    // A workflow step writes as the workflow, never as the owner who started or saved it.
    writeAuthor: workflowAuthorTag(stepRunId),
    onStream: createStepStreamHandler({
      onTokens: (i, o) => { tokensIn += i; tokensOut += o; },
      recordToolCall,
      onToolActivity: taintWiring.onToolActivity,
    }),
  });

  failStep?.attach(agent);
  // Register as a LIVE peer so a same-phase parallel sibling's external read
  // arms this agent mid-run — see spawnViaAgent.
  taintWiring.register(agent);
  applyChatOrigin(agent, chatOrigin);
  // Cross-step taint seed (mirror of spawn.ts's parent→child seed): once the
  // run's accumulator is armed — by the caller's own taint or by an earlier
  // step reading external content — this step starts with its STICKY latch
  // armed, so a durable write inside it routes to pending_review instead of
  // landing active. `restoreConversationTaint`, never `noteUntrustedData`: the
  // step inherited the taint, it did not read external content itself, and the
  // run-scoped marker is what the review chip REPORTS as the cause.
  if (runTaint && runTaintArmed(runTaint)) {
    agent.restoreConversationTaint();
  }
  const timeoutMs = stepTimeout.ms;
  stepTimeout.start(() => { agent.abort(); });

  // Captured steps replay the literal call — but ONLY when the captured tool is
  // actually in this step's (deliberately minimal) inline tool set. A captured
  // tool the inline sandbox doesn't grant (e.g. a non-core or destructive tool)
  // falls back to the param-substituted prose task rather than instructing the
  // agent to call a tool it doesn't have. No sandbox widening — the inline
  // allowlist stays the security boundary. `step.task` / `step.input_template`
  // are already param-substituted by the runner before spawn.
  const task = (replays && step.tool !== undefined && step.input_template !== undefined)
    ? buildReplayInstruction(step.tool, step.input_template, step.task)
    : step.task;

  try {
    // See `spawnViaAgent`: inside the try that releases it, so add and delete are paired.
    abortScope?.members.add(agent);
    const result = await agent.send(withCurrentTimePrefix(JSON.stringify({ task, context: stepContext }), userTimezone));
    const reportedFailure = failStep?.reported();
    if (reportedFailure !== undefined) {
      return { result: '', tokensIn, tokensOut, durationMs: Date.now() - startTime, reportedFailure, ...reads.outcome() };
    }
    if (stepTimeout.fired) {
      throw new Error(`Step "${step.id}" timed out after ${timeoutMs}ms`);
    }
    // A replaying step that let no call through did not make its one call — every call it tried
    // was another one, or it tried none: the runner fails it, after stamping what this spawn cost.
    // The model's answer is not its result.
    const replayRefused: ReplayRefusal | undefined = !replays || replayTally.admitted ? undefined : replayTally.refused ? 'moved' : 'not-made';
    return { result, tokensIn, tokensOut, durationMs: Date.now() - startTime, ...reads.outcome(), ...(replayRefused !== undefined ? { replayRefused } : {}) };
  } catch (err) {
    // The step's fail_step aborted its agent: the abort is the report — see spawnViaAgent.
    const reportedFailure = failStep?.reported();
    if (reportedFailure !== undefined) {
      return { result: '', tokensIn, tokensOut, durationMs: Date.now() - startTime, reportedFailure, ...reads.outcome() };
    }
    // A timeout aborts the agent mid-send → send() now THROWS RunAbortedError
    // instead of returning ''; surface the clearer "timed out" message. Any
    // other abort/error (e.g. the parent workflow was stopped) propagates as-is
    // so the step is recorded as interrupted/failed, not a silent empty success.
    if (stepTimeout.fired) {
      throw withStepSpend(new Error(`Step "${step.id}" timed out after ${timeoutMs}ms`), tokensIn, tokensOut, stoppedCallUsd(agent));
    }
    throw withStepSpend(err, tokensIn, tokensOut, stoppedCallUsd(agent));
  } finally {
    stepTimeout.clear();
    abortScope?.members.delete(agent);
    // Deregister + backstop fold — see spawnViaAgent's finally.
    taintWiring.release(agent);
  }
}

/** What a step's agent had spent when its spawn threw, by the error it threw. */
interface SpendOnThrow {
  /** Tokens of the turns that answered in full (the turn-end events the spawn counted). */
  tokensIn: number;
  tokensOut: number;
  /** The upper bound of a call cut off mid-stream before its turn end was counted (the agent's
   *  stopped-call booking), already priced; 0 when no such call was cut. */
  stoppedCallUsd: number;
}
const spentWhenThrown = new WeakMap<object, SpendOnThrow>();

/**
 * What the agent booked to its caps for calls it cut off mid-stream (a timeout, the owner's stop, a
 * provider error after the provider answered) and whose turn end the spawn never counted: their
 * upper bound. A call cut off after its turn end is in the spawn's tokens already and adds nothing.
 * 0 when it cannot be read.
 */
function stoppedCallUsd(agent: { getStoppedCallUncountedCostUsd?: () => number }): number {
  try {
    const usd = typeof agent.getStoppedCallUncountedCostUsd === 'function' ? agent.getStoppedCallUncountedCostUsd() : 0;
    return Number.isFinite(usd) && usd > 0 ? usd : 0;
  } catch {
    return 0;
  }
}

/**
 * Mark `err` with what a step's agent had spent when its spawn ended in a throw (a timeout, the
 * owner's stop, a provider error after some turns answered): the tokens of the turns that answered,
 * and the upper bound of a call cut off mid-stream. Returns `err` unchanged, so the runner can still
 * stamp and book what the step cost; the error keeps its type and message.
 */
export function withStepSpend<E>(err: E, tokensIn: number, tokensOut: number, stoppedCallUsdValue = 0): E {
  if (typeof err === 'object' && err !== null && (tokensIn > 0 || tokensOut > 0 || stoppedCallUsdValue > 0)) {
    spentWhenThrown.set(err, { tokensIn, tokensOut, stoppedCallUsd: stoppedCallUsdValue });
  }
  return err;
}

/** What {@link withStepSpend} marked on `err`, or `undefined` when it carries nothing. */
export function stepSpendOnThrow(err: unknown): SpendOnThrow | undefined {
  return typeof err === 'object' && err !== null ? spentWhenThrown.get(err) : undefined;
}

/**
 * Return a configurable mock response — no API calls, for testing.
 */
export async function spawnMock(
  step: ManifestStep,
  responses: Map<string, string>,
): Promise<{ result: string; tokensIn: number; tokensOut: number; durationMs: number }> {
  return {
    result: responses.get(step.agent) ?? `mock:${step.agent}`,
    tokensIn: 10,
    tokensOut: 20,
    durationMs: 1,
  };
}

/**
 * Spawn a sub-pipeline from a step with runtime='pipeline'.
 * Supports inline step arrays.
 */
export async function spawnPipeline(
  step: ManifestStep,
  stepContext: Record<string, unknown>,
  config: LynoxUserConfig,
  parentTools: ToolEntry[],
  depth: number,
  parentPrompt?: SubAgentPromptHandles | undefined,
  userTimezone?: string | undefined,
  parentSessionCounters?: import('../types/agent.js').SessionCounters | undefined,
  parentMemory?: IMemory | null | undefined,
  autonomy?: import('../types/index.js').AutonomyLevel | undefined,
  capabilityContract?: CapabilityContract | undefined,
  runHistory?: import('../core/run-history.js').RunHistory | null | undefined,
  secretStore?: SecretStoreLike | undefined,
  parentRunId?: string | undefined,
  runTaint?: RunTaint | undefined,
  parentActiveScopes?: import('../types/index.js').MemoryScopeRef[] | undefined,
  /**
   * The session whose abort may reach this step, if any — see `AbortScope`.
   *
   * ⛔ LAST in the list, and that is not cosmetic: these are POSITIONAL parameters, so a
   * new one inserted between two existing ones re-binds every caller that stops short of
   * it. Measured: putting it before `parentActiveScopes` makes `tsc` refuse it with two
   * errors, and fails the tests that assert the sibling field arrives.
   *
   * ⚠ Two corrections to earlier versions of this sentence, kept because both are the
   * same mistake: it said the re-binding was "silent" (the type system catches the shape
   * — what it cannot catch is a caller that stops short on purpose), and it named a test
   * COUNT that the very commit rewriting it invalidated by adding another such test. A
   * number in a comment is a claim with no mechanism behind it; the compiler error is the
   * part that holds.
   */
  abortScope?: AbortScope | undefined,
  /** See `RunManifestOptions.isAcceptedParam`. After `abortScope`, for the reason given above. */
  isAcceptedParam?: ((path: string, value: unknown) => boolean) | undefined,
  /** Who started the run; the step agent is built for it (PRD customer-granted-operator-access
   *  D1, §3.13 E5). After `isAcceptedParam` for the reason given above. Absent = the owner. */
  principal?: RequestPrincipal | undefined,
  /** The engine's ToolContext, handed to the nested run. After `principal`, for the reason
   *  given above. Without it the nested inline steps build an empty context, and the tools
   *  they inherit from the caller read no egress policy from it. */
  parentToolContext?: ToolContext | undefined,
  /** The chat the run was started from, handed to the nested run so its steps keep the
   *  chat's private mode. Last, for the reason given above; absent = no chat. */
  chatOrigin?: ChatOrigin | undefined,
  /** The review of the chat run that started the workflow, as its writer view; absent = none. */
  parentChangeset?: ChangesetWriter | undefined,
  /** The source of the run that holds this step. Last, for the reason given above; absent = a run
   *  of no saved workflow. */
  parentSource?: RunSource | undefined,
  /** The holding run's stop and end, handed to the nested run so it starts no further step once
   *  either is aborted (`RunManifestOptions.stopSignal`, `endSignal`, `endError`). The abort scope
   *  ends the step agents in flight only: a later phase's agent joins the scope after its abort.
   *  Last, for the reason given above; absent = the nested run reads neither. `heldQuestionWait`:
   *  the holding run's question channel, so an unanswered or withdrawn question of that run starts
   *  no further sub-step either (`RunManifestOptions.heldQuestionWait`). */
  parentEnd?: { stopSignal?: AbortSignal | undefined; endSignal?: AbortSignal | undefined; endError?: string | undefined; heldQuestionWait?: import('../core/workflow-questions.js').WorkflowQuestionWait | undefined } | undefined,
): Promise<{ result: string; tokensIn: number; tokensOut: number; durationMs: number; spentUSD: number }> {
  const { runManifest, nestedRunSpentUSD } = await import('./runner.js');

  const MAX_DEPTH = 3;
  if (depth + 1 > MAX_DEPTH) {
    throw new Error(`Pipeline nesting exceeds max depth (${MAX_DEPTH})`);
  }

  if (!Array.isArray(step.pipeline)) {
    throw new Error(`Step "${step.id}" has runtime "pipeline" but no valid pipeline field`);
  }
  const steps: InlinePipelineStep[] = step.pipeline;

  // A role on THIS step bounds the pool every sub-step draws from, applied before the
  // sub-manifest exists.
  //
  // Deliberately the pool and NOT `role: s.role ?? step.role` below: a sub-step carrying its
  // own role would then REPLACE this step's bound instead of narrowing inside it, which is the
  // same hole one level down. A pool composes; a label does not. `spawnInline` still applies
  // each sub-step's own role to what this leaves, so the result is the intersection.
  //
  // Unknown name refused here as on the two other runtimes: without it a typo made
  // `declaredRole` undefined and the step ran with the whole parent set, telling the author
  // nothing.
  const declaredRole = step.role ? getRole(step.role) : undefined;
  if (step.role !== undefined && declaredRole === undefined) {
    throw new Error(`Unknown role "${step.role}" on step "${step.id}". Available roles: ${getRoleNames().join(', ')}.`);
  }
  const pool = declaredRole === undefined
    ? parentTools
    : resolveTools(undefined, roleToolProfile(declaredRole), parentTools, INLINE_EXCLUDED_TOOLS);

  const subManifest: Manifest = {
    manifest_version: '1.1',
    name: `${step.id}-sub`,
    triggered_by: 'pipeline-composition',
    context: stepContext,
    agents: steps.map(s => ({
      id: s.id,
      agent: s.id,
      runtime: 'inline' as const,
      task: s.task,
      model: s.model,
      role: s.role,
      effort: s.effort,
      thinking: s.thinking,
      input_from: s.input_from,
      timeout_ms: s.timeout_ms,
      tools: s.tools,
      tool: s.tool,
      input_template: s.input_template,
    })),
    gate_points: [],
    on_failure: 'stop',
    execution: 'parallel',
  };

  const startTime = Date.now();
  const state = await runManifest(subManifest, config, {
    // Part of the run that holds this step, whose source was checked when it started; its steps
    // read the access of that run's saved workflow before each one, as the outer steps do (1184).
    source: { kind: 'nested', within: heldSource(parentSource) },
    parentTools: pool,
    depth: depth + 1,
    parentPrompt,
    userTimezone,
    parentSessionCounters,
    parentMemory,
    // The nested run's inline steps inherit the same session scopes as the outer ones.
    parentActiveScopes,
    // A nested pipeline's steps belong to the SAME session, so the scope rides down with
    // it. Without this line the parameter above would be declared and unused — a nested
    // pipeline's agents reachable by nothing, which is the shape the scoping is meant to
    // remove rather than relocate.
    abortScope,
    // …and it ends with the run that holds it: a stop or an end of that run starts no further sub-step.
    stopSignal: parentEnd?.stopSignal,
    endSignal: parentEnd?.endSignal,
    endError: parentEnd?.endError,
    // …and with its question channel, read only by the check before a sub-step.
    heldQuestionWait: parentEnd?.heldQuestionWait,
    // The nested run's steps are built for the same principal as this one (absent = the owner, 1173).
    principal: principal ?? OWNER_PRINCIPAL,
    // …and with the same ToolContext, so they run under the engine's egress policy.
    parentToolContext,
    // …and in the same chat, so a nested step keeps that chat's private mode.
    chatOrigin,
    // …and under the same review, so a nested step's writes are in it too.
    parentChangeset,
    // Share the SAME accumulator with the nested run (not a copy): a nested
    // workflow's external read must arm the OUTER run's later steps too, and
    // the outer accumulator is what flows back to the caller at the end.
    runTaint,
    // Thread the run's posture into the nested sub-pipeline. Without this a
    // `runtime:'pipeline'` step inside a headless `autonomous` workflow re-spawns
    // its inner steps with autonomy=undefined → a benign DANGEROUS_BASH op is
    // denied non-interactively and the run silently fails — the C1 bug leaking
    // through nesting. The capability-contract seam rides along for Slice B.
    autonomy,
    capabilityContract,
    // Rides with the contract: the nested steps' `{{params…}}` are confirmed against the
    // same accepted values, and a value changed on the way still is not confirmed. A saved
    // workflow builds inline steps only (`buildManifest`), so no granted run reaches here
    // today; the line keeps a nested step's answer the same as its parent's if one does.
    isAcceptedParam,
    // A2: thread RunHistory so the nested sub-pipeline's steps record their own
    // `pipeline_step` rows (under the sub-pipeline's run id) — observability at
    // every nesting depth, not just the top level.
    runHistory: runHistory ?? undefined,
    // Carry the parent SecretStore into the nested pipeline so a
    // `runtime:'pipeline'` step's inner inline/named steps also resolve secrets
    // + fire the fail-loud guard, instead of dropping it one level down.
    secretStore,
    // 2a/B5: stamp the caller's run id so the nested pipeline_runs row links to
    // its parent and is filtered out of the top-level run list + cost stats.
    parentRunId,
    // `subManifest.name` is the synthetic `<stepId>-sub` a few lines up — a
    // machine id the user has never seen. A confirmation from inside this
    // composition names the workflow they actually started instead; the step id
    // beside it still says which step is asking.
    originWorkflowName: parentPrompt?.workflowName,
  });

  // A nested run that did not complete fails this step, so the outer run's `on_failure` decides
  // what happens next. Returned as a result instead, it counted as a success: the outer run went
  // on, its next step read the failure as input, and the sub-step's error text was lost (the
  // nested run keeps a failed step out of `state.outputs`). A rejected nested run stays
  // rejected, since readers of the outer run's status tell the two apart.
  if (state.status === 'rejected') throw new GateRejectedError(step.id, state.error);
  // A nested run a spending limit stopped stops the run that holds it at the same limit, with what
  // the nested steps did and spent: as a plain failure, a first step whose nested steps already did
  // work left a run with nothing done, read as not run, and started again (`NestedLimitStopError`).
  const innerStop = limitStopOf(state);
  if (innerStop !== undefined) throw new NestedLimitStopError(step.id, innerStop);
  // A sub-step that reported its own failure fails this step the same way, so the reason stays
  // marked as model text one level up (kept out of the escalation thread, `reportedFailureNotice`).
  if (state.status === 'failed' && reportedErrorStep(state) !== undefined) {
    throw new StepReportedFailureError(step.id, state.error ?? '');
  }
  // A run whose sub-steps failed on nothing but pages they were refused fails this step for that reason.
  if (state.status === 'failed' && failedOnlyOnRefusedReads(state)) throw new StepReadRefusedError(step.id);
  // A sub-run stopped for its makers' access: the outer run ends with the same cause (1184).
  if (state.status === 'failed' && isAuthorStop(state.error)) {
    throw new NestedRunEndedError(state.error, `Nested pipeline "${step.id}" failed: ${state.error}`);
  }
  if (state.status !== 'completed') {
    throw new Error(`Nested pipeline "${step.id}" ${state.status}: ${state.error ?? 'no reason recorded'}`);
  }

  // Aggregate results
  let totalTokensIn = 0;
  let totalTokensOut = 0;
  const stepResults: Record<string, unknown> = {};

  for (const [id, output] of state.outputs) {
    totalTokensIn += output.tokensIn;
    totalTokensOut += output.tokensOut;
    stepResults[id] = {
      result: output.result,
      costUsd: output.costUsd,
      skipped: output.skipped,
      // A reported failure's reason is model text: this result is the next steps' input, so the
      // fixed sentence stands in for it, without the pointer to diagnose_workflow_run the chat model
      // reads (U-192 1c): a step has no use for it (the sub-run's own records keep the reason).
      error: output.reportedFailure === true ? reportedFailureNotice(id) : output.error,
    };
  }

  return {
    result: JSON.stringify({ status: state.status, steps: stepResults }),
    tokensIn: totalTokensIn,
    tokensOut: totalTokensOut,
    durationMs: Date.now() - startTime,
    // What the nested steps spent, theirs booked under the nested run: the holding run's stop counts it.
    spentUSD: nestedRunSpentUSD(state),
  };
}
