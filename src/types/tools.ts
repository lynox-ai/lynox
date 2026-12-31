// === 4.2 Tool Contract ===

import type { BetaTool } from '@anthropic-ai/sdk/resources/beta/messages/messages.js';

import type { IAgent, ProviderConfigSnapshot } from './agent.js';
import type { AutonomyLevel, CostSnapshot } from './modes.js';
import type { ModelTier } from './models.js';
import type { UntrustedCause } from '../core/untrusted-signals.js';
import type { CallApiCost, CallConnection, CallContract, CallFiled, GrantLift } from '../core/call-connection.js';
import type { ContainedRefusalReason } from '../core/containment.js';
import type { SendTarget } from '../core/send-target.js';
import type { HostPolicyContext } from '../core/network-guard.js';
import type { ToolContext } from '../core/tool-context.js';

export type ToolHandler<TInput = unknown> =
  (input: TInput, agent: IAgent, call?: ToolCallContext) => Promise<string>;

/**
 * What the engine settled about one call before its handler runs. `writeTarget` is the file a
 * tool with `ToolEntry.writeTarget` writes, resolved ONCE for the call: the Permission Guard
 * judged this file, so the handler writes exactly it and does not resolve the path again (a link
 * set between the two would otherwise redirect the write to a file nobody judged). `null`: the
 * path resolved to nothing writable, and the handler refuses. Absent: nothing was resolved for
 * this call (a direct call), and the handler resolves the path itself. `readTarget` is the same
 * for the file a tool with `ToolEntry.readTarget` reads: the handler reads exactly the file the
 * guard judged, so a link set in between cannot hand it a file the sensitive-path question never saw
 * (on Linux; what other platforms still follow is said at `openResolvedRead` in the file tools).
 */
export interface ToolCallContext {
  readonly writeTarget?: string | null | undefined;
  readonly readTarget?: string | null | undefined;
}

/**
 * Structured payload a tool's `destructive.check` may return INSTEAD of a plain
 * action-label string, when the consent gate carries information beyond "this
 * mutates data". The spawn-agent deep-tier consent gate is the first user: it
 * names the tier, the estimated cost, and the provider a deep delegation would
 * run on, so the user can make an informed call before authorising expensive work.
 *
 * The permission guard renders `message` as the GO text verbatim (it IS the whole
 * warning, not a suffix); the structured fields let a UI render a richer card and,
 * when `downgradeTo` is set, offer a cheaper alternative.
 *
 * `provenance` is OPTIONAL and only set where the engine can PROVE the data path
 * (e.g. a control-plane provider registry naming the processing region). It is
 * deliberately left undefined in the public engine rather than guessed — a wrong
 * region claim is worse than none.
 */
export interface WarningPayload {
  message: string;
  tier?: ModelTier | undefined;
  costUsd?: number | undefined;
  provider?: string | undefined;
  provenance?: string | undefined;
  /**
   * Present => the GO may offer to run on this cheaper tier instead. Reserved for
   * the spawn-consent deny→balanced path (PR2b): the deep-tier check (PR2a) does
   * not set it yet, so today no producer populates this field by design.
   */
  downgradeTo?: 'balanced' | undefined;
}

