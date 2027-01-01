/**
 * Which connection the engine RESOLVED for a single tool call — recorded by the
 * engine, never by the model.
 *
 * `http_request` resolves the API profile of the URL's host on every call
 * (`attachEngineManagedAuth`) and, until this existed, dropped the answer. The
 * source-connection PRD needs it kept: deleting what came from a connection
 * starts from knowing which calls touched it.
 *
 * What the stamp means, and what it does not:
 *  - "the request URL's host belongs to this profile". It is written before the
 *    request is sent, so a call refused afterwards (vetted-host refusal, egress
 *    scans, host policy, consent) is stamped too; a non-empty `output_json`
 *    marks those rows. Refusals BEFORE the resolver (rate limits, a CRLF header)
 *    leave the row unstamped.
 *    It also covers what the call SENT to the connection, not only what it read.
 *  - It is a LOWER bound, not a complete list. A call is unstamped when its host
 *    maps to no profile — including a host variant the profile does not name —
 *    when two profiles share the host. A sub-agent spawned inside a pipeline
 *    step writes no call row at all. After a cross-host redirect
 *    the stamp keeps the first host's profile. So NULL means "unknown", and a
 *    consumer must never read the column as "everything from connection X".
 *
 * The slot is per CALL, not per agent. Tool dispatch fans out concurrently, so
 * an agent field would be written by whichever call resolved last. The agent
 * opens a slot around exactly one tool dispatch (the handler, or the worker
 * pool's execute); everything that dispatch awaits runs inside it, and nothing outside it can see or fill it.
 *
 * Trust: the only writer is {@link noteCallConnection}, and its only caller is
 * the resolver in `http.ts`, fed by the profile store. No tool input reaches it,
 * so a value the model supplies cannot become the stamp.
 */
import type { SendTarget } from './send-target.js';
import { normalizeMailTarget } from './send-target.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { registerRunScope } from './detached-context.js';
import type { AuditLog } from './audit-log.js';
import type { RequestPrincipal } from './request-principal.js';
import type { ContainedConnection, ContainedRefusal } from './containment.js';

export interface CallConnection {
  /** `connections.id` of the resolved profile. */
  id: string;
  /**
   * `connections.created_at` of that row at call time; null when the profile
   * has no engine.db row (the flat-JSON fallback). Together with `id` it usually
   * tells a profile apart from one deleted and recreated under the same id — but
   * not reliably: the column has one-second resolution, so a delete and re-create
   * inside one second give the same pair. And it does NOT tell apart a
   * re-authorisation of the same row under another account, nor a change of the
   * row's base_url: an upsert keeps `created_at`. The pair names a connection
   * ROW, not a grant.
   */
  createdAt: string | null;
  /**
   * The grant the host's profile held when the call resolved its URL (`oauth_grant.grant_id`,
   * PRD connection-attribution A3): one epoch of the connection, which the row pair above cannot
   * tell apart. Like the rest of the stamp it says which connection the host belonged to, not
   * that credentials were sent: a profile without engine-managed auth, or a call refused after
   * the resolver, carries it too. Null when the profile holds none.
   *
   * It is the grant the profile holds in memory, not checked against the ledger at call time.
   * Normally `ApiStore` minted it and engine.db `connection_grants` records it for this
   * connection. Without engine.db the store keeps whatever grant a profile file brought along,
   * and a re-mint that fails (at boot, or after a credential write) leaves the old one in place
   * until the next boot. A reader therefore selects by `connection_id` and lets a grant count
   * only where the ledger records it for that same connection; any other grant, like NULL, is
   * unknown. That check does not catch an earlier epoch of the same connection (a superseded
   * grant, or one of a deleted connection with the same id), so a reader that needs the epoch
   * treats a grant that was not the connection's latest at the call's time as uncertain.
   *
   * Read before the credential attach. A grant minted after that, by a consent callback that
   * completes in between or by the attach's own renewal when it presents a token the epoch does
   * not know, is not on this call; the next call carries it.
   */
  grantId: string | null;
}

