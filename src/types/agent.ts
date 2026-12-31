// === 4.4 IAgent Interface ===

import type { AbortScope } from './config.js';
import type { ToolEntry, EmittingStreamHandler } from './tools.js';
import type { IMemory, MemoryScopeRef } from './memory.js';
import type { SecretStoreLike, IsolationConfig } from './security.js';
import type { AutonomyLevel } from './modes.js';
import type { AgentWarning } from './models.js';
import type { ConversationGrants } from '../core/conversation-grants.js';
import type { CallApiCost, CallContract, CallFiled, GrantLift } from '../core/call-connection.js';
import type { ConsentKind, ConsentAction, ConsentDoor } from '../contract/prompt.js';

export interface TabQuestion {
  question: string;
  header?: string | undefined;
  options?: string[] | undefined;
}

/**
 * Who asked. A confirmation prompt raised from inside a pipeline step has no
 * visible cause in the thread — the step's tool calls carry an empty
 * `context_id` and never enter `thread_messages` — so the dialog has to carry
 * its own provenance or the user sees a bare "Allow / Deny" for a command
 * nothing on screen asked for. Populated by the pipeline spawners and by
 * `spawn_agent`; the main-agent path leaves every field undefined (there the
 * cause IS on screen).
 *
 * ⚠ EVERY field here is authored by a model, and the sub-agent fields by the
 * very agent the line exists to make the user suspicious of: an injected parent
 * chooses its child's name and task freely and would name it "Main assistant"
 * given the chance. So none of these fields may carry the WARNING — they are
 * values, bounded and stripped by `toPromptOrigin`. The claim "a sub-agent
 * asked" is frame, written by the renderer, and stays true whatever the name
 * says.
 */
export interface PromptOrigin {
  /** The workflow that owns `stepId`, as the user named it. */
  workflowName?: string | undefined;
  stepId?: string | undefined;
  stepTask?: string | undefined;
  /**
   * ⭐ The FACT that a `spawn_agent` child raised this prompt — and the only
   * field here the model cannot touch. Set by the spawn path itself, never
   * derived from anything a spec carries.
   *
   * A pipeline step does NOT set it, deliberately: that path already names its
   * own cause (`workflowName` + `stepId` + `stepTask`), so the user is told who
   * asked either way. This flag exists for the case where there was nothing
   * else to say.
   *
   * It exists because the first version had the renderer key its whole claim on
   * `subagentName` — and a name of one zero-width space passes `validateSpawnInput`
   * (non-empty, no C0) and cleans down to nothing, so an injected parent could
   * DELETE the line warning about it by choosing a name. Getting the claim's
   * WORDING out of the model's reach was not enough; its EXISTENCE had to leave
   * too, and a boolean is the one shape that cannot be emptied.
   */
  subagent?: true | undefined;
  /**
   * The spawned sub-agent that raised the prompt (`SpawnSpec.name`), and its
   * task — decoration on the fact above, not the fact. Independent of the step
   * fields rather than folded into them: a step that spawns produces BOTH, and
   * collapsing them would drop whichever was written second. The deepest spawner
   * wins, which is the immediate asker.
   */
  subagentName?: string | undefined;
  subagentTask?: string | undefined;
}

/**
 * Optional metadata threaded through prompt callbacks so the surfacing
 * layer (HTTP API SSE, MCP, CLI) can tag the prompt with the originating
 * pipeline step. Sub-agent spawners populate this when a pipeline step
 * triggers ask_user / ask_secret; the main-agent ask_user path leaves it
 * undefined.
 */
