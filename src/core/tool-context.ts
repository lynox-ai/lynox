/**
 * ToolContext — shared context for tool handlers.
 *
 * Replaces closure-based module-level state setters (setDataStore, etc.)
 * with a single context object scoped to the Lynox orchestrator instance.
 *
 * The orchestrator creates one ToolContext and passes it to each Agent.
 * Tool handlers read from `agent.toolContext` instead of module-level variables.
 * Properties are mutable so the orchestrator can update them without recreating the agent.
 */
import type { DataStore } from './data-store.js';
import type { CRM } from './crm.js';
import type { TaskManager } from './task-manager.js';
import type { RunHistory } from './run-history.js';
import type { SubjectStore } from './subject-store.js';
import type { KnowledgeStore } from './knowledge-store.js';
import type { ThreadStore } from './thread-store.js';
import type { HookHost } from './metered-request.js';
import type {
  IKnowledgeLayer,
  LynoxUserConfig,
  ToolEntry,
  EmittingStreamHandler,
  NetworkPolicy,
  StepHint,
} from '../types/index.js';
import type { HostPolicyContext } from './network-guard.js';
import { shellIsolation, type ShellIsolation } from './shell-isolation.js';

/** Provider for cross-session HTTP rate limiting (implemented by RunHistory). */
export interface ToolCallCountProvider {
  getToolCallCountSince(toolName: string, hours: number): number;
}

/** What {@link ToolContext.beforeConnectionRemoved} answers: the way back for a removal that did not happen. */
export interface ConnectionRemoval {
  /** The connection stayed (its removal threw, refused or found nothing): the triggers whose subscription went are told so. */
  kept(): void;
}

export interface ToolContext {
  // ── Core dependencies ──
  dataStore: DataStore | null;
  /** Contact management (thin typed surface over DataStore). Wired after
   *  CRM init so the `contacts_save`/`contacts_search` tools write into the
   *  correct global CRM scope + schema. Null when DataStore is unavailable. */
  crm: CRM | null;
  taskManager: TaskManager | null;
  knowledgeLayer: IKnowledgeLayer | null;
  runHistory: RunHistory | null;
  userConfig: LynoxUserConfig;
  /** Foundation Rework v2 — Context-Hierarchy Scoping (Slice A2). Subject-graph
   *  read/write + the live thread store, exposed to the `set_thread_context` tool.
   *  Both null unless `subject_graph_enabled` is on (wired in engine init). */
  subjectStore: SubjectStore | null;
  threadStore: ThreadStore | null;
  /** Durable Knowledge Substrate (DK.1). The user-owned Know store (memory_blocks +
   *  archival knowledge_entries), exposed to the `remember`/`recall`/`memory_block_edit`
   *  tools. Null unless `durable_memory_enabled` is on (wired in engine init). */
  knowledgeStore: KnowledgeStore | null;

  // ── Pipeline / process ──
  tools: ToolEntry[];
  // Emitting: tools write their progress events into this, so it is an emit
  // sink like every other handler core producers call. Assigning a plain
  // StreamHandler still works — it accepts the wider published union.
  streamHandler: EmittingStreamHandler | null;

  // ── Network policy (http tool) ──
  networkPolicy: NetworkPolicy | undefined;
  allowedHosts: ReadonlySet<string> | undefined;
  allowedWildcards: string[];
  rateLimitProvider: ToolCallCountProvider | null;
  hourlyRateLimit: number;
  dailyRateLimit: number;
  /**
   * When true, plain-HTTP requests are rejected (HTTPS-only). Localhost is
   * always exempted so dev servers work. Engine-init wires this from
   * `userConfig.enforce_https`.
   */
  enforceHttps: boolean;