/** One call's slot. `connection` stays undefined when nothing was resolved. */
export interface CallSlot {
  connection?: CallConnection | undefined;
  /** How many reads the call's own handler makes on a connection that is not the call's: while
   *  above zero, {@link noteCallConnection} records nothing ({@link withoutConnectionStamp}). */
  stampHeld?: number | undefined;
  /** Every `<untrusted_data>` block `wrapUntrustedData` produced while this call ran,
   *  byte for byte: in the handler and in anything it awaited in the same async context
   *  (a sub-agent's prompt building included; a sub-agent's own tool calls run in their
   *  own slot). The result scan takes the closer of exactly these blocks as the engine's
   *  own (see `scanToolResult`); a closer anywhere else stays in the scan. */
  wrapped?: string[] | undefined;
  /** Aborted when the engine stops waiting for this call (its tool timeout), and when the run
   *  the call belongs to is stopped (`stoppedByRun`). A question the call raised carries this
   *  signal, so it is withdrawn with the call instead of staying open and holding the session's
   *  one pending prompt. A handler that does I/O passes it on, so a stop ends the I/O instead of
   *  waiting for the handler's own limit. */
  abort?: AbortController | undefined;
  /** Set when `abort` fired because the run was stopped, not because the call timed out. */
  stoppedByRun?: boolean | undefined;
  /** Set by {@link noteOwnStopSentence} when the handler's result already says the run was
   *  stopped, so the engine does not add its own sentence to it. */
  ownStopSentence?: boolean | undefined;
  /** How many questions this call is waiting on right now. */
  awaitingAnswers?: number | undefined;
  /** Set once anything in this call tried to reach the network (`fetchPinned`). A call that
   *  never got that far — refused before sending — took no data from its connection, so its
   *  grant does not enter the conversation's set (`ConversationGrants`). */
  contactedNetwork?: boolean | undefined;
  /** Set by {@link noteGrantLift} when a write grant let this call's write through. */
  grantLift?: GrantLift | undefined;
  /** How many calls of this call's tool batch are this same call (the same tool with the same
   *  input as the model wrote it), itself included. A write approval asked for one of them sends
   *  that many (`http_request`). */
  twins?: number | undefined;
  /** Set by the agent's danger check when it let a queueable call through to be filed for its
   *  owner's approval instead of asking or refusing (`Agent.fileApproval`). Only the slot the
   *  agent built for this call carries it: a call made from inside the handler runs in a slot
   *  of its own. */
  filing?: boolean | undefined;
  /** What the agent's check on where the call's send targets come from found, set with the slot
   *  (`Agent._checkSendOrigin`). Absent for a call whose tool declares no targets. */
  targetOrigin?: CallTargetOrigin | undefined;
  /** The fixed contract target the agent lifted this call's guard rule for (`ToolEntry.contractTargetOf`).
   *  Only the slot the agent built for this call carries it. */
  liftedTarget?: SendTarget | undefined;
  /** Set by {@link noteCallFiled} when this call's filing settled, either way. */
  filed?: CallFiled | undefined;
  /** Who makes this call, for the rows a write inside the instance leaves (`instance-trail.ts`):
   *  fixed when the agent builds the slot, from the same sources as the outward trail, so a call
   *  that settles after the next run began still writes under the principal that started it.
   *  `'exempt'` for the owner, who leaves no row; `'unnamed'` when the caller names no principal,
   *  whose writes are refused. Absent outside the agent's dispatch. */
  instanceTrail?: InstanceTrail | 'exempt' | 'unnamed' | undefined;
  /** Set once a row for a write inside the instance could not be written. Every later write of
   *  this call is refused, and the dispatch answers with the refusal text, whatever the handler
   *  made of the throw. */
  instanceRefused?: boolean | undefined;
  /** Set by {@link noteApiCost} when this call sent a request to an API whose profile has a cost. */
  apiCost?: CallApiCost | undefined;
  /** Added by {@link onCallDelivered}: each is handed the result as the model reads it. */
  delivered?: Array<(text: string) => void> | undefined;
  /** The agent's mask of stored values, the one its results pass: a text a handler builds from
   *  its input can hide a stored value in a form that mask does not see (`currentCallMask`). */
  mask?: ((text: string) => string) | undefined;
  /** Why the chat may no longer make this call, read from the record when asked; null while it
   *  may. Set by the agent with the slot. Asked after each answer to a question the handler
   *  raises ({@link heldIfContainedSince}), since the chat can become contained while it waits. */
  containedNow?: (() => ContainedRefusal | null) | undefined;
  /** Set when the chat became contained while the call ran and the call was held for it: an
   *  answer to an open question turned into a no, or a handler that refused for it itself
   *  ({@link noteHeldByContainment}). The agent then answers the call with this refusal. */
  heldByContainment?: ContainedRefusal | undefined;
  /** Set with {@link heldByContainment} when the call raised no question before it was held: the
   *  agent then answers it with the refusal alone, as the dispatch does. */
  heldWithoutQuestion?: true | undefined;
  /** The store connections this call contained its own chat for ({@link noteOwnContainment}):
   *  a containment the call caused itself does not hold it. */
  ownContainment?: ContainedConnection[] | undefined;
  /** Whether the chat is contained by something other than this call ({@link ownContainment})
   *  and the connections `alsoOwn` names, which the caller counts as its own as well. Set by the
   *  agent with the slot. */
  containedBeyondOwn?: ((alsoOwn?: readonly ContainedConnection[]) => boolean) | undefined;
}