export interface PromptMeta extends PromptOrigin {
  /** Render the option pills as MULTI-select (toggle several, then an explicit
   *  Send) instead of single-select auto-send. The answer comes back as a
   *  JSON-encoded string[] of the chosen labels. Default false. */
  multiSelect?: boolean | undefined;
  /**
   * The asking run's abort signal. When it fires (the run was aborted — e.g. a sub-agent
   * hit the spawn time limit), the prompt implementation withdraws the question
   * (`PromptStore.expirePrompt`) so the row frees the session's slot instead of staying
   * pending for its TTL. Runtime only: no origin/wire field is read from it.
   */
  signal?: AbortSignal | undefined;
  /**
   * The question asks to approve a hard block (`DangerSignal.hardBlock`). Every wrapper passes
   * meta on, so it reaches the function that stores the question, whose reader decides:
   * `PromptStore.insertQuestion` refuses it for a reader who does not watch the run. Runtime
   * only, like `signal`.
   */
  blocked?: boolean | undefined;
  /**
   * The question is one of the engine's own confirmations (`src/contract/prompt.ts`): its
   * options are that kind's fixed keys, the client draws its consent card from this marker
   * alone, and the answer approves only as one of those keys. Set only by the engine's
   * consent gates through `consentMeta`; a question the model writes (`ask_user`) never
   * carries it, whatever its options say.
   */
  consent?: ConsentKind | undefined;
  /** For a consent whose button names what it does (a Google write): that action. Words only. */
  consentAction?: ConsentAction | undefined;
  /**
   * The language a consent's text is worded in. Set by the asking agent (`Agent.promptUser`) from
   * its `dialogLanguage` (the run's page language, else the instance's), or by Session itself for
   * the content-flag guard, which asks before the agent carries the run's language. It is stored
   * with the consent marker, so the page draws the card's buttons and its other words in the same
   * language, also after a reload. Words only.
   */
  consentLanguage?: 'de' | 'en' | undefined;
  /**
   * For a `guard-door` consent: the plugin door on its shop that its `allow-door` key treats like
   * any other write, as the engine read it from the request (`pluginDoorOffer`). Stored with the
   * marker; the reply route stores this door, never one an answer names.
   */
  consentDoor?: ConsentDoor | undefined;
  /**
   * For a consent that can say what it does in one line (a mail to at most three recipients):
   * that line, in the question's language, each value as it stands in the question. The page
   * shows it once the question is answered, in place of the question's first line, and only
   * where every value of the line stands in the question too. Sent live only, never stored: after
   * a reload the answered line has its usual form.
   */
  line?: PromptText | undefined;
}

/**
 * One span of a confirmation prompt, tagged with who authored it.
 *
 * `frame` is system text and may carry markdown — the prompts use bold field
 * labels and blockquotes on purpose. `value` is whatever the caller
 * interpolated and is rendered as a TEXT NODE, so it cannot open a markdown
 * construct however many lines it has.
 */
export type PromptSegment =
  | { readonly kind: 'frame'; readonly text: string; readonly onBoxOnly?: true | undefined; readonly shortLine?: true | undefined }
  | {
    readonly kind: 'value';
    readonly text: string;
    /** Shown where the question is answered on the instance, left out of every copy that
     *  leaves it (a notification, an escalation mail): see `offBoxPrompt`. */
    readonly onBoxOnly?: true | undefined;
    /** Part of a sentence the folded line of the answered question must keep: see `shortLinePrompt`. */
    readonly shortLine?: true | undefined;
  };

/**
 * Registered globally so the type here and the `pv` implementation in
 * `core/prompt-value.ts` agree on one brand without importing each other.
 */
export const PROMPT_TEXT_BRAND: unique symbol = Symbol.for('lynox.promptText');

/** A prompt whose frame and values are separated. Built only via `pv`. */
export interface PromptText {
  readonly [PROMPT_TEXT_BRAND]: true;
  readonly segments: readonly PromptSegment[];
}

/**
 * A plain string still means "all frame" — that is every un-migrated caller and
 * every prompt restored from before the split, and it behaves exactly as it did.
 */
export type PromptUserFn = (question: string | PromptText, options?: string[], meta?: PromptMeta) => Promise<string>;
export type PromptTabsFn = (questions: TabQuestion[], meta?: PromptMeta) => Promise<string[]>;

/**
 * Sink for one completed tool call — see {@link AgentConfig.recordToolCall}.
 *
 * `runId` is the run the CALLER was working under when it made the call, which
 * is why it travels with the call instead of being read from ambient state: a
 * spawned child runs concurrently with its parent, so anything the sink looked
 * up at write time would already be the wrong answer. Absent (a bare Agent with
 * no run) means the sink decides — the Session substitutes its own open run so
 * an unattributed call keeps landing where it always did.
 *
 * Recording is best-effort throughout: a sink that throws must never break the
 * run it is observing.
 */