  // ── API Store (per-API rate limiting + knowledge) ──
  apiStore: import('./api-store.js').ApiStore | null;
  /** The actor trail (`audit-log.ts`): written for a mandate's acts, never read by a tool.
   *  Null when engine.db is unavailable — a mandate then writes nothing outside the
   *  instance, because nothing it would write could be recorded. */
  auditLog: import('./audit-log.js').AuditLog | null;
  /** The end of each mandate (`mandate-ends.ts`), the same record the vault's resolve guard
   *  asks. `api_setup` reads it to tell the owner which connections wait for them. Null when
   *  engine.db is unavailable; then no mandate counts as live, as in the guard. */
  mandateEnds: Pick<import('./mandate-ends.js').MandateEnds, 'isLive'> | null;
  /** Which of the owner's vault names a profile a mandate wrote may read (`secret-releases.ts`).
   *  Null when engine.db is unavailable; then no release exists and such a profile reads none. */
  secretReleases: import('./secret-releases.js').SecretReleases | null;
  /** The control plane's exact (Shopify) clearance for this boot (`exact-clearance.ts`). `null` without engine.db. */
  exactClearance: import('./exact-clearance.js').ExactClearance | null;
  /** `EngineDb.storeBindingDigest`, for the store pass's binding check. `null` without engine.db. */
  storeBindingDigest: ((profileId: string, origin: string, value: string) => string | null) | null;
  /** Which threads and bulk runs a store connection was attached for (`containment.ts`). `null`
   *  without engine.db; the funnel then attaches no store connection, and a provisioned
   *  instance reads every chat as contained. */
  containment: import('./containment.js').Containment | null;
  /** The erasure of one store connection's contained data (`containment-erasure.ts`), the one
   *  way a store connection is removed. Null or absent without engine.db. */
  containmentErasure?: import('./containment-erasure.js').ContainmentErasure | null | undefined;
  /**
   * Before an API connection is removed or its erasure starts, once every step that can still
   * refuse it has passed: deletes the store subscriptions of its webhook triggers while its token
   * is still there (`webhook-subscriptions.ts`). The answer's `kept` is called when the removal
   * did not go through after all. Never throws; absent or null where the engine has none.
   */
  beforeConnectionRemoved?: ((connectionId: string) => Promise<ConnectionRemoval>) | null | undefined;
  /** Where each of the owner's vault secrets may go (`vault-name-bindings.ts`). Null when
   *  engine.db is unavailable; then no name is bound and none of them is sent. */
  vaultNameBindings: import('./vault-name-bindings.js').VaultNameBindings | null;

  // ── Artifact Store ──
  artifactStore: import('./artifact-store.js').ArtifactStore | null;

  // ── Bulk runs (bulk_plan / bulk_status) ──
  /** The bulk-run ledger in engine.db. Null unless `bulk_runs_enabled` is on and
   *  engine.db opened. */
  bulkLedger: import('./bulk-ledger.js').BulkLedger | null;
  /** The keyword cards in engine.db (`keyword-cards.ts`), where `keyword_card_propose` stores a
   *  proposal. Null or absent without engine.db. */
  keywordCards?: import('./keyword-cards.js').KeywordCardStore | null | undefined;
  /** One pass of the connection erasure sweep (PRD source-connection R8-3), run by the delete
   *  that wrote an erasure record. Null without engine.db or run history. */
  connectionErasureSweep: (() => void) | null;

  // ── Isolation (bash tool) ──
  /** Where `bash` runs and, in sidecar mode, the workspace tree's fd (`shell-isolation.ts`). Built
   *  once per process; the one source for every consumer — none reads the socket env. */
  shellIsolation: ShellIsolation;
  isolationEnvOverride: Record<string, string> | undefined;
  isolationMinimalEnv: boolean;

  // ── Step hint from ask_user (applied at next session.run()) ──
  pendingStepHint: StepHint | null;

  /**
   * Managed credit lifecycle host (the Engine). Lets an in-run tool helper that
   * spends the pool key on a SEPARATE `beta.messages.stream` (web-search rerank,
   * plan_task DAG planning, api_setup docs extraction) debit that marginal cost
   * to the tenant balance — those tokens never flow through the agent's stream,
   * so the run's own `onAfterRun` debit would otherwise miss them. No gate here:
   * the enclosing run is already gated. Null on self-host / BYOK (no hooks).
   */
  meteredHost: HookHost | null;
}