/**
 * A request this call sent to an API whose profile has a cost, and what it cost. Counted once the
 * request went out and an answer came back, whatever its status: whether the provider bills an
 * error answer is not known here. A request refused before sending is not one.
 *  - `response`: `usd` is the number the answer gave at the profile's `cost.response_field`;
 *  - `profile`: `usd` is the profile's own `per_call` rate, an estimate;
 *  - `none`: the profile's cost model has no per-call amount, so `usd` is null.
 * Shown to the user only. No budget or cap reads it: the `response` amount is the provider's.
 */
export interface CallApiCost {
  usd: number | null;
  source: 'response' | 'profile' | 'none';
}

/** The actor of a call's writes inside the instance, captured with the slot. */
export interface InstanceTrail {
  readonly log: AuditLog | null;
  readonly principal: RequestPrincipal;
  readonly runId: string | undefined;
  /** The tool the call dispatches, for the record only. */
  readonly tool: string;
}

/**
 * Where a call stood toward the run's capability contract, as the gates of that call saw it:
 * `governing` when the contract applied, `withheld` when the run held it back after foreign
 * content, `none` when the run has no contract. `grantId` names the accepted grant the
 * contract carries (`workflow_grants.id`), also when it was withheld; absent for a contract
 * nobody accepted (one handed in through `AgentConfig`), which governs the run but grants no
 * write. It says nothing about whether any gate
 * lifted the call: that is {@link GrantLift}.
 */
export interface CallContract {
  state: 'none' | 'governing' | 'withheld';
  grantId?: string | undefined;
}

/**
 * How a call's filing for the owner's approval ended: `queued` with the entry's id, or
 * `not-queued` when nothing was filed (a duplicate, a flood, already sent, not marked, stopped,
 * a store error). Read from the filing itself, never from the result text a handler returns.
 */
export interface CallFiled {
  outcome: 'queued' | 'not-queued';
  approvalId?: string | undefined;
}

/**
 * The mark of a write a grant let through: which accepted grant (`workflow_grants.id`) and
 * which part of its contract.
 *
 * Two rules keep this field readable by later additions without a schema break:
 *  - It means "lifted by this grant", and only that. A refusal, a held-back contract, a gate's
 *    state or the call's outcome go into fields of their own, never into this one as a state:
 *    otherwise "present = lifted" turns false for every reader written against it.
 *  - `entry: 'v1'` means the one HTTP tuple of a v1 contract, and that in v1 only the write
 *    gate in `http_request` (`contractGrantsWrite`) sets the mark. A missing mark under v1
 *    does not say "the danger check did not lift": that check also lifts warn-level calls
 *    that are no write. A later mark from another place uses a new `entry` value, so records
 *    already written keep their meaning.
 */
export interface GrantLift {
  grantId: string;
  entry: 'v1';
}

const slotStorage = new AsyncLocalStorage<CallSlot>();
registerRunScope(slotStorage);

/** Run `fn` — one tool handler invocation — inside `slot`. Synchronous wrapper:
 *  it adds no microtask between the caller and `fn`. */