export type ToolCallRecorder = (call: {
  runId?: string | undefined;
  toolName: string;
  inputJson: string;
  outputJson: string;
  durationMs: number;
  isError: boolean;
  /** The connection the engine resolved for this call (`core/call-connection.ts`);
   *  absent when none was resolved. Never taken from tool input. */
  connection?: { id: string; createdAt: string | null; grantId: string | null } | undefined;
  /** The write grant that let this call's write through (`GrantLift`); absent when none did. */
  grant?: GrantLift | undefined;
  /** Where the call stood toward the run's contract, as its gates saw it (`CallContract`). */
  contract?: CallContract | undefined;
  /** How the call's filing for the owner's approval ended (`CallFiled`); absent when it filed nothing. */
  filed?: CallFiled | undefined;
  /** The API request this call sent and its cost (`CallApiCost`); absent when it sent none. */
  apiCost?: CallApiCost | undefined;
  /** The id of the `tool_use` block this call answers, as the model's turn carried it.
   *  A required key, so a producer cannot leave it out by accident; `undefined`
   *  only where no block id exists. */
  toolUseId: string | undefined;
}) => void;

/** Five distinct outcomes for an ask_secret prompt:
 *  - 'saved'                : user submitted, vault accepted
 *  - 'canceled'             : user clicked cancel
 *  - 'managed_blocked'      : managed-tier write-allowlist rejected the name (403)
 *  - 'preset_client_secret' : the name is a built-in provider's client secret, which only the
 *                             profile's connection form writes (403 on every tier; a retired
 *                             provider's is not written at all). Its own outcome: the advice for
 *                             'managed_blocked' is to ask again under another name, and for this
 *                             name that would store the secret outside the connection form.
 *  - 'vault_error'          : server-side vault write failed (NOT a user cancel)
 *
 * Distinguishing these lets the agent stop conflating server-side rejection
 * with user intent — previously 'managed_blocked' surfaced as 'canceled',
 * which trained the model to offer plaintext fallbacks. See PRD/feedback
 * 2026-05-18.
 */
export type SecretOutcome = 'saved' | 'canceled' | 'managed_blocked' | 'preset_client_secret' | 'vault_error';
export type PromptSecretFn = (name: string, prompt: string, keyType?: string, meta?: PromptMeta) => Promise<SecretOutcome>;

/** One IMAP or SMTP endpoint, as shown in the connect-mail consent UI. */
export interface MailConnectServer {
  host: string;
  port: number;
  /** Implicit TLS (true) vs STARTTLS/plain upgrade (false). */
  secure: boolean;
}

/**
 * Staged mail-account data carried by a `connect_mail` prompt. This is the
 * UI/wire projection the in-chat consent step renders + forwards to
 * `POST /api/mail/accounts` — deliberately a flat DTO of primitives (NOT the
 * internal `MailAccountConfig`) so the IAgent layer stays free of mail-
 * integration imports. The PASSWORD is never part of this payload: the user
 * enters it in the consent field and it goes straight to the mail-account
 * route, never through the agent/model.
 */
export interface MailConnectPromptData {
  /** Account id the new mailbox is stored under (collision-checked at addAccount). */
  id: string;
  /** Human-friendly account label. */
  displayName: string;
  /** The email address being connected (also the IMAP/SMTP username). */
  address: string;
  /** Preset slug ('gmail' | 'icloud' | 'fastmail' | 'yahoo' | 'outlook' | 'custom'). */
  preset: string;
  /** Semantic account role (a `MailAccountType`, default 'personal'). */
  type: string;
  imap: MailConnectServer;
  smtp: MailConnectServer;
  /** Preset-specific URL where the user generates an app-password. Undefined for 'custom'. */
  appPasswordUrl?: string | undefined;
  /** True when the provider gates app-passwords behind 2FA enrolment — a UI hint. */
  requires2FA?: boolean | undefined;
}