export interface ToolEntry<TInput = unknown> {
  definition: BetaTool;
  /**
   * The definition a locked turn (a mandate's, `toolLockFor`) sends instead of `definition`,
   * for a tool whose own text is written for the owner. The name and the input schema's
   * properties stay those of `definition`: only descriptions differ, so a call the model makes
   * reaches the same handler with the same input.
   */
  lockedDefinition?: BetaTool | undefined;
  handler:    ToolHandler<TInput>;
  /**
   * When true, the tool handles its own user confirmation via
   * agent.promptUser() — the Permission Guard skips the generic warning
   * in interactive mode but still BLOCKS in autonomous mode.
   *
   * Use this for tools that show a meaningful preview to the user
   * (e.g. mail_send shows To/Subject/Body) instead of the guard's
   * generic "sends external mail" warning.
   */
  requiresConfirmation?: boolean | undefined;
  /**
   * `secret:NAME` references in this tool's input travel as written: the engine does not resolve
   * them before the handler runs. Two kinds of tool declare it:
   *
   * - a tool that stores its input (a workflow it imports or edits): resolving would store a
   *   plaintext credential where a reference belongs;
   * - a tool that hands work to a child agent (`spawn_agent`, `run_workflow`): the child resolves
   *   what it needs through its own store, under its own scope and consent, where it uses it.
   *   Resolved here, the plaintext would travel in the child's task text, into its prompt and
   *   its run history.
   *
   * Declared on the tool, not kept as a list of names: a tool that newly builds a child agent
   * must declare it, and `secret-refs-verbatim.test.ts` fails when one does not.
   */
  secretRefs?: 'verbatim' | undefined;
  /**
   * A check of the call as the model wrote it, asked by the agent before any gate and before its
   * `secret:` references are resolved: a string refuses the call with that text, and nothing of
   * the call runs. A workflow step that repeats one recorded call sets it, so the call is held to
   * the recording in the form the recording has (`runtime-adapter.ts`, `heldToRecordedCall`).
   */
  admitCall?: ((input: unknown) => string | null) | undefined;
  /**
   * The tool can hand its write to the approval queue (`Agent.fileApproval`): in a run that
   * may file, the danger check lets an askable call through, and the handler files at its
   * consent step instead of asking. Declared by the tool, not derived from the guard's sets,
   * because a guard branch can cover a tool that must never be filed (`mail_connect`).
   */
  queueable?: boolean | undefined;
  /**
   * Optional redactor for the tool input before it is captured in the
   * audit trail (channels.toolEnd → run_tool_calls.input_json). Tools
   * that handle sensitive payloads (e.g. mail bodies) return an
   * audit-safe shape with the sensitive fields removed/replaced.
   * Returning the input unchanged is equivalent to omitting the hook.
   */
  redactInputForAudit?: ((input: TInput) => unknown) | undefined;
  /**
   * For a tool that answers a call it did not carry out with an ordinary string (a refusal, a
   * failed check): the reason, read from that answer, or null when the call was done. A reason
   * makes the returned answer a soft failure, exactly as a thrown `ToolSoftFailure` with that
   * answer would: the model reads the same text, the ledger records the reason, and the call is
   * not shown as done. The tool reads only its own answer's form, never content it passed on.
   */
  failureOf?: ((answer: string) => string | null) | undefined;
  /**
   * With `failureOf`: a call it reads as not carried out also reaches the model as an error
   * result (`is_error`; the OpenAI wire marks the text instead), not only as a soft failure in
   * the ledger. The text stays the same. For a tool whose refusal the model would otherwise
   * read past and report as done (a schedule that was not created).
   */
  failureIsError?: true | undefined;
  /**
   * For a tool that writes a file named by its `path` field: the file it would write for that
   * path, resolved as its handler resolves it (the workspace, a link in it, the artifacts
   * directory), or `null` when the handler would refuse the path. The Permission Guard reads its
   * sensitive-path rules against this as well as against the path as written, so a link or a
   * confinement cannot put the file written out of the rules' sight. Declared here, next to the
   * handler that resolves the same way, so the guard needs no import of the tool. The engine calls
   * it once per call and hands the result to the guard and to the handler (`ToolCallContext`).
   */
  writeTarget?: ((path: string) => string | null) | undefined;
  /**
   * For a tool that reads a file named by its `path` field: the file it would read for that path,
   * resolved as its handler resolves it, or `null` when the handler would refuse the path. As for
   * `writeTarget`, the engine calls it once per call, the Permission Guard reads its sensitive-path
   * rules against it, and the handler reads exactly it (`ToolCallContext.readTarget`).
   */
  readTarget?: ((path: string) => string | null) | undefined;
  /**
   * Declares this tool as destructive. The Permission Guard warns in
   * interactive mode and BLOCKS in autonomous mode based on this flag.
   *
   * - `mode: 'data'`     → "destroys stored data" (e.g. data_store_drop)
   * - `mode: 'external'` → "modifies external data" (e.g. google_calendar create_event)
   *
   * For action-discriminated tools (e.g. google_drive: only "upload"/"share"
   * are destructive, "search"/"read" are safe), provide `check`. It returns
   * the action label for destructive inputs, or `null` for safe ones. Omit
   * `check` for always-destructive tools.
   *
   * `check` may instead return a {@link WarningPayload} — used when the gate
   * carries richer information than an action label (the spawn-agent deep-tier
   * consent gate names tier + cost + provider). The guard renders the payload's
   * `message` verbatim. The optional second argument `ctx` carries the run's
   * `autonomy`, so a check can opt OUT of gating in autonomous mode (spawn does:
   * the handler clamps deep→balanced headlessly instead of refusing), and the
   * calling agent's `parentProvider` config, so a check can see what a child it
   * would build inherits (spawn: the model a profiled parent is pinned to).
   * Only the agent's own guard call has one.
   *
   * Colocating this with the tool registration keeps the write-action
   * set next to the input schema — adding a new write action no longer
   * requires updating a separate enumerated list in the guard.
   */
  destructive?: {
    mode: 'data' | 'external';
    /**
     * Whether a call is destructive, and how to word it. PURE and idempotent: the guard calls it
     * more than once per call (the decision, a payload's re-read, and for a question in another
     * language its wording), and every call must answer the same.
     */
    check?: (input: TInput, ctx?: { autonomy?: AutonomyLevel | undefined; parentProvider?: ProviderConfigSnapshot | null | undefined; /** The language a payload's message is written in. */ language?: 'de' | 'en' | undefined }) => string | WarningPayload | null;
  } | undefined;
  /**
   * What a call writes OUTSIDE the instance — sends, creates or changes something at a
   * provider or a third party — as a short label (the method, the action), or `null` for a
   * call that writes nothing outside. A mandate's call that returns a label leaves an actor
   * trail (`audit-log.ts`). Separate from `destructive`, which answers a different question
   * (what to ask before running): creating a new spreadsheet risks no existing data and asks
   * nothing, and it still writes at the provider. A tool whose `destructive.mode` is
   * `'external'`, and every mail write tool, must declare this. Two tests check it: one over
   * the registry a booted engine builds (`audit-log-boot.test.ts`), and one over the
   * integration tools, which a booted engine registers only once an account is connected
   * (`audit-log.test.ts`, a list it names). A new integration tool is checked once it is on
   * that list, so add it there.
   */
  outwardWrite?: ((input: TInput) => string | null) | undefined;
  /**
   * What a mandate's outward write lands in, beside its label: the object and the place in it the
   * person would name (a spreadsheet and a range), or `null` where the label says enough. Never
   * content. Added to the trail row's target (`Agent._beginOutwardTrail`); a declaration that
   * throws leaves the row with the label alone, since the row itself must still be written.
   */
  outwardWriteTarget?: ((input: TInput) => string | null) | undefined;
  /**
   * What a call reads from OUTSIDE the instance — a provider's API, a third party, the public
   * web — as the target it reads (host and path, an action), or `null` for a call that reads
   * nothing outside. Never content, and never a query or a search text: a search can carry a
   * customer's name. A mandate's call that returns a target leaves a `read` row before it runs,
   * and does not run without it (`Agent._recordOutwardRead`). A write that reads first — a
   * reply reads the mail it answers — declares both. A tool a mandate may use declares this
   * exactly when it is on `MANDATE_OUTWARD_READERS` (`mandate-tool-lock.ts`).
   */
  outwardRead?: ((input: TInput) => string | null) | undefined;
  /**
   * What a call reads of MAIL THE INSTANCE STORES — the inbox store, a copy of mail from
   * outside — as the target it reads (an action, an item id), or `null` for a call that reads
   * none. Never content. A mandate's call that returns a target leaves a `read` row before it
   * runs and does not run without it, as for `outwardRead` (`Agent._recordOutwardRead`): mail
   * is in the trail on every way it is read, the stored copy included (sec-core 2026-11-03).
   * A tool a mandate may use declares this exactly when it is on `MANDATE_STORED_MAIL_READERS`.
   */
  storedMailRead?: ((input: TInput) => string | null) | undefined;
  /**
   * Where a call SENDS to, as the person would name it: each mail address and each host the
   * call delivers to, normalized (`send-target.ts`), or `null` for a call that sends to no
   * target the model chose (a read). Read from the input as the model wrote it, before any
   * secret is resolved. A declaration that throws means the targets are unknown, and unknown
   * counts as foreign. A tool reads its targets with the same parser its handler sends with,
   * so the list checked is the list sent. An empty list is no assurance: it says the input
   * names no target, not that the call sends to none (a reply without an override still goes
   * to the mail's sender). A reader never treats `[]` as owner-known.
   */
  sendTargets?: ((input: TInput) => readonly SendTarget[] | null) | undefined;
  /**
   * Like `sendTargets`, but read only while the conversation latch is set: once something from
   * outside the owner's own words is in the conversation. For a call that is a plain read on a
   * clean conversation and can carry data out only after foreign content arrived: its address
   * can hold what the conversation holds, in the path, the host name or the query. Same contract
   * as `sendTargets`. Read only when `sendTargets` is absent or returns `null` for the call (a
   * tool whose writes declare targets and whose reads do not).
   */
  sendTargetsWhenLatched?: ((input: TInput) => readonly SendTarget[] | null) | undefined;
  /**
   * True for a call that declares send targets (`sendTargets`) but is a read when the owner
   * makes it: the origin check then reads it as a read, by `sendTargetsWhenLatched` only. Never
   * read for anyone else, whose call keeps its send targets. A declaration that throws counts
   * as `false`.
   */
  sendIsOwnerRead?: ((input: TInput) => boolean) | undefined;
  /**
   * The item a call WRITES to or acts on: a Google file or folder ID (`documentTargets`), or a
   * calendar (`calendarTargets`). Read only while the conversation latch was set before this call's
   * batch: where `sendTargets` is absent or returns `null` for the call, in place of it; where
   * `sendTargets` returns a list (a share's address, an event's guests), in a pass of its own after
   * that list passed, with its own question, and never as a filed call (`Agent._writeTargetsAfterSend`).
   * `null` for a call that acts on no existing item (a read, a create); `[]` for one whose item is
   * the account's own (My Drive, the main calendar). Unlike `sendTargetsWhenLatched`, these targets are checked as a WRITE: not as a read
   * (no connected API's host and no search result makes one known), and the question and the
   * refusals name the item and the call's act (`writeTargetNoun`). On a conversation without
   * foreign content nothing is checked: no outside text can have chosen the ID. Known are the IDs
   * the owner named (typed, or a docs.google.com or drive.google.com address that holds it; a
   * calendar as the address it is written as) and the files this conversation created
   * (`IAgent.createdDocuments`). Same contract as `sendTargets` otherwise: a declaration that
   * throws makes the target unknown, and unknown counts as foreign.
   */
  writeTargetsWhenLatched?: ((input: TInput) => readonly SendTarget[] | null) | undefined;
  /**
   * The one file or calendar this call writes to, when the call has the narrow form a fixed target
   * of a reviewed contract may lift (`CapabilityContract.targets`), else `null`. Only that form: a
   * call with any other action, field or recipient returns `null` and stays asked or refused. The
   * agent skips this tool's own `destructive` rule for the call only when the run's contract names
   * the target (`Agent.contractNamesTarget`), and tells the handler which target it lifted
   * (`currentCallLiftedTarget`); the handler checks the same form again and refuses on any
   * difference. Absent: the tool is never lifted. A declaration that throws lifts nothing.
   */
  contractTargetOf?: ((input: TInput) => SendTarget | null) | undefined;
  /**
   * The Google file a call reads, as the input names it; `null` for a call that reads none. The
   * agent notes it for the conversation (`CreatedDocuments.noteRead`) when the call has run, whatever
   * it returned, and again from the history when a thread is loaded. A write to that file after
   * foreign content is asked about even when the owner named its ID (`writeTargetsWhenLatched`).
   * Must not throw; one that does notes nothing.
   */
  documentRead?: ((input: TInput) => string | null) | undefined;
  /**
   * Whether a fixed contract target is, right now, a file or a calendar the connected account owns
   * and shares (or publishes) with no one, read again from Google at the moment of the call. Asked
   * for every call the agent would lift for that target (`contractTargetOf`), after the guard found
   * nothing else: only `true` lifts it, and a lifted write to a file this conversation read is then
   * not asked about as a read-back (`Agent._checkReadBackWrite`). Anything but `true`, a failed
   * read or a throw included, leaves the call unlifted. Absent: never lifted. `stop` is the run's
   * own stop: once it fires, nothing more is read and the answer is not `true`. `call` carries the
   * call's input and the sheet the run's contract binds in the target (`Agent.contractSheetOf`,
   * `undefined` when it binds none): a tool that writes to one sheet of a file answers `true` only
   * when the call writes to that sheet; a tool without sheets ignores it.
   */
  targetPrivateNow?: ((target: SendTarget, stop?: AbortSignal, call?: { readonly input: unknown; readonly sheetId: number | undefined }) => Promise<boolean>) | undefined;
  /**
   * The address a read fetches, exactly as the input names it, when nothing else of the call can
   * carry data (no body, no header the model set); otherwise `null`. While the latch is set, a
   * call whose address a search in this conversation listed as a result
   * (`IAgent.searchResultAddresses`) passes the origin check without a question: the provider
   * wrote that address, not the model (which results come back still depends on the query; see
   * `SearchResultAddresses`).
   */
  readAddress?: ((input: TInput) => string | null) | undefined;
  /**
   * Whether a read's address carries another address (`carriesAddress`). While the latch is set,
   * such a read is asked about whatever its host, unless a search listed its exact address.
   */
  readCarriesAddress?: ((input: TInput) => boolean) | undefined;
  /**
   * The address a read sends, with or without headers and body; `null` for a call that reads none.
   * While the latch is set, a read whose path or query carries data (`addressCarriesData`) is asked
   * about whatever its host, unless a search listed its exact address, and every question about a
   * read shows this address, masked (`shownAddress`).
   */
  readUrl?: ((input: TInput) => string | null) | undefined;
  /**
   * Set on a tool whose handler checks a read's query for data itself, for every GET and HEAD on
   * every host, with its own question: in an owner's run that can ask them, the origin check then reads
   * only the path, so the query is not asked about twice. In a run of someone the owner let in, or one
   * that cannot ask anyone, the origin check reads the query too. A read with a body (`readBody`)
   * is no GET or HEAD, so the origin check reads its query in every run.
   */
  readQueryCheckedByHandler?: true | undefined;
  /**
   * The headers a read sends, as the model wrote them; `null` for none. The origin check reads them
   * before any `secret:` reference is resolved, and never the credential the handler attaches from a
   * connected API's profile afterwards. While the latch is set, a read whose headers carry data
   * (`headersCarryData`) is asked about whatever its host, and its question shows them, masked
   * (`shownHeaders`).
   */
  readHeaders?: ((input: TInput) => Readonly<Record<string, string>> | null) | undefined;
  /**
   * The body a read sends, for a tool whose read can carry one (a provider's search sent as a
   * `POST`); `null` for none. While the latch is set, a read whose body carries data
   * (`bodyCarriesData`) is asked about whatever its host, as one whose address or headers do, and
   * its question shows the body, masked (`shownBody`).
   */
  readBody?: ((input: TInput) => string | null) | undefined;
  /**
   * A refusal the handler would give for this call anyway, read before anyone is asked about it:
   * the call ends with this text as its error and nobody answers a question that cannot change
   * the outcome. `null` means nothing: every check after it (where the targets come from, the
   * guard's question) runs exactly as without this field. It can only refuse; no return value
   * skips a question or lets a call through. A throw refuses the call with a fixed text, never
   * the exception's message, and nothing runs. It reads the input as the model wrote it, before
   * `secret:` references are resolved: where the handler would see another value, it returns
   * `null`. The text is the tool's own wording, written by its code, never a value of the input
   * taken as a whole. `run` is the calling run's autonomy, for a refusal that depends on whether
   * anybody watches it. It may also refuse a call no answer should send, with the form that would
   * pass named in its text, so the model sends that form instead of a question being raised
   * (`http_request`: a read of a connected store on another API version). `ctx.apiStore` is the
   * connections store where the run has one; a refusal that needs it returns `null` without it.
   */
  refusesUnasked?: ((input: TInput, ctx: HostPolicyContext & Partial<Pick<ToolContext, 'apiStore'>>, run: { readonly autonomy: AutonomyLevel | undefined }) => string | null) | undefined;
  /**
   * The address a call SAVES for later credentialed sends, exactly as the input names it: the
   * token endpoint a profile the call saves will post a client ID and client secret to (`api_setup`
   * create/update). Otherwise `null`. Where it is not `null`, the target `sendTargetsWhenLatched`
   * declares for the call is checked as that save, not as a read: no exception for an address a
   * search listed or for the host of a connected API, an address that carries another address
   * (`carriesAddress`) is asked about whatever its host, and the question and the refusals say
   * "save". `sendTargetsWhenLatched` must declare this address's host for the same input.
   * Throws for an address that is set but cannot be read (not text): the call is then refused as
   * an unreadable save, never let through.
   */
  credentialAddress?: ((input: TInput) => string | null) | undefined;
  /**
   * When true, calling this tool ENDS the agent's turn: after the tool_result
   * is appended and checkpointed, the loop returns the turn's text instead of
   * looping back to the model. Use for terminal tools whose whole job is a
   * final side effect with nothing more to say (e.g. `suggest_follow_ups`,
   * which emits end-of-turn suggestion chips) — this skips the extra
   * full-context round-trip a regular tool would force before `end_turn`.
   */
  endsTurn?: boolean | undefined;
  /**
   * Extended usage guidance loaded ON FIRST USE instead of shipping in the
   * always-cached tool `description`. Keep the selection-critical "what it does /
   * when to use / core actions" in `definition.description` (the model needs that
   * to pick + call the tool the first time); move the fat narrative — recovery
   * rules, anti-patterns, post-first-call flow — here.
   *
   * It is NOT part of `definition`, so it never reaches the wire tool schema and
   * never enters the cached prompt prefix. The agent loop injects it once per
   * thread, the first time this tool is called (success OR error), as a
   * model-only carrier text block AFTER the cache breakpoint — cache-safe, and
   * suppressed from the chat UI (see `TOOL_GUIDANCE_MARKER`). Provider-agnostic:
   * it rides the same tool-result carrier on Anthropic and the OpenAI-compatible
   * (Mistral) path. This is the classifier-free interim prefix reducer that
   * stacks with a later tool-availability classifier.
   */
  detailedGuidance?: string | undefined;
  /**
   * The guidance a locked turn gets instead of `detailedGuidance`, for a tool whose guidance is
   * written for the owner. `''` sends none. Left out, a locked turn gets `detailedGuidance`.
   */
  lockedGuidance?: string | undefined;
  /**
   * What reversing this tool's effect takes — the declaration half of the undo
   * contract (PRD bulk-changes-reversible §1.4). A SEPARATE axis from
   * `destructive`: `destructive` says "needs consent", `undo` says "how the
   * effect comes back". The tools that write most (`write_file`, `http_request`)
   * carry no `destructive` at all, so the two must not be folded.
   *
   * - `restorable`    — the effect overwrites or removes existing state; putting
   *                     it back needs a before-image of that state.
   * - `compensatable` — the effect only creates; reversing it deletes what was
   *                     created, no before-image needed.
   * - `none`          — lynox cannot reverse it (sent, executed, left the system).
   *
   * A function classifies per input and returns `null` for an input with no
   * effect (an HTTP GET). The declaration states what reversal REQUIRES, not
   * that anything was captured: an ordinary call records no before-image
   * anywhere (only a bulk run's ledger does), so `restorable` is not a promise
   * that this particular call can be undone.
   */
  undo?: UndoKind | ((input: TInput) => UndoKind | null) | undefined;
}