export function runInCallSlot<T>(slot: CallSlot, fn: () => T): T {
  return slotStorage.run(slot, fn);
}

/**
 * Run `fn` outside any call's slot: `fn`, and everything it awaits, sees no slot at all. For work
 * that a call starts but does not own — a `memory:store` subscriber, which `diagnostics_channel`
 * runs synchronously inside the publisher's slot, or a write the call leaves running after its
 * outcome row. Inheriting the slot would hand that work the call's trail, and let its refusal
 * poison a call that has already answered. Only this storage is left; every other async context
 * (run group, plan, worker) stays.
 */
export function runOutsideCallSlot<T>(fn: () => T): T {
  return slotStorage.exit(fn);
}

/**
 * Record a block `wrapUntrustedData` produced while the current call runs. Outside a
 * slot (prompt building between calls, a test calling the wrapper directly) this is a
 * no-op, so nothing recorded here can reach another call's scan. A block from
 * `wrapUntrustedData` is balanced (a literal opener, a body with every boundary tag
 * neutralized, its closer), so exempting it cannot close a block it sits inside. The
 * one other caller, `recall_tool_result`, records a stored payload that need not be:
 * there only its last closer is exempted and any closer inside it stays in the scan.
 */
export function noteOwnWrapped(block: string): void {
  const slot = slotStorage.getStore();
  if (slot) (slot.wrapped ??= []).push(block);
}

/** The current call's result says itself that the run was stopped (`bash`, the API profile
 *  questions): the engine adds no sentence of its own to it. Outside a slot a no-op. */
export function noteOwnStopSentence(): void {
  const slot = slotStorage.getStore();
  if (slot) slot.ownStopSentence = true;
}

/** How many calls of the current batch are this same call, itself included; 1 outside a slot. */
export function currentCallTwins(): number {
  return slotStorage.getStore()?.twins ?? 1;
}

/** The contract target the agent lifted the current call's guard rule for; undefined outside a slot or without a lift. */
export function currentCallLiftedTarget(): SendTarget | undefined {
  return slotStorage.getStore()?.liftedTarget;
}

/** Whether the current call was let through to be filed for approval; false outside a slot. */
export function currentCallFiling(): boolean {
  return slotStorage.getStore()?.filing === true;
}

/**
 * What the check before a send found about one call's targets. `known` lists the normalized
 * targets the check found the owner had named; `allKnown` is true only when the call named at
 * least one target and every one of them was owner-known without a question. A yes to the
 * question never sets it. `unnamed` is set when a target was not owner-known and the call went on
 * anyway (a filing, or a yes): the targets, and where they come from.
 */
export interface CallTargetOrigin {
  readonly known: readonly string[];
  readonly allKnown: boolean;
  readonly unnamed?: { readonly targets: readonly string[]; readonly origin: import('./origin-notices.js').SendOrigin } | undefined;
}

/** The current call's {@link CallTargetOrigin}; `undefined` outside a slot or without a check. */
export function currentCallTargetOrigin(): CallTargetOrigin | undefined {
  return slotStorage.getStore()?.targetOrigin;
}

/**
 * Whether every one of `recipients` was checked as owner-known for the current call, with no
 * question asked. False for an empty list, outside a slot, and for any recipient the check did not
 * see (a reply's default recipients). Compared in the targets' normal form.
 */
export function currentCallOwnerKnownFor(recipients: readonly string[]): boolean {
  const origin = slotStorage.getStore()?.targetOrigin;
  if (origin === undefined || !origin.allKnown || recipients.length === 0) return false;
  const known = new Set(origin.known);
  return recipients.every((r) => {
    const value = normalizeMailTarget(r)?.value;
    return value !== undefined && known.has(value);
  });
}

/** The current call's mask of stored values; `undefined` outside a slot or for a slot without one. */
export function currentCallMask(): ((text: string) => string) | undefined {
  return slotStorage.getStore()?.mask;
}

/** The current call's abort signal; `undefined` outside a slot or for a slot without one. */
export function currentCallSignal(): AbortSignal | undefined {
  return slotStorage.getStore()?.abort?.signal;
}