/** Create a default (empty) ToolContext. */
export function createToolContext(userConfig: LynoxUserConfig): ToolContext {
  return {
    dataStore: null,
    crm: null,
    taskManager: null,
    knowledgeLayer: null,
    runHistory: null,
    userConfig,
    subjectStore: null,
    threadStore: null,
    knowledgeStore: null,
    tools: [],
    streamHandler: null,
    networkPolicy: undefined,
    allowedHosts: undefined,
    allowedWildcards: [],
    rateLimitProvider: null,
    hourlyRateLimit: Infinity,
    dailyRateLimit: Infinity,
    enforceHttps: false,
    apiStore: null,
    auditLog: null,
    mandateEnds: null,
    secretReleases: null,
    exactClearance: null,
    storeBindingDigest: null,
    containment: null,
    containmentErasure: null,
    vaultNameBindings: null,
    artifactStore: null,
    bulkLedger: null,
    connectionErasureSweep: null,
    // The process's object, never a default: a context made without an engine reads the same mode.
    shellIsolation: shellIsolation(),
    isolationEnvOverride: undefined,
    isolationMinimalEnv: false,
    pendingStepHint: null,
    meteredHost: null,
  };
}

/**
 * True iff `domain` (the part after `*.`) names a domain a wildcard entry can
 * cover: non-empty, no empty label, no further `*`, no whitespace, and a last
 * label that is not all digits (a URL whose host ends in a numeric label is an
 * IPv4 literal, never a name under a domain). The floor
 * matches a wildcard as `host === domain || host.endsWith('.' + domain)`, so
 * the domain itself must be a real name for that match to mean "this domain
 * and its subdomains".
 */
export function isWildcardDomain(domain: string): boolean {
  if (/[*\s]/.test(domain)) return false;
  const labels = domain.split('.');
  if (!labels.every((label) => label.length > 0)) return false;
  return !/^\d+$/.test(labels[labels.length - 1]!);
}

/**
 * Marks a context that does not carry this instance's `network_policy`: one an agent built for
 * itself because it was handed none (its policy reads `undefined`, which would otherwise count as
 * "no policy"), and every copy taken of such a context. The provider-side web search is withheld for
 * these (fail-closed, `providerSearchAdmitted` in agent.ts). The mark sits on the context, not the
 * agent, so it travels wherever the context goes: a workflow step is handed the same object, a
 * sub-agent a copy. It is an enumerable registered symbol, so an object spread keeps it and a
 * second copy of this module reads the same key.
 */
const POLICY_UNREAD: unique symbol = Symbol.for('lynox.toolContext.policyUnread') as never;

type Marked = ToolContext & { [POLICY_UNREAD]?: true };

/** Marks `ctx` as not carrying the instance's network policy; returns it. */
export function markPolicyUnread(ctx: ToolContext): ToolContext {
  (ctx as Marked)[POLICY_UNREAD] = true;
  return ctx;
}

/** Whether `ctx` does not carry the instance's network policy (see `markPolicyUnread`). */
export function isPolicyUnread(ctx: ToolContext): boolean {
  return (ctx as Marked)[POLICY_UNREAD] === true;
}

/**
 * A shallow copy of `ctx` (distinct object, shared refs); the spread keeps its policy mark.
 *
 * The bulk ledger is the one field the copy reads from `ctx` at each use rather than at the copy:
 * turning bulk runs off clears it on the engine's context, and a sub-agent spawned while they
 * were on must not plan runs on it to its end. Read only: the copy cannot turn bulk runs on.
 */
export function copyToolContext(ctx: ToolContext): ToolContext {
  const copy = { ...ctx };
  Object.defineProperty(copy, 'bulkLedger', { get: () => ctx.bulkLedger, enumerable: true, configurable: true });
  return copy;
}