/** Two outcomes for a connect_mail prompt:
 *  - 'connected' : user submitted, the mail-account route accepted the account
 *  - 'canceled'  : user dismissed the consent step (or it expired/aborted)
 *
 * No managed-block outcome exists here (unlike SecretOutcome): the mail-account
 * route is NOT walled by the infra-secret deny-list, so the managed wall that
 * blocks agent-driven `ask_secret` for MAIL_ACCOUNT_* names does not apply. */
export type MailConnectOutcome = 'connected' | 'canceled';
export type PromptMailConnectFn = (data: MailConnectPromptData, meta?: PromptMeta) => Promise<MailConnectOutcome>;

/** The existing data-table rows one run has overwritten (`count`), and each call it held because
 *  no one could be asked (`held`: its table and the rows it would have overwritten, and whether its
 *  table, columns or keys hold characters the owner could not be shown, so the chat would not ask
 *  either), for the run's stored cause. */
export interface OverwriteTally {
  count: number;
  held?: { table: string; rows: number; unshowable?: true | undefined }[] | undefined;
}

/**
 * Mutable per-Session state previously held as module-level globals in
 * the tools layer. Session owns the object and threads the same
 * reference into the main Agent + every spawned sub-agent, so one
 * conversation accumulates one budget + one approval set across all of
 * its agents.
 *
 * Each Session instance gets a fresh object — counters and approvals
 * reset between sessions instead of leaking for the lifetime of the
 * process. Name retains "Counters" for diff-cleanliness with step 2 of
 * the migration; fields beyond `httpRequests`/`writeBytes` carry richer
 * per-Session state.
 */
export interface SessionCounters {
  /** Number of http_request invocations charged to this Session. */
  httpRequests: number;
  /** Total bytes written by write_file in this Session. */
  writeBytes: number;
  /**
   * Cumulative USD cost spent by this Session's LLM runs + spawned
   * sub-agents + pipeline steps. Used by `checkSessionBudget()` to
   * refuse fan-outs that would breach the session cap (default $50,
   * configurable via `max_session_cost_usd`). Reset between sessions —
   * previously a module-level `sessionCostUSD` that accumulated for
   * the lifetime of the engine process.
   */
  costUSD: number;
  /**
   * `secret:NAME` destinations the user approved within this Session, keyed
   * `NAME\u0000host`. A secret goes without a prompt only to a host a person accepted
   * for the api_profile that names it; any other host needs this approval. Created on
   * first use; not carried between Sessions.
   */
  approvedSecretDestinations?: Set<string> | undefined;
  /** The gate prompt last queued in this Session (secret destination or write consent); the
   *  next one waits on it, so they are asked one at a time (one pending prompt per Session).
   *  See `core/prompt-chain.ts`. */
  secretPromptChain?: Promise<void> | undefined;
  /** Existing data-table rows the current run has overwritten with `data_store_insert`, summed
   *  over every call of the run. One object per run, shared by reference: sub-agents share these
   *  counters, and a workflow run hands its tally to each step agent's own counters (`runner.ts`).
   *  A new one when a Session run starts; absent counts as none yet. */
  dataStoreOverwrites?: OverwriteTally | undefined;
}

/**
 * Snapshot of an Agent's provider config — returned by `IAgent.getProviderConfig()`
 * for sub-agent inheritance in spawn.ts. Carries credentials, so callers must
 * pipe directly to AgentConfig and never log / serialize / send to telemetry.
 */
export interface ProviderConfigSnapshot {
  readonly provider: import('./models.js').LLMProvider;
  readonly apiKey: string | undefined;
  readonly apiBaseURL: string | undefined;
  readonly openaiModelId: string | undefined;
  readonly openaiAuth: 'static' | 'google-vertex' | undefined;
  /** The client came from a model profile, so `openaiModelId` is the model it serves (`AgentConfig.modelPinnedByProfile`). */
  readonly modelPinnedByProfile?: boolean | undefined;
}