/** `signal` joined with the current call's signal, so that a stop of the run aborts it too;
 *  `signal` alone outside a slot. For I/O that only reads: a write that must finish once
 *  started takes no call signal. */
export function joinCallSignal(signal: AbortSignal): AbortSignal {
  const call = currentCallSignal();
  return call === undefined ? signal : AbortSignal.any([signal, call]);
}

/**
 * The answer to a question the current call raised, unless the chat became contained while it
 * was open and may no longer make this call: then `no` instead, and the call is marked, so the
 * agent answers it with the refusal and not with what the handler made of the no. The slot is
 * read when the question is asked; outside a call, or for a call the chat may still make, the
 * answer passes unchanged.
 */
export function heldIfContainedSince<T>(answer: Promise<T>, no: T): Promise<T> {
  const slot = slotStorage.getStore();
  const containedNow = slot?.containedNow;
  if (slot === undefined || containedNow === undefined) return answer;
  return answer.then((given) => {
    const refusal = containedNow();
    if (refusal === null) return given;
    slot.heldByContainment ??= refusal;
    return no;
  });
}

/** Mark the current call as held because its chat became contained while it ran: the agent then
 *  answers it with `refusal` and its reason. `asked: false` says the call raised no question, so
 *  the answer does not speak of one. Outside a slot a no-op; the first mark wins. */
export function noteHeldByContainment(refusal: ContainedRefusal, opts: { readonly asked?: boolean } = {}): void {
  const slot = slotStorage.getStore();
  if (slot === undefined || slot.heldByContainment !== undefined) return;
  slot.heldByContainment = refusal;
  if (opts.asked === false) slot.heldWithoutQuestion = true;
}

/** Record that the current call contained its own chat for `connection`. Outside a slot a no-op. */
export function noteOwnContainment(connection: ContainedConnection): void {
  const slot = slotStorage.getStore();
  if (slot) (slot.ownContainment ??= []).push({ kind: connection.kind, connectionId: connection.connectionId });
}

/** Whether an answer to the current call was turned into a no for its chat's containment. */
export function currentCallHeldByContainment(): boolean {
  return slotStorage.getStore()?.heldByContainment !== undefined;
}

/** How long the agent waits for one tool call before it gives the call up (`Agent.TOOL_TIMEOUT_MS`).
 *  A tool that sends in a loop stops well before it, so what it got back still reaches the model. */
export const TOOL_CALL_TIMEOUT_MS = 900_000;

/** Whether the current call's chat is contained by something other than the call itself and the
 *  connections `alsoOwn` names; undefined outside a call the agent dispatched. Without `alsoOwn`
 *  only what the call contained itself is left out. */
export function currentCallContainedBeyondOwn(alsoOwn: readonly ContainedConnection[] = []): boolean | undefined {
  return slotStorage.getStore()?.containedBeyondOwn?.(alsoOwn);
}

/** Count `answer` as a question the current call waits on until it settles; outside a slot it
 *  is returned as is. */
export function trackCallAnswer<T>(answer: Promise<T>): Promise<T> {
  const slot = slotStorage.getStore();
  if (!slot) return answer;
  slot.awaitingAnswers = (slot.awaitingAnswers ?? 0) + 1;
  return answer.finally(() => { slot.awaitingAnswers = (slot.awaitingAnswers ?? 1) - 1; });
}

/**
 * Mark the current call as a write the grant `lift` names let through. Called at the one place
 * that lets an unattended write through on a grant, and nowhere else; outside a slot a no-op.
 * The mark is not cleared when the call fails afterwards: the write was let through, and what
 * became of it is the call's outcome, not part of the mark.
 */
export function noteGrantLift(lift: GrantLift): void {
  const slot = slotStorage.getStore();
  if (slot) slot.grantLift = { ...lift };
}

/** Record how the current call's filing ended; outside a slot a no-op. The last write wins: a
 *  handler files at most once. */
export function noteCallFiled(filed: CallFiled): void {
  const slot = slotStorage.getStore();
  if (slot) slot.filed = { ...filed };
}

/** What {@link noteCallFiled} left on `slot`, as a copy; `undefined` when the call filed nothing. */
export function callFiledOf(slot: CallSlot): CallFiled | undefined {
  return slot.filed === undefined ? undefined : { ...slot.filed };
}