/**
 * Apply network policy to a ToolContext.
 * Splits wildcard hosts (*.example.com) from exact hosts. A wildcard entry
 * whose domain fails `isWildcardDomain` is dropped with a warning: it
 * covers nothing, and the allowlist stays as narrow as the valid entries.
 */
export function applyNetworkPolicy(
  ctx: ToolContext,
  policy: NetworkPolicy | undefined,
  hosts: string[] | undefined,
): void {
  ctx.networkPolicy = policy;
  if (hosts && hosts.length > 0) {
    const exact = new Set<string>();
    const wildcards: string[] = [];
    for (const h of hosts) {
      if (h.startsWith('*.')) {
        const domain = h.slice(2);
        if (isWildcardDomain(domain)) {
          wildcards.push(domain);
        } else {
          process.stderr.write(`⚠ network_allowed_hosts entry ${JSON.stringify(h)} has no valid domain after "*." — ignoring it\n`);
        }
      } else {
        exact.add(h);
      }
    }
    ctx.allowedHosts = exact;
    ctx.allowedWildcards = wildcards;
  } else {
    ctx.allowedHosts = undefined;
    ctx.allowedWildcards = [];
  }
}

/**
 * Configure cross-session HTTP rate limits on a ToolContext. `provider` is null when
 * the history database did not open: a set limit then cannot be counted, and
 * `http_request` refuses rather than send uncounted.
 */
export function applyHttpRateLimits(
  ctx: ToolContext,
  provider: ToolCallCountProvider | null,
  hourlyLimit?: number,
  dailyLimit?: number,
): void {
  ctx.rateLimitProvider = provider;
  ctx.hourlyRateLimit = hourlyLimit ?? Infinity;
  ctx.dailyRateLimit = dailyLimit ?? Infinity;
}

/**
 * Enable or disable HTTPS-only enforcement on a ToolContext. Plain HTTP
 * requests to non-localhost hosts will be rejected at validateUrl when
 * enabled. Engine-init wires this from `userConfig.enforce_https`.
 */
export function applyEnforceHttps(ctx: ToolContext, enforce: boolean): void {
  ctx.enforceHttps = enforce;
}

/**
 * Narrow a ToolContext to the host-policy fields `assertHostPolicy` reads.
 *
 * This is where the conformance is DECLARED, not the only place it is enforced,
 * and the difference is worth being accurate about: eight other call sites pass
 * a bare `ToolContext` where a `HostPolicyContext` is expected, so tsc already
 * fails at each of them if a field goes missing. Measured — making
 * `enforceHttps` optional produces nine errors, of which this function is one.
 *
 * What it adds is a HOME for the claim. `HostPolicyContext` used to be described
 * in prose as "structurally satisfied by ToolContext", a claim nothing checked;
 * the enforcement was real but incidental, spread across callers that could all
 * be refactored away without anyone noticing the guarantee had gone with them.
 * Since PRD Stage 1 §3.8 the interface also gates a CREDENTIALED surface, which
 * is why it gets a stated obligation rather than an emergent one.
 *
 * Runtime no-op by construction. The value is the type error.
 */
export function hostPolicyOf(ctx: ToolContext): HostPolicyContext {
  return ctx;
}

/**
 * The egress hosts admitted for a FULL-CONTROL request under the `guarded`
 * network policy: the union of connected api_profiles' human-accepted
 * `custom_endpoint_ack` hosts. Returns `undefined` for any other policy (the
 * caller then relies on baseline + operator floor only). Centralised so the
 * http_request handler and api_setup fetch_token compute it identically and
 * can't drift. Only consulted by `assertHostPolicy` for a full-control surface.
 */
export function resolveGuardedAckHosts(ctx: ToolContext | undefined): ReadonlySet<string> | undefined {
  return ctx?.networkPolicy === 'guarded'
    ? (ctx.apiStore?.getAcceptedEgressHosts() ?? new Set<string>())
    : undefined;
}