export type UndoKind = 'restorable' | 'compensatable' | 'none';

// === 4.3 Stream Event Union ===

import type { BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages.js';
export type { BetaUsage as Usage };

/**
 * One delegated child in a `spawn_agent` batch, as announced to the UI.
 *
 * `id` is what every later event keys on, and it exists because `name` cannot
 * carry that load: the name is model-chosen and the engine enforces only length
 * and control-character limits (`validateSpawnInput`), so one batch may well
 * hold two children called "researcher". Keying on the name merges their
 * activity into one row; keying on `id` keeps them apart. `name` stays purely
 * a display label.
 */
export interface SpawnedSubAgent {
  /** Stable within the run: `<spawnId>:<index>`. Unique by construction. */
  id: string;
  /** Model-chosen label. Display only — NOT unique within a batch. */
  name: string;
  /** Built-in role id, when the spawn requested one. */
  role?: string | undefined;
  /** Concrete model this child runs on (sanitized id, not the tier). */
  model?: string | undefined;
  /** Resolved capability tier this child runs on (fast/balanced/deep). Lets the
   * spawn panel show what was actually delegated to, separately from the model id. */
  tier?: ModelTier | undefined;
  /**
   * Set when this child was clamped down from deep to balanced because the user
   * chose "Run on balanced" at the consent gate. Lets the result + spawn panel
   * label the run honestly (predicate 5: "ran on balanced — you declined deep;
   * quality may be lower") instead of presenting a silent downgrade.
   */
  downgraded?: boolean | undefined;
}

export type StreamEvent =
  | { type: 'text';        text: string;                           agent: string; subAgent?: string | undefined }
  | { type: 'thinking';    thinking: string;                       agent: string; subAgent?: string | undefined }
  | { type: 'thinking_done';                                       agent: string; subAgent?: string | undefined }
  // `toolUseId` is the provider's id of the tool_use block. It pairs a result with its
  // call when one turn holds several calls of the same tool (the step recorder reads it).
  | { type: 'tool_call';   name: string; input: unknown;           agent: string; toolUseId?: string | undefined; subAgent?: string | undefined; subAgentId?: string | undefined }
  | { type: 'tool_progress'; tool: string; phase: string;          agent: string; subAgent?: string | undefined }
  | { type: 'api_cost'; tool: string; profileId: string; profileName: string;
      endpoint: string; costUsd: number; source: 'response' | 'profile'; agent: string; subAgent?: string | undefined }
  /** `grant`: the write grant that let this call's write through (`GrantLift` says what the mark means and does not).
   *  `connection`: the connection and grant the call resolved its URL to (`CallConnection` says what the stamp means
   *  and does not); absent when nothing was resolved. Every agent's result carries it. The step recorder writes it
   *  onto the step's call row; a conversation's own row takes it from the call slot, not from this event.
   *  `contract`: where the call stood toward the run's contract (`CallContract`). `filed`: how its filing for
   *  the owner's approval ended (`CallFiled`). Both reach the step's row the same way.
   *  `softFailure`: the call failed in a way the model reads as a plain result (`ToolSoftFailure`), so `isError`
   *  stays unset, as in the model's own view and in a reloaded thread. The step recorder writes it as an error.
   *  `contained`: the call was refused because the chat read data through a store connection
   *  (`ContainedRefusal.reason`); the chat's view keys its "plan in a new chat" button on it.
   *  `wayOut`: `false` where a new chat would refuse the call the same (`ContainedRefusal.noWayOut`); the
   *  chat's view then shows no button. Absent otherwise; it does not change `contained`. */
  | { type: 'tool_result'; name: string; result: string;           agent: string; toolUseId?: string | undefined; isError?: boolean | undefined; subAgent?: string | undefined; subAgentId?: string | undefined; grant?: GrantLift | undefined; connection?: CallConnection | undefined; contract?: CallContract | undefined; filed?: CallFiled | undefined; apiCost?: CallApiCost | undefined; softFailure?: true | undefined; contained?: ContainedRefusalReason | undefined; wayOut?: false | undefined }
  | { type: 'spawn';       spawnId: string; subAgents: SpawnedSubAgent[];
      estimatedCostUSD?: number | undefined;                       agent: string }
  // 5s heartbeat for a running batch. `running` and the keys of `lastToolBySub`
  // are `SpawnedSubAgent.id`s, not names — see the note on that interface.
  | { type: 'spawn_progress'; spawnId: string; elapsedS: number; running: string[];
      lastToolBySub: Record<string, string>; agent: string }
  // `costUsd` is the child's OWN actual spend (its cost snapshot), reported
  // whether it finished, failed, or was aborted — a child that died halfway
  // still spent what it spent. It is already counted in the turn's aggregate;
  // this breaks that aggregate down to where the money went.
  // `refused`: set only with `ok: true`, when the child made at least one tool call and every
  // one was refused because the chat read data through a store connection (`contained`).
  | { type: 'spawn_child_done'; spawnId: string; subAgent: string; subAgentId: string;
      ok: boolean; elapsedS: number; costUsd: number;              agent: string; refused?: true | undefined }
  | { type: 'turn_end';    stop_reason: string; usage: BetaUsage;  model?: string | undefined; contextWindow?: number | undefined; agent: string }
  // `fatal` separates two meanings this channel used to carry under one name:
  // `the run is dead` (agent.ts, iteration limit) and `something went wrong and
  // I am continuing` (stream.ts, unparsable tool input, which substitutes
  // `input:{}`). No receiver could tell them apart, so the client marked a live,
  // billing run as `not sent — tap to retry`.
  //
  // OPTIONAL here, REQUIRED at the emit boundary — see `EmittedStreamEvent`.
  // This type is published (`@lynox-ai/core/types`), so a required field would
  // break every external constructor of an error event for a flag they have no
  // stake in. The compiler force belongs where the emitters are, not where the
  // consumers are.
  // `subAgent`/`subAgentId` are set when the error was raised inside a spawned
  // child and forwarded by `spawn` — same stamp as `tool_call`/`tool_result`.
  | { type: 'error';       message: string; fatal?: boolean | undefined; agent: string; subAgent?: string | undefined; subAgentId?: string | undefined }
  | { type: 'warning';     code: string; detail?: string | undefined; agent: string; reason?: string | undefined }
  // `afterTurnEnd`: the failed attempt had already sent its `turn_end` (its reply reached
  // `message_delta`), so a consumer that marks call boundaries at `turn_end` knows the end it
  // saw was this attempt's own, not the previous call's.
  | { type: 'retry';       attempt: number; maxAttempts: number; delayMs: number; reason: string; agent: string; afterTurnEnd?: boolean | undefined }
  | { type: 'cost_warning';  snapshot: CostSnapshot;               agent: string }
  | { type: 'continuation';  iteration: number; max: number;       agent: string }

  // `pipelineId` names one run of a workflow, not the workflow: two runs of a turn can name their
  // steps alike. The cost estimate before a run carries none. `elapsed` is in seconds: how long the
  // run (or the step) has been going, set where the event is not sent at its start.
  | { type: 'pipeline_start'; pipelineId: string; name: string;
      steps: Array<{ id: string; task: string; inputFrom?: string[] | undefined }>; elapsed?: number | undefined; agent: string }
  | { type: 'pipeline_progress'; pipelineId?: string | undefined; stepId: string; status: 'started' | 'completed' | 'skipped' | 'failed';
      detail?: string | undefined; durationMs?: number | undefined; elapsed?: number | undefined;
      summary?: string | undefined; agent: string }
  | { type: 'context_pressure'; droppedMessages: number; usagePercent: number; agent: string }
  | { type: 'context_budget'; systemTokens?: number | undefined; toolTokens?: number | undefined; messageTokens?: number | undefined;
      totalTokens: number; maxTokens: number; usagePercent: number;
      // Cost-aware budget occupancy (Session._compactionUsagePercent — the SAME
      // figure that drives `_autoCompactIfNeeded`'s offer/auto-compact triggers),
      // injected by Session's stream wrapper alongside the honest window-fill
      // `usagePercent` above. Distinct on purpose: on a large native window a
      // thread can carry cost past the compaction budget long before the real
      // window fills, so a consumer that wants a cost signal (not just window
      // fill) reads this field instead of re-deriving it from totalTokens/maxTokens.
      budgetPercent?: number | undefined; agent: string }
  | { type: 'changeset_ready'; fileCount: number; agent: string }
  // `occupancyBefore`/`occupancyAfter` are optional because an older engine on
  // the other side of this wire does not send them; the UI falls back to naming
  // no numbers rather than guessing at them.
  | { type: 'context_compacted'; summary: string; previousUsagePercent: number; occupancyBefore?: number; occupancyAfter?: number; agent: string }
  | { type: 'compaction_offer'; usagePercent: number; agent: string }

  // DK-UX: a durable-knowledge write happened this turn. A CLIENT-ONLY signal for the
  // inline chip (trusted → "gemerkt in X · undo", untrusted → review "keep/discard").
  // NOT a tool-result and never folded into model context — it renders in the web-ui from
  // the SSE side-channel only. `text` carries the raw (possibly-injected) wording for the
  // untrusted review chip; that is exactly why it stays strictly client-bound.
  // `cause` says WHY a write was routed to review, in the engine's own vocabulary
  // (`describeTurnUntrusted`). Only meaningful for `pending_review`. Without it the chip can
  // only say "from external content", which is true of every queued write and therefore tells
  // the person nothing they can judge — and a confirmation nobody can judge is a reflex, which
  // is worse than no gate because it looks like a control.
  | { type: 'knowledge_write'; id: string; subject?: string | undefined; kind?: string | undefined;
      status: 'active' | 'pending_review'; text: string; agent: string;
      cause?: UntrustedCause | undefined }
  // bulk_plan recorded a run this turn. A CLIENT-ONLY signal for the button that opens the run's
  // page: the id is the ledger's own (minted by the ledger, never taken from the model's text), and
  // the event never enters model context.
  | { type: 'bulk_run_planned'; runId: string }
  // An address an answer of this conversation may now show as a link (`AllowedTargets`): a search
  // listed it or a read opened it. Never enters model context.
  | { type: 'allowed_target'; address: string; source: 'listed' | 'read' };

export type StreamHandler = (event: StreamEvent) => void | Promise<void>;

/**
 * What core's OWN emitters must produce — identical to {@link StreamEvent}
 * except that `fatal` is REQUIRED on the error variant.
 *
 * The split exists because the two audiences need opposite things. A consumer
 * reading events wants an optional flag (it may not be there on an event from
 * an older producer). An emitter inside core must not be allowed to skip the
 * decision, because "is this turn over?" has no safe default: absent reads as
 * falsy, i.e. "keep waiting", on a stream that may already be finished.
 *
 * Assigning a plain {@link StreamHandler} here still works — a function that
 * accepts the wider event type accepts the narrower one — so this constrains
 * core's emit sites without narrowing what anyone may plug in.
 */
export type EmittedStreamEvent =
  | Exclude<StreamEvent, { type: 'error' }>
  | { type: 'error'; message: string; fatal: boolean; agent: string; subAgent?: string | undefined; subAgentId?: string | undefined };

/** A {@link StreamHandler} as core's own producers must call it. */
export type EmittingStreamHandler = (event: EmittedStreamEvent) => void | Promise<void>;

/**
 * Compile guard for the OTHER half of the split, and it has to live in `src/`:
 * `tsconfig` excludes `*.test.ts`, so a type assertion written in a test file is
 * compiled by nothing and asserts nothing. `contract/fixtures/mirrors.ts` exists
 * for the same reason and says so in its own header.
 *
 * What it pins: an error event built WITHOUT `fatal` is still a valid
 * {@link StreamEvent}. That is the published promise — external code (test
 * doubles, hook implementations) constructs these, and `@lynox-ai/core/types`
 * is a public entry point, so making the field required there would be a major
 * break for a flag those callers have no stake in.
 *
 * Mutation that must fail this: make `fatal` required on the error variant
 * above.
 *
 * What this does NOT establish, measured 2026-08-24 rather than assumed: that
 * the published surface is unchanged. It pins one sentence about `StreamEvent`,
 * and the surface is wider than that sentence. Reading `agent.onStream` back as
 * a `StreamHandler`, or forwarding a stored `StreamEvent` through it, does NOT
 * compile any more — the emit sinks hand out the narrower type. Plugging a
 * handler IN still works. Treat that as the known cost, not as a gap nobody
 * noticed.
 */
type AssertTrue<T extends true> = T;
type _PublishedErrorEventMayOmitFatal = AssertTrue<
  { type: 'error'; message: string; agent: string } extends StreamEvent ? true : false
>;

/**
 * One end-of-turn follow-up chip, as the `suggest_follow_ups` tool takes it and
 * the Web UI renders it.
 *
 * Note the asymmetry the UI applies: it DISPLAYS `label` and SENDS `task` — the
 * task text is never shown to the user before it runs as a full agent turn.
 * Anything producing suggestions must treat `task` as the security-relevant
 * field, not `label`.
 */
export interface FollowUpSuggestion {
  /** Chip text. Short — see FOLLOW_UP_MAX_LABEL_CHARS. */
  label: string;
  /** Self-contained instruction executed when the chip is clicked. */
  task: string;
}

// === 4.3b Run Event (serializable event log for async poll) ===

export interface RunEvent {
  id: number;
  type: 'thinking' | 'tool_call' | 'tool_result' | 'text_chunk' | 'turn_end' | 'error' | 'continuation';
  timestamp: number;
  data: Record<string, unknown>;
}