/** Record the API request the current call sent and its cost; outside a slot a no-op. First write
 *  wins: one `http_request` sends one request to its API. */
export function noteApiCost(cost: CallApiCost): void {
  const slot = slotStorage.getStore();
  if (slot && slot.apiCost === undefined) slot.apiCost = { ...cost };
}

/** What {@link noteApiCost} left on `slot`, as a copy; `undefined` when the call sent none. */
export function apiCostOf(slot: CallSlot): CallApiCost | undefined {
  return slot.apiCost === undefined ? undefined : { ...slot.apiCost };
}

/** The mark {@link noteGrantLift} left on `slot`, as a copy; `undefined` when none did. */
export function grantLiftOf(slot: CallSlot): GrantLift | undefined {
  return slot.grantLift === undefined ? undefined : { ...slot.grantLift };
}

/** Mark the current call as one that tried to reach the network; outside a slot a no-op. */
export function noteNetworkContact(): void {
  const slot = slotStorage.getStore();
  if (slot) slot.contactedNetwork = true;
}

/**
 * Record the connection the current call resolved. First write wins: one
 * `http_request` resolves its host once, and a later resolution inside the same
 * call must not overwrite the one the request was sent under. Outside a slot
 * (a bulk run's worker effect, a test calling the resolver directly) this is a
 * no-op.
 */
export function noteCallConnection(connection: CallConnection): void {
  const slot = slotStorage.getStore();
  if (slot && slot.connection === undefined && (slot.stampHeld ?? 0) === 0) slot.connection = { ...connection };
}

/**
 * Run `fn`, a read a tool makes on a connection beside the one the call is about (a reply looking
 * the recipient up in bexio), without stamping the call with that connection: the call did not
 * act on it, and the stamp would name it as the call's source. Only the stamp is held; the read's
 * own log row and audit entry are written as for any read.
 */
export async function withoutConnectionStamp<T>(fn: () => Promise<T>): Promise<T> {
  const slot = slotStorage.getStore();
  if (slot === undefined) return fn();
  slot.stampHeld = (slot.stampHeld ?? 0) + 1;
  try {
    return await fn();
  } finally {
    slot.stampHeld = (slot.stampHeld ?? 1) - 1;
  }
}

/** The current call's instance trail as the agent fixed it; `undefined` outside a slot or for a
 *  slot built without one. */
export function currentInstanceTrail(): InstanceTrail | 'exempt' | 'unnamed' | undefined {
  return slotStorage.getStore()?.instanceTrail;
}

/**
 * Hand `fn` this call's result as the agent returns it for the model: after the engine masked known
 * secrets, scanned it, and cut it to the tool-result limit (`Agent`). For a handler that may only
 * record what it showed once it is known to have left whole. `fn` runs at most once, and not at all
 * outside a slot or for a call that ended as a failure. It runs when the call returns, not when a
 * model has read the result: a batch the run then drops, a run that ends or is stopped before its next turn, or a
 * later trim of an overfull context that cuts the result before the next turn, still had it
 * delivered.
 */
export function onCallDelivered(fn: (text: string) => void): void {
  const slot = slotStorage.getStore();
  if (slot) (slot.delivered ??= []).push(fn);
}

/** Hand `text`, the result as delivered, to every reader {@link onCallDelivered} added to `slot`. */
export function deliverCallResult(slot: CallSlot, text: string): void {
  for (const fn of slot.delivered ?? []) {
    // A reader that throws only loses its own record; the call has already answered.
    try { fn(text); } catch { /* see above */ }
  }
}

/** Whether there is a slot at all: a write outside one takes its actor from the writer. */
export function inCallSlot(): boolean {
  return slotStorage.getStore() !== undefined;
}

/** Poison the current call: a row for a write inside the instance could not be written. Outside
 *  a slot a no-op (the refusal is still thrown to the writer). */
export function noteInstanceRefused(): void {
  const slot = slotStorage.getStore();
  if (slot) slot.instanceRefused = true;
}

/** Whether the current call is poisoned; false outside a slot. */
export function isInstanceRefused(): boolean {
  return slotStorage.getStore()?.instanceRefused === true;
}