export interface IAgent {
  readonly name:   string;
  /** The turn's model may not plan a bulk run (`core/bulk-plan-model-lock.ts`); read by tools whose refusals name that way. */
  readonly bulkPlanModelLocked?: boolean;
  /**
   * The agents this one's chain may abort — inherited by every sub-agent it builds, and
   * the only thing a session's abort reaches. REQUIRED rather than optional on purpose:
   * an implementation without it would register its children nowhere and read as "this
   * session has no children", which is the silent half of the defect this replaced.
   */
  readonly abortScope: AbortScope;
  readonly model:  string;
  readonly memory: IMemory | null;
  readonly tools:  ToolEntry[];
  /** The run's changeset while it is active: a built-in file tool backs up through it before it
   *  writes, and records what it wrote after. Undefined without one. */
  readonly changeset?: import('./config.js').ChangesetWriter | undefined;
  /** Filtered tool list honouring excludeTools — propagate this to sub-agents. */
  getAvailableTools(): ToolEntry[];
  /** Snapshot of the agent's excludeTools — propagate to sub-agents for defense-in-depth. */
  getExcludedToolNames(): readonly string[];
  /** Who started the turn this agent runs; a mandate's tool lock applies to it and to its
   *  children (PRD customer-granted-operator-access D1). */
  readonly principal: import('../core/request-principal.js').RequestPrincipal;
  /** User-preferred max context window — propagate to sub-agents so the cap applies tree-wide. */
  getMaxContextWindowTokens(): number | undefined;
  /** Declared native window for a custom/BYOK/self-host model — propagate to sub-agents so they trim against the real window, not the 200k id-fallback. */
  getNativeContextWindow(): number | undefined;
  /** Init-time warnings (e.g. thinking-flag dropped on Mistral). Engine surface for HTTP-API SSE toast events. Returns empty array when no warnings. */
  getWarnings(): readonly AgentWarning[];
  /**
   * Book a dollar amount spent OUTSIDE this agent's own turns against its cost ceiling
   * — a spawned child's actual cost.
   *
   * REQUIRED rather than optional, for the same reason as `abortScope` above: an
   * implementation without it would let a delegating run keep counting only its own
   * turns while the tenant's daily total carries the children too, and the omission
   * would be silent. A TypeScript implementer gets a compile error and adds it; the
   * call site still guards the METHOD, because a partial test double is not a type
   * error — and because this one is called from a `finally`.
   *
   * Contract: what is charged here counts in this agent's cost snapshot, and an agent
   * that is debited from its snapshot (a spawned child) is billed for it. So charge only
   * spend that no one has debited yet. Spend that debited itself, such as an in-run helper
   * call, must not reach the snapshot of an agent that is debited from it.
   */
  chargeExternalCost(usd: number): void;
  /**
   * Book the upper bounds of a spawned child's ended calls against this run's cost ceiling
   * only — never into its cost snapshot or a debit, as an ended call is never billed.
   *
   * REQUIRED for the same reason as {@link IAgent.chargeExternalCost}: without it a delegating
   * run's ceiling would count less than its children's ceilings did, silently.
   */
  chargeExternalCapOnlyCost(usd: number): void;
  /**
   * Dollars left under this run's cost ceiling, or `null` when it has none.
   *
   * ⚠ `null` is NO CEILING — self-host or BYOK without a configured budget — and not
   * "interactive": a managed session gets a per-run ceiling from the engine unless its
   * caller supplied one, so there this is never `null`.
   */
  getRemainingRunBudgetUSD(): number | null;
  /**
   * Whether this run was admitted with a spending bound of its own (`RunAdmission`), on top
   * of the configured budget. Required, so every agent says it; a caller that reads it must
   * treat an agent that cannot answer as bounded.
   */
  hasRunCostCeiling(): boolean;
  /**
   * Whether this run's whole budget is already held against the instance's daily and monthly
   * caps (a background run the admission reserved for). Work carved out of the run's budget
   * then needs no hold of its own there. An agent that cannot answer counts as not held.
   */
  budgetHeldAgainstCaps?(): boolean;
  /**
   * Hold `usd` against this run's ceiling for work about to start. `false` means it did
   * not fit and nothing was held, so a refused caller has nothing to give back.
   */
  reserveExternalCost(usd: number): boolean;
  /** Give back a hold taken by {@link IAgent.reserveExternalCost}. */
  releaseExternalCost(usd: number): void;
  /**
   * Provider config snapshot for sub-agent inheritance (spawn.ts). Closes the
   * gap where managed-tier UI provider-switch wasn't reflected in `loadConfig()`.
   *
   * **DO NOT LOG** — returned `apiKey` is plaintext. Pipe only to AgentConfig
   * construction; never to telemetry, error-report, or stdout.
   */
  getProviderConfig(): ProviderConfigSnapshot;
  /**
   * The contained-chat floor a child of this agent gets (`contained-tier-floor.ts`): this agent's,
   * for a child built on the model this agent was built on, on this agent's client. Otherwise none.
   */
  containedFloorForChild?(childModel: string): import('../core/contained-tier-floor.js').ContainedFloor | undefined;
  // `EmittingStreamHandler`, not `StreamHandler`: this field is what core's own
  // producers call, so it has to reject an error event that forgot to say
  // whether the turn is over. It does NOT narrow what callers may plug in — a
  // plain StreamHandler accepts the wider union and is therefore still
  // assignable here.
  onStream:        EmittingStreamHandler | null;
  promptUser?: PromptUserFn | undefined;
  /** The question channel of `ask_user` alone, for a step of a scheduled workflow. No consent
   *  gate or guard reads it, so a run that may ask cannot thereby approve anything. */
  askUserPrompt?: PromptUserFn | undefined;
  /** The current run's abort signal, `undefined` between runs (`Agent.runSignal`). */
  readonly runSignal?: AbortSignal | undefined;
  promptTabs?: PromptTabsFn | undefined;
  promptSecret?: PromptSecretFn | undefined;
  /** Raise an in-chat `connect_mail` consent prompt so the user enters the
   * mailbox app-password in a secure field that never enters the agent/model
   * context. Undefined when no interactive surface is available (autonomous
   * mode, headless). See {@link PromptMailConnectFn}. */
  promptMailConnect?: PromptMailConnectFn | undefined;
  /** What this run files with when nobody watches it (`approval-filing.ts`). Set by its runner,
   *  inherited by its children; never set in an attended session. */
  readonly approvalFiling?: import('../core/approval-filing.js').ApprovalFilingContext | undefined;
  /** Whether the owner's own chat started this run, signed in by cookie: set by the chat route
   *  through its session at the start of every run, and kept until the next one, also when a run
   *  goes on after its stream dropped. Never inherited by a child, a workflow step or a task. Absent
   *  reads as not watched, so a run that forgets it stays on the narrower rule (`bulk_plan`). */
  readonly ownerWatching?: boolean | undefined;
  /** File a mail for the owner's approval from a handler's consent step. Refuses unless the
   *  danger check marked the current call slot `filing`. */
  fileApproval?(filing: import('../core/approval-store.js').ApprovalFiling): import('../core/approval-filing.js').FilingOutcome;
  currentRunId?: string | undefined;
  currentThreadId?: string | undefined;
  /** For a sub-agent: the chat it was spawned from, which it does not run AS (it has no
   *  `currentThreadId`). Read only to honour that chat's private mode — see `private-thread.ts`. */
  originThreadId?: string | undefined;
  /** The end-of-turn capture switch (private mode, or the global extraction setting). Read by
   *  spawn so a child stays off whenever its parent is. */
  readonly skipMemoryExtraction?: boolean | undefined;
  /** Sink this agent's finished tool calls are handed to — read by `spawn_agent`
   *  so a child inherits it and books onto its own run. See
   *  {@link ToolCallRecorder}. */
  recordToolCall?: ToolCallRecorder | undefined;
  /** The conversation's grant set — read by `spawn_agent` so a child adds to its root's set. */
  readonly conversationGrants?: ConversationGrants | undefined;
  /** Who this agent's writes are recorded as (`RowStamp.writtenBy`): the run's author tag
   *  (`runAuthorTag`), a workflow's (`workflowAuthorTag`), or a parent's for a sub-agent. Null or
   *  absent is unknown. Never `owner` in a trigger's or a workflow's run. */
  readonly writeAuthor?: string | null | undefined;
  /** Which send targets the owner named, read-only: a check before a send asks it, nothing adds
   *  to it. A sub-agent and a workflow step get their conversation's, by reference. Absent: every
   *  target is foreign. */
  readonly ownerKnown?: import('../core/owner-known-targets.js').OwnerKnownReader | undefined;
  /** The page addresses searches in this agent's conversation listed as results, as the provider
   *  gave them (`web_research` search adds to it, nothing else does). The origin check reads it for
   *  a read after foreign content (`ToolEntry.readAddress`). A sub-agent and a workflow step share their
   *  conversation's, by reference. Absent: none. */
  readonly searchResultAddresses?: import('../core/search-result-addresses.js').SearchResultAddresses | undefined;
  /** The Google files create calls in this agent's conversation made, by ID (a create handler adds
   *  to it, nothing else does). The origin check reads it for a write after foreign content
   *  (`ToolEntry.writeTargetsWhenLatched`). A sub-agent and a workflow step share their
   *  conversation's, by reference. Absent: none. */
  readonly createdDocuments?: import('../core/created-documents.js').CreatedDocuments | undefined;
  /** The link targets an answer of this agent's conversation may show as links (`AllowedTargets`).
   *  A sub-agent and a workflow step share their conversation's, by reference. Absent: none. */
  readonly allowedTargets?: import('../core/allowed-targets.js').AllowedTargets | undefined;
  /** See `Agent.batchStartedTainted`. */
  batchStartedTainted?(): boolean;
  /** See `Agent.heldProviderSearch`. */
  heldProviderSearch?(): boolean;
  /** Where a target the owner did not name comes from in this agent's run, as far as the run
   *  knows it (a trigger's, a workflow's, a sub-agent, a helper's thread). Absent: read from the
   *  agent's taint (`readContent`), else unknown. */
  readonly sendOrigin?: import('../core/origin-notices.js').SendOrigin | undefined;
  /** The hosts the owner was shown when stamping the schedule this run is a run of, or the steps of
   *  the saved workflow this agent runs a step of (`RunTaint.confirmedReadHosts`): a read from one
   *  of them is not asked about, a send to one is. Never part of the hosts a shell command may
   *  reach. A sub-agent gets its parent's. Absent: none. */
  readonly confirmedReadHosts?: ReadonlySet<string> | undefined;
  /** The language of the questions the agent asks in its own words. */
  readonly noticeLanguage?: import('../core/notice-language.js').NoticeLanguage | undefined;
  /** The thread's persisted record that the conversation read content from outside. */
  readonly conversationLatch?: import('../core/conversation-latch.js').ConversationLatch | undefined;
  /** Told of every send refused in a run nobody watches because the owner did not name the target,
   *  so the run's result can say so. A sub-agent tells its parent's. */
  readonly onOriginRefused?: ((refusal: import('../core/origin-notices.js').OriginRefusal) => void) | undefined;
  /** Wave 1.2: has this run seen wrapped untrusted content? Read by the memory tools
   *  (`sourceUntrusted` evidence) and by spawn to propagate a child's taint to a parent
   *  that shares its Memory. */
  readonly sawUntrustedData?: boolean | undefined;
  /** DK.1 (H4): has any EXTERNAL-content tool (bash/http/read_file/media/api_setup/mail/…)
   *  run this turn? Read by `remember` — ORed with {@link sawUntrustedData} to derive
   *  `sourceUntrusted`, since the content marker is allowlist-by-omission. */
  readonly sawExternalContentTool?: boolean | undefined;
  /** DK.1 F5: has THIS CONVERSATION (sticky across turns, not just this run) ingested untrusted
   *  content? Read by `remember`/`memory_block_edit`/`memory_retire` — ORed with the per-run
   *  signals so a deferred injected write ("remember … on your next reply") on a later clean turn
   *  still routes to pending_review instead of active+pinned. */
  readonly conversationSawUntrusted?: boolean | undefined;
  /** DK.1: whether the durable knowledge substrate is on for this agent — read by spawn so a
   *  child inherits the flag (else a sub-agent on an ON tenant would still run legacy extraction). */
  readonly durableMemoryEnabled?: boolean | undefined;
  /** Wave 1.2: mark this run as having seen untrusted content — used by spawn to
   *  propagate a shared-Memory child's taint onto the parent. Arms the run-scoped
   *  marker AND the sticky conversation latch; use {@link restoreConversationTaint}
   *  when only the latter is true. */
  noteUntrustedData?(): void;
  /** Arm ONLY the sticky conversation latch. The gate is the same either way (both OR into
   *  `deriveTurnUntrusted`) — the difference is what gets REPORTED: the review chip names the
   *  cause, so arming the marker for a taint that was merely inherited tells the operator this
   *  turn read something external when nothing did. */
  restoreConversationTaint?(): void;
  /** The current tool batch as an identity, undefined outside one. A write approval sends in
   *  this batch only (`http_request`). */
  approvalBatch?(): object | undefined;
  readonly spawnDepth?: number | undefined;
  readonly secretStore?: SecretStoreLike | undefined;
  readonly userId?: string | undefined;
  readonly activeScopes?: MemoryScopeRef[] | undefined;
  readonly isolation?: IsolationConfig | undefined;
  readonly autonomy?: AutonomyLevel | undefined;
  /** The language this agent asks its confirmation questions in (`'de' | 'en'`): the run's
   *  `runLanguage` when it has one, else the instance's. */
  readonly dialogLanguage?: 'de' | 'en' | undefined;
  /**
   * The language of the page the person who started this run reads, when the run was started
   * from one that said so (the Web UI's chat). The agent's questions to a person follow it;
   * what the model reads and the engine's notices (pushes, mails) do not. Set per run by the
   * session; a sub-agent and a workflow step get their caller's. Absent: the instance's language.
   */
  readonly runLanguage?: 'de' | 'en' | undefined;
  /**
   * Whether a person named exactly this file or calendar as a fixed target of the reviewed
   * contract this run holds (`CapabilityContract.targets`). Optional: an agent without it names
   * none, and a handler reads `=== true`.
   */
  contractNamesTarget?(target: import('../core/send-target.js').SendTarget): boolean;
  /**
   * The sheet ID the reviewed contract this run holds binds in the spreadsheet `target`
   * (`ContractTargets.sheets`), under the same conditions as `contractNamesTarget`; `undefined`
   * when it binds none. Optional: an agent without it binds no sheet, and no write is lifted.
   */
  contractSheetOf?(target: import('../core/send-target.js').SendTarget): number | undefined;
  /**
   * The capability contract that governs a tool call dispatched now, or why none does.
   * The one question both readers ask — the danger check in the agent loop and the
   * `http_request` tool's first-use-consent gate — so the two cannot disagree about the
   * same call. A function, not the field: the field alone does not know whether the run
   * has read external content, and a reader that took it directly would skip that check.
   * See `types/capability-contract.ts`.
   */
  governingContract(): import('./capability-contract.js').GoverningContract;
  /** Records on the run that a write was refused because its grant was withheld only for the
   *  workflow's unrecorded origin (`GoverningContract.unrecordedOrigin`). Called by the refusal
   *  itself, never from a result's text. */
  noteUnrecordedWithheld?(): void;
  readonly toolContext: import('../core/tool-context.js').ToolContext;
  /**
   * Mutable session-scoped counters shared with sub-agents. See
   * {@link SessionCounters}.
   */
  readonly sessionCounters: SessionCounters;
  /**
   * Return and clear the tier downgrade chosen at the most recent permission GO
   * ("Run on balanced" on a deep-tier consent gate), if any. The spawn handler
   * reads this to clamp deep specs to the cheaper tier. Optional: ad-hoc agents
   * built outside a Session never produce one.
   */
  consumePendingDowngrade?: () => import('./models.js').ModelTier | undefined;
  /**
   * Per-conversation store of large tool results evicted at the last
   * compaction. The `recall_tool_result` tool reads it to re-fetch a payload
   * by handle id. Owned by the Session; undefined for ad-hoc Agents built
   * outside a Session. See {@link import('../core/tool-result-blob-store.js').ToolResultBlobStore}.
   */
  readonly toolResultBlobStore?: import('../core/tool-result-blob-store.js').ToolResultBlobStore | undefined;
  /**
   * IANA timezone for the human user, propagated to sub-agents so scheduled
   * times render in the user's wallclock. Mutable (no `readonly`) so the host
   * Session can refresh it per /run without recreating the Agent; sub-agent
   * spawn paths read this live value when constructing child Agents.
   */
  userTimezone?: string | undefined;
}
