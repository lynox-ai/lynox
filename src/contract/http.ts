/**
 * Cross-repo HTTP wire shapes (money + health + auth + OAuth) — SINGLE SOURCE
 * OF TRUTH.
 *
 * VENDORED DOWNSTREAM — edit ONLY here (`core/src/contract/`); the private
 * control plane compiles a byte-identical vendored copy. Changes here are
 * WIRE-CONTRACT changes: each shape below crosses the engine↔control-plane
 * HTTP boundary and both sides must agree on every field name.
 *
 * Golden fixtures for every shape live in `src/contract/fixtures/` — generated
 * from the REAL serializers (never hand-edited; generator refs in
 * `fixtures/README.md`). Both repos' pair tests drive their real
 * serializer/parser against the same fixture bytes, so a field rename fails on
 * both sides before it ships.
 *
 * Mismatch discipline is parse-tolerant-first: when a shape gains a field, the
 * PARSING side lands tolerance before the emitting side starts sending it.
 *
 * This file must stay DEPENDENCY-FREE (pure literals, types, and functions) —
 * consumers compile it standalone.
 */

// === Usage flush — POST /internal/usage/:instanceId (engine → CP) ===

/** One run's cost report inside a usage flush batch. */
export interface UsageReportRun {
  run_id: string;
  /**
   * Deliberately `string`, not `vocab.ts` ModelTier: the parse side treats it
   * as an opaque label (unknown values are legal on the wire) even though
   * today's emit site sends a ModelTier.
   */
  model: string;
  /** Whole USD cents; the engine carries sub-cent remainders locally. */
  cost_cents: number;
  /**
   * Groups the reports of one run. A run can reach the control plane as
   * several reports, each with its own `run_id` (debited once each), for
   * example when a tool helper or a spawned child makes model calls for it.
   * When set, this is the same opaque id on every report of that run, so the
   * control plane can sum the run across them. Such a sum is approximate:
   * `cost_cents` is whole cents with the sub-cent remainder carried across
   * runs, and a report can be dropped before it is sent. Absent: the report is
   * its own group (`run_id`).
   */
  run_group_id?: string | undefined;
}

export interface UsageFlushRequest {
  runs: UsageReportRun[];
}

export interface UsageFlushResponse {
  /** How many of the batch's runs were newly debited (dedup skips excluded). */
  accepted: number;
  balance_cents: number;
  allowed: boolean;
  /**
   * The control plane asks the engine to admit new runs only within the
   * balance: a run admitted while this is `true` must not cost more than the
   * balance it was admitted on. A run already running is not affected. Only
   * `true` and `false` are statements ({@link readOverrunHold}); absent means
   * the control plane made none.
   */
  overrun_hold?: boolean | undefined;
}

// === Setup pot — POST /internal/usage/:instanceId/setup-pot (engine → CP) ===

/**
 * The route that books calls lynox pays for (setup and translation runs) on the
 * instance's setup pot, appended to `/internal/usage/:instanceId`. These reports
 * never go to the usage route: a control plane books everything there on the
 * customer's balance. A control plane that predates the pot does not know this
 * route and answers 404, so a pot report can never land on the balance; the
 * engine keeps it queued for a bounded time and then drops it as its own cost.
 */
export const SETUP_POT_PATH = '/setup-pot';

/**
 * A batch of pot reports, each shaped as a usage report and booked once per `run_id`. The
 * batch may be empty: the engine sends one to ask whether the route is back after it did not
 * take a batch, and the answer states what is left as for any other batch.
 */
export interface SetupPotFlushRequest {
  runs: UsageReportRun[];
}

export interface SetupPotFlushResponse {
  /** How many of the batch's runs were newly booked on the pot (dedup skips excluded). */
  accepted: number;
  /** What is left of the pot after this batch, as on the status answer. */
  setup_pot_remaining_cents: number;
}

// === Provider incident — POST /internal/usage/:instanceId/incident (engine → CP) ===

/**
 * The engine reports a PROVIDER-LEVEL failure the control plane cannot see any
 * other way: on managed hosting the CP pays the LLM bill, so a suspended or
 * credit-exhausted provider account is a full chat outage for every tenant on
 * that provider — and it surfaces only as a per-request error while `/api/health`
 * stays green. The CP raises an operator alert naming the provider on the FIRST
 * such report, not a fleet-wide pattern.
 *
 * `kind` is the literal `'provider_billing'` — the only kind this route takes.
 * The CP answers any other `kind` with 400, so a widened union here is NOT
 * backward-compatible: a new kind of report gets its own route (see
 * `EscalationNoticeRequest` below).
 * `provider_host` is the host the failing call targeted (e.g. `api.fireworks.ai`),
 * which the CP maps to a display label. `status` is the HTTP status that carried
 * the signal. No secrets, no run content — a class signal, not a payload.
 */
export interface ProviderIncidentRequest {
  kind: 'provider_billing';
  provider_host: string;
  status: number;
}

// === Escalation notice — POST /internal/usage/:instanceId/escalation (engine → CP) ===

/**
 * What reached nobody, one fixed mail text each:
 *  - `'escalation'` — a scheduled workflow failed, or a watch found something.
 *  - `'question'`   — a scheduled run (a task or a workflow) asked its owner a
 *    question and waits for the answer.
 *
 * Read by the control plane to accept a notice and pick its text. A control
 * plane that predates a kind answers it with 400, and then no mail goes out at
 * all; the engine cannot tell, so a new kind is deployed on the control plane
 * before any engine sends it.
 */
export const ESCALATION_NOTICE_KINDS = ['escalation', 'question'] as const;
export type EscalationNoticeKind = typeof ESCALATION_NOTICE_KINDS[number];

/** Whether a parsed body field is a notice kind this contract knows. */
export function isEscalationNoticeKind(value: unknown): value is EscalationNoticeKind {
  return typeof value === 'string' && (ESCALATION_NOTICE_KINDS as readonly string[]).includes(value);
}

/**
 * The engine tells the control plane that a notice reached nobody: its push
 * answered `not_delivered` or `no_channel`. The CP may then mail the
 * instance's owner from a lynox sender, with the fixed text for its `kind`.
 *
 * A class signal and nothing else: no schedule id, no title, no text from the
 * run, and never the question. The CP's mail says that a notification did not
 * arrive and where to look; what happened stays in the instance.
 */
export interface EscalationNoticeRequest {
  kind: EscalationNoticeKind;
}

// === Usage status — GET /internal/usage/:instanceId/status (engine ← CP) ===

/**
 * What the control plane states about this account's spend gate. The engine's
 * local balance mirror acts on this token and never on `balance_cents` alone.
 *
 *  - `'balance'`  — the control plane funds this instance and gates it by
 *    balance: `balance_cents` is a number, the engine anchors its mirror on it.
 *  - `'none'`     — the control plane funds this instance and states that it is
 *    NOT balance-gated (a comp account: metered, never refused for money). The
 *    engine clears its mirror. The control plane must emit this only where it
 *    is the key supplier — never for an instance it merely does not fund.
 *  - `'unfunded'` — the control plane does not fund this instance's spend
 *    (BYOK/hosted) and makes no statement about a gate. The engine reads it
 *    exactly like an absent or unrecognised value: a numeric `balance_cents`
 *    beside it would still anchor (the CP never sends that pair), a `null`
 *    leaves the mirror as it was.
 *
 * Why a token and not the absence of a number: `balance_cents: null` only says
 * there is nothing to report on this branch; it says nothing about the gate,
 * and a `null` can arise by accident (`JSON.stringify(NaN)` emits it) where a
 * token cannot.
 */
export type SpendGate = 'balance' | 'none' | 'unfunded';

/**
 * High-frequency liveness/credit poll. `balance_cents` is `null` when the
 * control plane has no balance to report on this branch (BYOK/hosted); the
 * gate is stated by `spend_gate`, never inferred from that null. The engine
 * dereferences `allowed`, `balance_cents` and `spend_gate`, parse-tolerant: a
 * response without `spend_gate` comes from an older control plane and is read
 * as if no statement were made — a numeric `balance_cents` still anchors the
 * mirror, a `null` leaves it as it was.
 */
export interface UsageStatusResponse {
  allowed: boolean;
  balance_cents: number | null;
  /** Absent on the non-managed branch. */
  included_budget_cents?: number | undefined;
  /**
   * Deliberately `string`, not `vocab.ts` BillingTier: the emit site falls
   * back to the raw stored tier when normalization fails, so non-canonical
   * values are legal on the wire.
   */
  tier: string;
  /**
   * The control plane must state it on every branch. The engine treats an
   * absent or unrecognised value as no statement and keeps its current mirror.
   */
  spend_gate: SpendGate;
  /**
   * Whether the control plane records that this instance has been cleared for
   * an exact (Shopify) connection. Only `true` and `false` are statements: an
   * absent field comes from a control plane that does not know it and must be
   * read as no statement, never as `false` ({@link readExactHeld}). An
   * engine that holds its own marker and reads `false` asks the exact-attach
   * route again, so a control plane that lost the record gets it back.
   */
  exact_held?: boolean | undefined;
  /**
   * The control plane asks the engine to admit new runs only within the
   * balance: a run admitted while this is `true` must not cost more than the
   * balance it was admitted on. A run already running is not affected. Only
   * `true` and `false` are statements ({@link readOverrunHold}); absent means
   * the control plane made none.
   */
  overrun_hold?: boolean | undefined;
  /**
   * What is left of this instance's setup pot (see {@link SETUP_POT_PATH})
   * in the current calendar month (UTC), in whole cents; zero or below means it
   * is spent. Only a safe integer is a statement ({@link readSetupPotRemaining}).
   * Absent means the control plane made none, and the engine then admits no run
   * on the pot: such a run waits, it is never moved onto the customer's balance.
   */
  setup_pot_remaining_cents?: number | undefined;
}

// === Usage status — request headers of GET /internal/usage/:instanceId/status (engine → CP) ===

/**
 * Where a managed engine's vault key came from, stated on every status poll so the control plane
 * can see, per instance, whether the key it delivers is the one the engine runs on. The poll runs
 * at start and on a fixed cadence whether or not the instance is used, which a usage flush does not.
 *
 *  - `'env'`       — `LYNOX_VAULT_KEY` came in the container's environment and has the key's form.
 *  - `'malformed'` — it came in the environment but does not have the key's form.
 *  - `'fallback'`  — the engine runs on a key from somewhere else: the volume's `.env`, the data
 *    dir's `vault.key`, or one generated at this start.
 *  - `'none'`      — the engine started without a key.
 *
 * A word, never the key or any part of it. The control plane stores a word from this list and
 * ignores anything else.
 */
export const KEY_DELIVERY_WORDS = ['env', 'malformed', 'fallback', 'none'] as const;
export type KeyDelivery = typeof KEY_DELIVERY_WORDS[number];

/** Whether a header value is a word of {@link KEY_DELIVERY_WORDS}. */
export function isKeyDelivery(value: unknown): value is KeyDelivery {
  return typeof value === 'string' && (KEY_DELIVERY_WORDS as readonly string[]).includes(value);
}

/** The header names the status poll carries the statement in (lower case, as both sides read them). */
export const KEY_DELIVERY_HEADER = 'x-key-delivery';
export const KEY_LEN64_HEADER = 'x-key-len64';

/**
 * The statement as headers. `key_len64`: `'1'` when the key is 64 characters long (the length the
 * control plane generates), `'0'` when it has another length, absent when there is no key. Both
 * headers are absent on an engine that predates them; the control plane then keeps what it had.
 */
export interface UsageStatusRequestHeaders {
  'x-key-delivery'?: KeyDelivery | undefined;
  'x-key-len64'?: '0' | '1' | undefined;
}

// === Exact attach — POST /internal/instances/:instanceId/exact-attach (engine → CP) ===

/**
 * The engine asks before the first exact (Shopify) request of a boot. The body
 * carries no merchant data; the instance secret header authenticates it like
 * the usage routes.
 */
export type ExactAttachRequest = Record<string, never>;

/**
 * Why the control plane did not clear the instance. The engine acts on `ok`
 * alone; the reason is for the log and the refusal text.
 *
 *  - `'not_tenant_host'` — the instance is not hosted where exact runs.
 *  - `'below_floor'`     — a recorded image of the instance is below the floor
 *    (or is not a version the floor can compare).
 *  - `'no_floor'`        — no floor is set yet, so no image qualifies.
 *  - `'busy'`            — another operation holds the instance; ask later.
 *  - `'rate_limited'`    — asked again too soon; ask later.
 */
export const EXACT_ATTACH_REFUSALS = [
  'not_tenant_host',
  'below_floor',
  'no_floor',
  'busy',
  'rate_limited',
] as const;

export type ExactAttachRefusal = (typeof EXACT_ATTACH_REFUSALS)[number];

/** Runtime membership test for the `reason` of an exact-attach refusal. */
export function isExactAttachRefusal(value: unknown): value is ExactAttachRefusal {
  return typeof value === 'string' && (EXACT_ATTACH_REFUSALS as readonly string[]).includes(value);
}

/**
 * `ok: true` only after the control plane has recorded the clearance and
 * committed it. Anything else, including a body without `ok: true`, is a
 * refusal for the engine.
 */
export type ExactAttachResponse =
  | { ok: true }
  | { ok: false; reason: ExactAttachRefusal };

/**
 * Whether a parsed exact-attach answer clears the instance. Only the boolean
 * `true` does: `"true"`, `1`, a missing field or a malformed body are refusals.
 */
export function isExactAttachCleared(body: unknown): boolean {
  return ownDataField(body, 'ok') === true;
}

/**
 * Reads `exact_held` off a parsed usage-status body. `true` and `false` are the
 * only statements; anything else (absent, `"true"`, `1`, `null`, a body that is
 * not an object) is `null`, no statement, and must leave the engine's view as it was.
 */
export function readExactHeld(body: unknown): boolean | null {
  const value = ownDataField(body, 'exact_held');
  return typeof value === 'boolean' ? value : null;
}

/**
 * Reads `overrun_hold` off a parsed usage-flush or usage-status body. `true` and
 * `false` are the only statements; anything else is `null`, no statement.
 */
export function readOverrunHold(body: unknown): boolean | null {
  const value = ownDataField(body, 'overrun_hold');
  return typeof value === 'boolean' ? value : null;
}

/**
 * Reads `setup_pot_remaining_cents` off a parsed usage-status or setup-pot body. Only a
 * safe integer is a statement; anything else (absent, a string, a fraction, `NaN` sent as
 * `null`, a body that is not an object) is `null`, no statement.
 */
export function readSetupPotRemaining(body: unknown): number | null {
  const value = ownDataField(body, 'setup_pot_remaining_cents');
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

/**
 * The value of `key` when `body` is a plain (non-array) object that carries it as its
 * OWN data property; otherwise `undefined`. A parsed JSON body always qualifies; what is
 * refused is an inherited value (a polluted `Object.prototype`) or a getter, so neither
 * can turn a refusal into a clearance.
 */
function ownDataField(body: unknown, key: string): unknown {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(body, key);
  return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
}

// === Usage summary — GET /internal/usage/:instanceId/summary (engine ← CP) ===

export interface UsageSummaryPeriod {
  start_iso: string;
  end_iso: string;
  source: 'stripe-billing';
}

/**
 * Dashboard-friendly budget view. Non-managed providers get `{ managed: false }`
 * with every other field absent; the engine then falls back to its local
 * budget view (all fields optional on the parse side for exactly that reason).
 */
export interface UsageSummaryResponse {
  managed: boolean;
  /** Raw stored tier (not normalized) — same tolerance as UsageStatusResponse.tier. The current plan; after a mid-period upgrade `budget_cents` is still that of the plan the period started on, see `plan_switch_credit`. */
  tier?: string | undefined;
  /** Included (subscription) budget this period: of the plan the period started on (see `plan_switch_credit`). */
  budget_cents?: number | undefined;
  /** Genuine top-ups (credit packs) granted this period. */
  topup_cents?: number | undefined;
  /** included budget + top-ups (+ a plan-switch credit) — the denominator the dashboard sizes against. */
  available_cents?: number | undefined;
  used_cents?: number | undefined;
  balance_cents?: number | undefined;
  period?: UsageSummaryPeriod | null | undefined;
  /**
   * Present only for the rest of a period in which the plan was upgraded: `budget_cents`
   * stays the budget of the plan the period started on, and the upgrades' prorated
   * credits count in `available_cents`. After more than one upgrade in a period, `credit_cents`
   * is their sum, and both `tier` fields and `full_budget_cents` name the current plan. Absent or `null`
   * otherwise; older clients ignore it. The sums are the producer's; the type does not
   * enforce them.
   */
  plan_switch_credit?: UsagePlanSwitchCredit | null | undefined;
}

/** The prorated credit of the period's mid-period upgrade(s), and when the new plan's full budget applies. */
export interface UsagePlanSwitchCredit {
  /** Sum of the period's upgrade credits. */
  credit_cents: number;
  /** Raw stored tier upgraded to (not normalized). */
  tier: string;
  /** The new plan's full included budget. */
  full_budget_cents: number;
  /** When `full_budget_cents` applies: the start of the next period. */
  full_from_iso: string;
}

// === Health — GET /api/health (CP ← engine) ===

/**
 * The engine's health body. The control plane's rollout gate reads `version`
 * and `build_sha`; its health monitor reads the metrics blocks.
 */
export interface HealthBody {
  status: string;
  version: string;
  /**
   * Git SHA baked into the production image via build-arg; `null` in dev
   * images and locally-built containers (= version-only rollout verification).
   */
  build_sha: string | null;
  uptime_s: number;
  process: {
    memory_used_mb: number;
    memory_rss_mb: number;
    cpu_user_ms: number;
    cpu_system_ms: number;
  };
  system: {
    memory_total_mb: number;
    memory_free_mb: number;
    load_avg_1m: number;
    load_avg_5m: number;
    disk_total_gb?: number | undefined;
    disk_used_gb?: number | undefined;
  };
  engine: {
    active_sessions: number;
    total_threads: number;
    /**
     * Whether durable knowledge runs: `on`; switched off: `off`; switched on but its store did
     * not load at boot: `not_loaded`. A mandate login is refused on `off` and `not_loaded`, and
     * the control plane reads this to tell the owner before a grant. One word, no reason: the
     * route answers without auth. Absent from engines older than this field.
     */
    durable_memory?: DurableMemoryState | undefined;
    /**
     * Whether the instance log keeps its retention: `ok`; `stalled` when the last sweep was
     * refused, or when a poll older than its fold date is still a single row and the sweeps have
     * stopped folding. The control plane alerts its operator on `stalled`. One word, no reason:
     * the route answers without auth. Absent from engines older than this field and from an
     * engine without engine.db.
     */
    audit_retention?: AuditRetentionState | undefined;
    /**
     * Whether local backups keep the age limit of an instance the hosting provisioned: `ok`;
     * `stalled` when one is past it and still there, when the fresh backup that is due shortly
     * before the limit failed or is held back by an open erasure, or when the hourly check cannot run or has not run through for hours.
     * The control plane alerts its operator on `stalled`. One word, no reason: the route answers without auth. Absent from engines older
     * than this field and from an instance the hosting did not provision.
     */
    backup_retention?: BackupRetentionState | undefined;
    /**
     * Whether web search still returns useful results, from a fixed query the engine runs itself
     * every few hours: `ok`; `degraded` when it came back empty, with a link that names no host,
     * with no hit on the expected site, or when fewer than two web engines of the search sidecar
     * answered; `limited` when the instance's daily bound on a shared search key was spent before
     * the probe's call, so no call went out (not an outage; the next UTC day probes again);
     * `pending` before the first run; `unconfigured` without a search backend of its own. One word,
     * no provider and no counts: this route answers without auth. Absent from older engines.
     */
    search?: SearchProbeState | undefined;
  };
  /**
   * What a migration into this instance may hold in memory. A source reads it before it
   * exports and decides per store whether the plaintext path fits:
   * `baseline_mb + bundle + rest_factor * rest + (k - 1) * store <= import_limit_mb`, sizes in MiB.
   * The destination checks a manifest with the same numbers, so a later release that
   * re-measures them does not make an older source fail. Optional: absent on an engine that
   * predates it, and a reader that does not migrate ignores it.
   */
  migration?: {
    /** The memory the import may use: the container's limit, else the host's memory. */
    import_limit_mb: number;
    /** Resident memory before the first chunk arrives. */
    baseline_mb: number;
    /** Peak memory over the baseline per byte of a store rewritten in memory. */
    k: number;
    /** Memory per byte of the decoded non-database chunks. */
    rest_factor: number;
  } | undefined;
}

/** The `engine.durable_memory` word of {@link HealthBody}. */
export type DurableMemoryState = 'on' | 'off' | 'not_loaded';

/** The `engine.audit_retention` word of {@link HealthBody}. */
export type AuditRetentionState = 'ok' | 'stalled';

/** The `engine.backup_retention` word of {@link HealthBody}. */
export type BackupRetentionState = 'ok' | 'stalled';

/** The `engine.search` word of {@link HealthBody}. */
export type SearchProbeState = 'ok' | 'degraded' | 'limited' | 'unconfigured' | 'pending';

// === Magic-link verify — POST /internal/auth/verify-magic (engine → CP) ===

/**
 * Body the engine's `/auth/magic` callback posts to the control plane.
 *
 * Note the casing: `instanceId` here, `instance_id` on the OAuth claim below.
 * The inconsistency is real and predates the contract; it is pinned rather than
 * fixed because renaming either key is a wire change and both sides currently
 * agree. A shape that is ugly and pinned costs nothing; a shape that is tidy on
 * one side only costs a login path.
 */
export interface MagicLinkVerifyRequest {
  token: string;
  instanceId: string;
  /** See `LOGIN_PRINCIPAL_VERSION`. Absent on a caller that predates it. */
  principal_version?: typeof LOGIN_PRINCIPAL_VERSION | undefined;
}

// === Login principal — /internal/auth/request, /verify, /verify-magic ===

/**
 * The login-principal exchange a caller understands.
 *
 * A login can now be the owner's or a mandate recipient's: a person the owner
 * let in for a bounded time. Only a caller that reads the principal in the
 * success body can tell them apart. A caller that predates the field reads
 * any success as the owner, so the control plane admits a mandate recipient
 * only when the request carries a version it accepts. The version names
 * everything the caller does with a principal, not only that it reads one:
 * it is raised whenever that grows, and the control plane admits recipients
 * only to callers of a version that does all of it. Sent on all three auth
 * requests: the code request too, so that no code is mailed for a login the
 * caller could not carry.
 *
 * - 1: reads the principal in the success body (Bau B).
 * - 2: H2. A mandate session cannot mint an owner session (no passkey, no link code,
 *   no credential reveal), every user route declares what a mandate may do there, and
 *   the owner's own session carries the owner's principal, so a cookie without one is
 *   refused on a managed instance.
 */
export const LOGIN_PRINCIPAL_VERSION = 2;

/** Body of `POST /internal/auth/request`. */
export interface AuthCodeRequest {
  email: string;
  instanceId: string;
  principal_version?: typeof LOGIN_PRINCIPAL_VERSION | undefined;
}

/** Body of `POST /internal/auth/verify`. */
export interface AuthCodeVerifyRequest {
  email: string;
  code: string;
  instanceId: string;
  principal_version?: typeof LOGIN_PRINCIPAL_VERSION | undefined;
}

/**
 * Who a mandate login is, as the control plane verified it. The control plane
 * folds `email` (lower case) and `display` (one line) when the mandate is
 * granted; the reader refuses rather than repairs a value that is not.
 */
export interface MandateLoginPrincipal {
  kind: 'mandate';
  email: string;
  display: string;
  mandate_id: string;
  /** When the mandate ends, ISO 8601. A session never outlives it. */
  mandate_expires_at: string;
}

/**
 * Success body of `/internal/auth/verify` and `/internal/auth/verify-magic`.
 * No `principal` means the owner; that is also how every success body read
 * before the principal existed.
 */
export interface AuthLoginSuccessBody {
  valid: true;
  principal?: MandateLoginPrincipal | undefined;
}

export const LOGIN_PRINCIPAL_EMAIL_MAX = 254;
export const LOGIN_PRINCIPAL_DISPLAY_MAX = 200;
export const LOGIN_PRINCIPAL_ID_MAX = 64;

// Control and format characters, including line and paragraph separators and
// the bidi controls: a value carrying one is refused, not folded.
const UNSAFE_TEXT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

function isSafeText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    && value.trim() === value && !UNSAFE_TEXT.test(value);
}

/**
 * Read the principal off a success body. `null` is the owner (no principal);
 * `'invalid'` is a principal that is present but not one this reader knows,
 * and the only safe reading of that is to refuse the login: treating it as
 * the owner would hand an unknown login the owner's session.
 */
export function readLoginPrincipal(body: unknown): MandateLoginPrincipal | null | 'invalid' {
  if (body === null || typeof body !== 'object') return 'invalid';
  const principal = (body as { principal?: unknown }).principal;
  if (principal === undefined) return null;
  if (principal === null || typeof principal !== 'object') return 'invalid';
  const p = principal as Record<string, unknown>;
  if (p['kind'] !== 'mandate') return 'invalid';
  const email = p['email'];
  if (!isSafeText(email, LOGIN_PRINCIPAL_EMAIL_MAX) || email !== email.toLowerCase() || !email.includes('@')) return 'invalid';
  if (!isSafeText(p['display'], LOGIN_PRINCIPAL_DISPLAY_MAX)) return 'invalid';
  if (!isSafeText(p['mandate_id'], LOGIN_PRINCIPAL_ID_MAX)) return 'invalid';
  const expires = p['mandate_expires_at'];
  if (typeof expires !== 'string' || !Number.isFinite(Date.parse(expires))) return 'invalid';
  return {
    kind: 'mandate',
    email,
    display: p['display'],
    mandate_id: p['mandate_id'],
    mandate_expires_at: expires,
  };
}

/**
 * Renewal of a mandate session (PRD customer-granted-operator-access, piece D): the web UI asks
 * the control plane, shortly before the session's `exp`, whether the mandate it names is still
 * live for this instance's account. Sent with the instance's secret like the login calls.
 * `mandate_id` and `email` come from the signed session cookie, never from the browser.
 */
export const MANDATE_RENEW_PATH = '/internal/auth/renew-mandate';

/** Body of `POST /internal/auth/renew-mandate`. */
export interface MandateRenewRequest {
  instanceId: string;
  mandate_id: string;
  email: string;
  principal_version: typeof LOGIN_PRINCIPAL_VERSION;
}

/**
 * The control plane's yes to a renewal: a login success body whose principal is required.
 * Every no is a 403.
 */
export interface MandateRenewSuccessBody {
  valid: true;
  principal: MandateLoginPrincipal;
}

/**
 * Read the principal off a renewal's success body. Only `valid: true` with a principal for the
 * same mandate and the same address renews; everything else is `null`, a refusal. Unlike
 * `readLoginPrincipal`, a body without a principal is a refusal too: there is no owner in a
 * renewal, and reading it as one would hand a mandate session the owner's.
 */
export function readRenewedPrincipal(body: unknown, expect: { mandate_id: string; email: string }): MandateLoginPrincipal | null {
  if (typeof body !== 'object' || body === null || (body as { valid?: unknown }).valid !== true) return null;
  const principal = readLoginPrincipal(body);
  if (principal === null || principal === 'invalid') return null;
  if (principal.mandate_id !== expect.mandate_id || principal.email !== expect.email) return null;
  return principal;
}

/**
 * The control plane's list of an account's revoked mandates, sent to each of the account's
 * instances on the admin route `POST /api/admin/mandates/revoke` (PRD
 * customer-granted-operator-access §3.5, piece C). The whole list each time, applied
 * idempotently: a mandate already revoked stays as it is, and an instance restored from an older
 * backup is healed by the next call. A mandate whose end has passed is ended without a revoke, so
 * the list needs to carry only those still within their end.
 */
export interface MandateRevocationRequest {
  revoked_mandate_ids: string[];
}

/** How many of the listed mandates this call revoked; the rest already were. */
export interface MandateRevocationResponse {
  newly_revoked: number;
}

/** The most ids one call may carry. */
export const MANDATE_REVOCATION_MAX = 1000;

/**
 * Read the list off a request body: each id as a login principal carries it, at most
 * {@link MANDATE_REVOCATION_MAX}, duplicates folded. `'invalid'` refuses the whole call: applying
 * part of a list nobody can read would leave an instance in a state the control plane never sent.
 */
export function readMandateRevocation(body: unknown): string[] | 'invalid' {
  if (body === null || typeof body !== 'object') return 'invalid';
  const ids = (body as { revoked_mandate_ids?: unknown }).revoked_mandate_ids;
  if (!Array.isArray(ids) || ids.length > MANDATE_REVOCATION_MAX) return 'invalid';
  const out = new Set<string>();
  for (const id of ids) {
    if (!isSafeText(id, LOGIN_PRINCIPAL_ID_MAX)) return 'invalid';
    out.add(id);
  }
  return [...out];
}

/**
 * The named codes the engine records for the last cleanup pass over its API profile directory
 * (`left_code`), besides an error code of the file system ({@link STORE_ERASURE_LEFT_ERRNO}):
 * - `unrecognised`: the pass ran to the end, nothing kept it from deleting and no error stopped it;
 *   every entry it left is kept for a reason of its own content;
 * - `restore_lock`, `engine_replaced`, `no_store`, `state_unknown`: a condition kept the pass from
 *   deleting (a restore or an import may hold the data directory, engine.db is no longer the file
 *   the engine opened, the engine has no store of its connections, or this start could not tell
 *   where the import of the files stands);
 * - `too_many`: more entries, or more bytes, than one pass reads;
 * - `not_a_file`: the profile directory itself is not a directory;
 * - `error`: an error without a file-system code.
 */
export const STORE_ERASURE_LEFT_CODES = [
  'unrecognised', 'restore_lock', 'engine_replaced', 'no_store', 'state_unknown', 'too_many', 'not_a_file', 'error',
] as const;

/** The form of a file-system error code `left_code` may hold instead of a named one (`EACCES`, `ENOTEMPTY`). */
export const STORE_ERASURE_LEFT_ERRNO = /^E[A-Z0-9]{1,31}$/;

/** Whether `v` is a `left_code` the contract knows: a named code or an error code of the file system. */
export function isStoreErasureLeftCode(v: unknown): v is string {
  return typeof v === 'string' && ((STORE_ERASURE_LEFT_CODES as readonly string[]).includes(v) || STORE_ERASURE_LEFT_ERRNO.test(v));
}

/**
 * Whether erasures of store connections are held because profile files from before engine.db are
 * left on the instance, answered on the control plane's admin route
 * `GET /api/admin/store-erasure/files`. No connection, host, shop or file is named; a finished
 * erasure is listed by its own id, its day and a keyed digest of its connection (`done`).
 * - `held`, `runs`, `since`: the unreleased erasures that wait on those files (`runs` of them; the
 *   earliest marked on `since`, a UTC day `YYYY-MM-DD`, null when none waits);
 * - `open_runs`, `open_since`: every unreleased erasure, at any step, and the earliest one's day;
 *   `held: false` with `open_runs > 0` is an erasure that stands for another reason;
 * - `open_set`: a digest of which unreleased erasures there are (16 hex characters), null when none
 *   is open. It changes whenever a run opens or ends and names none of them; a reader that kept it
 *   compares for equality only, and so sees a run replaced on the same day, which the day hides;
 * - `left_count`, `left_code`: what the engine's last recorded pass over the directory left, and
 *   why ({@link STORE_ERASURE_LEFT_CODES}); `0` and null when it records none;
 * - `done`: the finished erasures, newest first, at most {@link STORE_ERASURE_DONE_MAX}
 *   ({@link StoreErasureDone}); empty when none has finished. An engine older than this field omits
 *   it: a missing key means "not reported", never "none finished". The list carries no total, so a
 *   reader that keeps it must poll often enough that fewer than the maximum finish in between.
 */
export interface StoreErasureFilesStatus {
  held: boolean;
  since: string | null;
  runs: number;
  open_runs: number;
  open_since: string | null;
  open_set: string | null;
  left_count: number;
  left_code: string | null;
  done?: StoreErasureDone[];
}

/** How many finished erasures one answer lists at most, the newest ones. */
export const STORE_ERASURE_DONE_MAX = 100;

/**
 * One finished erasure of a store connection, as the control plane may keep it:
 * - `id`: the erasure's own id (a random UUID, never derived from the connection);
 * - `conn`: which connection it was, as a digest keyed with the instance's admin secret
 *   (`LYNOX_HTTP_ADMIN_SECRET`), so that it names no connection to a reader without that secret;
 *   null on an instance without one. Each side computes it in its own code, since this directory
 *   imports nothing:
 *
 *       conn = hex(HMAC-SHA256(key = HMAC-SHA256(secret, STORE_ERASURE_CONN_LABEL), connection id))[0..16]
 *
 *   and both drive {@link STORE_ERASURE_CONN_GOLDEN}. A new admin secret gives the same erasure
 *   another `conn`: a reader that keeps these keys them on `id` and keeps the first `conn` it saw;
 * - `day`: the UTC day it finished, `YYYY-MM-DD`. A row whose finish time cannot be read is left
 *   out rather than failing the answer.
 */
export interface StoreErasureDone {
  id: string;
  conn: string | null;
  day: string;
}

/** The label the connection digest is keyed under, so the same secret yields no other digest. */
export const STORE_ERASURE_CONN_LABEL = 'lynox store-erasure conn v1';

/** One vector for the connection digest that both sides' code must reproduce. Fake values. */
export const STORE_ERASURE_CONN_GOLDEN = {
  secret: 'TEST-ADMIN-SECRET',
  connectionId: 'shopify-example-store',
  conn: '6143af0187b5df20',
} as const;

/**
 * Reasons the control plane can refuse a magic link, as sent on the wire.
 *
 * This is the CLOSED set of `error_code` values `/internal/auth/verify-magic`
 * emits. The engine translates each one into a user-visible reason; a value
 * outside this set means the engine is talking to a control plane it does not
 * understand, and the safe reading of that is "could not reach a CP I know",
 * not "your link is invalid" — so unknown maps to the engine's `cp_unreachable`
 * and the user is told to retry rather than to request a new link.
 *
 * The engine's own reason union is WIDER (it adds locally-decided outcomes like
 * a missing token, a self-hosted instance, and the unreachable case itself).
 * Only the values that actually cross the wire belong here.
 */
export const MAGIC_LINK_ERROR_CODES = ['rate_limited', 'expired', 'replay', 'invalid'] as const;

export type MagicLinkErrorCode = (typeof MAGIC_LINK_ERROR_CODES)[number];

/** Runtime membership test for a value parsed off the wire. */
export function isMagicLinkErrorCode(value: unknown): value is MagicLinkErrorCode {
  return typeof value === 'string' && (MAGIC_LINK_ERROR_CODES as readonly string[]).includes(value);
}

/**
 * Error body for the auth endpoints. `error` is human-readable and NOT part of
 * the contract (it is copy, and it changes); `error_code` is. It is optional
 * because the status code remains the fallback when it is absent.
 */
export interface AuthErrorBody {
  error: string;
  error_code?: MagicLinkErrorCode | undefined;
}

// === OAuth claim — POST /internal/oauth/google/claim (engine → CP) ===

/** One-time claim of the Google tokens the CP holds after the redirect dance. */
export interface OAuthClaimRequest {
  instance_id: string;
  claim_nonce: string;
}

/**
 * The live credential handoff. Every field is dereferenced by the engine, so a
 * rename on either side breaks Google integrations with no error at the seam —
 * the claim succeeds, the tokens land as `undefined`, and the failure surfaces
 * later as an unrelated auth error against Google.
 */
export interface OAuthClaimResponse {
  access_token: string;
  /**
   * The raw Google refresh token.
   *
   * ⚠ BEING RETIRED. It is here for engines that predate `refresh_handle` and
   * still refresh against Google themselves. Once the fleet is past the release
   * that uses the handle, this field goes.
   *
   * Handing it down is what the CP-exchange decision (2026-08-26) removes: an
   * engine holding it needs lynox's client secret to use it, which is why the
   * secret was going to be emitted to every tenant in the first place.
   */
  refresh_token: string;
  /**
   * The same refresh token, sealed to THIS instance by the control plane.
   *
   * Optional so an older engine is unaffected — it simply keeps using
   * `refresh_token`. A newer engine prefers this and never learns the raw
   * value: it presents the handle to `POST /internal/oauth/google/refresh`,
   * which unseals it with the instance's own key and does the Google call
   * control-plane-side. A handle lifted from one tenant is inert at another,
   * because unsealing uses the key of the instance that authenticated.
   *
   * Opaque by contract. Its format is the control plane's business and may
   * change without a wire change; nothing outside the CP may parse it.
   */
  refresh_handle?: string;
  /** Absolute expiry, epoch milliseconds (not a TTL, not seconds). */
  expires_at: number;
  scopes: string[];
  /**
   * The Google account the grant belongs to, so the card can say WHOSE it is.
   *
   * Optional, and the optionality is the contract rather than caution: the
   * control plane learns the address from the `openid email` scopes at consent,
   * and a grant made before Stage 1 requested them has none. Absent therefore
   * means UNKNOWN — never "no account" — and the card falls back to naming the
   * connection without an address rather than showing an empty one.
   *
   * ⚠ It is NOT an identifier. Google addresses change, and two grants for the
   * same mailbox can differ in case and dots; nothing may key on this. The one
   * thing that identifies a connection is the connection row itself (§3.10).
   *
   * ⚠ NOT YET IN `fixtures/oauth-claim-response.json`, although the control
   * plane has emitted it since wave W6 — whenever the grant's id_token carries
   * an address. The fixture's serializer IS the control plane
   * (`fixtures/README.md`), so the field belongs in the fixture by regenerating
   * it from the CP, not by a hand edit. Until then the golden fixture does not
   * cover this field, and the CP's pair test asserts the claim's key set
   * without it.
   */
  email?: string;
}

/**
 * The scopes lynox's own Google client (the control plane's broker) asks for at
 * consent, in the order it sends them.
 *
 * Contract because the engine judges a claimed grant against its standard set
 * (`computeScopeMode` in `src/integrations/google/google-auth.ts`, called from
 * `src/server/http-api.ts`): a scope the broker stops asking for turns every
 * new brokered grant into `legacy` there, with no error at either end. The
 * engine's `STANDARD_SCOPES` and the scope list on the docs page a Workspace
 * admin configures lynox from are held equal to this in this repo's tests.
 * The control plane's broker list still is its own literal; it switches over
 * to its vendored copy of this symbol in its own change, once this file has
 * reached that copy. Until then the binding runs one way only.
 *
 * ⚠ What it does NOT bind: a tenant with a `google_oauth_scopes` override.
 * The engine then judges against the override instead, and nothing here
 * keeps that override in step with what the broker asks for.
 */
export const GOOGLE_BROKER_SCOPES = [
  'openid',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.freebusy',
  'https://www.googleapis.com/auth/drive.file',
] as const;

// === OAuth claim preview — POST /internal/oauth/google/claim-preview (engine → CP) ===

/**
 * Which Google account a pending claim belongs to, asked BEFORE it is claimed.
 *
 * The claim consumes the grant, so the engine cannot learn the account from the
 * claim and still ask the user whether to take it. What the control plane's
 * preview route must do: read the same pending grant without consuming it; take
 * the same request as the claim and the same instance authentication; bind the
 * nonce to the same instance; leave the grant's expiry unchanged; and answer a
 * nonce of another instance, an unknown one, an expired grant and a claimed one
 * all alike (same status, same body), so the preview tells nobody whether a
 * nonce was ever valid. The address goes to no log.
 */
export interface OAuthClaimPreviewRequest {
  instance_id: string;
  claim_nonce: string;
}

/**
 * Only the address, never a token. For a grant that names no account (Google sent
 * no `id_token`, or its address was not verified, or the token did not check
 * out), the control plane must answer 200 WITHOUT `email`, not an error status:
 * whoever runs the consent can arrange the second case, and the engine's dialog
 * does not offer the claim on that 200 (nor on a 200 the engine cannot read). An error
 * status instead makes the dialog fall back to letting the user decide.
 */
export interface OAuthClaimPreviewResponse {
  email?: string;
}

// === OAuth refresh — POST /internal/oauth/{google,microsoft}/refresh (engine → CP) ===

/**
 * Refresh on behalf of an instance, so lynox's client secret never leaves the
 * control plane. One shape for both providers; each has its own route.
 *
 * When the provider's token endpoint refuses, the control plane answers with
 * that endpoint's status and body unchanged (a status outside 400–599 becomes
 * 502). The engine decides revoked vs. misconfigured vs. transient from them,
 * and a rewritten body would let a control-plane fault read as a revoked grant.
 * The body is the provider's; it is not meant for display.
 *
 * Authenticated exactly like the claim: `x-instance-secret`, matched against
 * `instances.instanceSecret` in constant time. The handle is bound on top of
 * that — presenting someone else's handle fails at the unseal, not at a lookup,
 * so this endpoint cannot be used as an oracle that redeems arbitrary refresh
 * tokens.
 */
export interface OAuthRefreshRequest {
  instance_id: string;
  /** The `refresh_handle` from the claim, or from a previous refresh. */
  refresh_handle: string;
}

/**
 * A fresh access token, and nothing the caller did not already have.
 *
 * ⚠ The engine MUST cache `access_token` until `expires_at`. That is not an
 * optimisation: with the refresh path routed through the control plane, an
 * uncached engine reaches for the CP on every expiry and the CP becomes a
 * runtime dependency of every provider call rather than of the refresh.
 */
export interface OAuthRefreshResponse {
  access_token: string;
  /** Absolute expiry, epoch milliseconds (not a TTL, not seconds). */
  expires_at: number;
  /**
   * Present only when the provider rotated the refresh token. Google may do so
   * on any refresh; Microsoft does so on every one. The engine must replace its
   * stored handle when this appears. For Google, the next refresh would
   * otherwise present a handle Google has already invalidated. Microsoft leaves
   * the old token valid until its own lifetime ends, so a handle that is not
   * replaced fails later and without warning.
   */
  refresh_handle?: string;
}

// === OAuth revoke — POST /internal/oauth/google/revoke (engine → CP) ===

/**
 * Revoke the grant behind a refresh handle at Google, on behalf of the instance
 * that holds it.
 *
 * A brokered instance holds only the sealed handle, never the refresh token, so
 * once its access token has expired it cannot revoke at Google itself. The
 * control plane can open the handle and can.
 *
 * Authenticated exactly like the refresh: `x-instance-secret`, matched against
 * `instances.instanceSecret` in constant time, and the handle must unseal under
 * that instance's key.
 */
export interface OAuthRevokeRequest {
  instance_id: string;
  /** The handle the instance holds — the one it is about to drop. */
  refresh_handle: string;
}

/**
 * `revoked: true` only when Google confirmed the grant is gone: it answered the
 * revoke with success, or reported the token as already invalid. Every other
 * outcome is an error status, never `revoked: false` with a 200 — the engine
 * reports "not confirmed at Google" for anything but this exact answer.
 */
export interface OAuthRevokeResponse {
  revoked: true;
}

/**
 * Why the control plane refused a signed start token, as sent on the wire: it was
 * absent, past its TTL, already spent, forged, or names an instance that is not
 * bound. The start route refuses with these, and the callback reuses `expired`
 * and `replayed` when it spends the token's nonce. {@link OAUTH_DECLINE_CODES}
 * includes this list once, so `expired` stays ONE code with two producers.
 */
export const BROKER_START_FAILURES = [
  'missing_token',
  'expired',
  'replayed',
  'bad_signature',
  'instance_unbound',
] as const;

export type BrokerStartFailure = (typeof BROKER_START_FAILURES)[number];

/**
 * The CLOSED set of `google_oauth_error` values the control plane appends when it
 * sends the browser back to the instance without a grant: every start failure,
 * the user declining at Google (`access_denied`), and everything else collapsed
 * into `exchange_failed`. Google's own error vocabulary is open-ended, so the
 * control plane never forwards it; a value outside this set is not ours, and the
 * reader treats it as a failed connect.
 */
export const OAUTH_DECLINE_CODES = [
  ...BROKER_START_FAILURES,
  'access_denied',
  'exchange_failed',
] as const;

export type OAuthDeclineCode = (typeof OAUTH_DECLINE_CODES)[number];

/** Runtime membership test for a `google_oauth_error` value read off a URL. */
export function isOAuthDeclineCode(value: unknown): value is OAuthDeclineCode {
  return typeof value === 'string' && (OAUTH_DECLINE_CODES as readonly string[]).includes(value);
}

// === OAuth claim by handle only — POST /internal/oauth/microsoft/claim (engine → CP) ===

/** The providers whose claim is {@link OAuthHandleClaimResponse}. Grows when one moves to it. */
export type OAuthHandleProvider = 'microsoft';

/**
 * The credential handoff for a provider whose refresh token never leaves the
 * control plane, requested with {@link OAuthClaimRequest}. Microsoft is the
 * first; Google keeps {@link OAuthClaimResponse} until its raw `refresh_token`
 * retires.
 *
 * Its own type rather than an optional `refresh_token` on the Google one: that
 * field is required there, and loosening it would change a live wire for every
 * engine that reads it. Here the raw token has no field to land in, so neither
 * side can send or expect it.
 *
 * No golden fixture yet: fixtures come from the control plane's real
 * serializer (`fixtures/README.md`), and it does not produce this shape yet.
 */
export interface OAuthHandleClaimResponse {
  /**
   * Which broker minted the handle. The engine refreshes through that
   * provider's route, and rejects a claim whose provider is not the one it asked
   * for.
   */
  provider: OAuthHandleProvider;
  access_token: string;
  /**
   * The refresh token, sealed to THIS instance by the control plane. Required:
   * it is the only way this grant is ever refreshed.
   *
   * Opaque by contract, like {@link OAuthClaimResponse.refresh_handle}.
   * Refreshed with {@link OAuthRefreshRequest} at the provider's refresh route;
   * how a refusal comes back is stated there.
   */
  refresh_handle: string;
  /** Absolute expiry, epoch milliseconds (not a TTL, not seconds). */
  expires_at: number;
  scopes: string[];
  /**
   * The directory tenant the grant belongs to, taken from the id token the
   * control plane verified and compared against the tenant the connect started
   * for. Required: a claim is never issued without that match.
   */
  tid: string;
  /**
   * The account the grant belongs to, for display only: the mailbox address
   * the provider reports, or its sign-in name where it has none. That fallback
   * need not be a deliverable address. Never an identifier. Optional: absent
   * means unknown.
   */
  email?: string;
}

/**
 * The CLOSED set of `microsoft_oauth_error` values the control plane appends when
 * it sends the browser back to the instance without a grant. Every start failure;
 * the two refusals of the address before any redirect (`no_tenant`: the domain
 * resolves to no directory; `consumer_domain`: a personal-account domain); the
 * user declining or consent being required (`access_denied`, `consent_required`);
 * the directory refusing this user (`not_assigned`) or a policy blocking the
 * sign-in (`policy_blocked`); a sign-in into a different directory than the
 * address named (`wrong_tenant`); and everything else as `exchange_failed`.
 * Microsoft's own vocabulary is open-ended and is never forwarded.
 */
export const MICROSOFT_OAUTH_DECLINE_CODES = [
  ...BROKER_START_FAILURES,
  'no_tenant',
  'consumer_domain',
  'access_denied',
  'consent_required',
  'not_assigned',
  'policy_blocked',
  'wrong_tenant',
  'exchange_failed',
] as const;

export type MicrosoftOAuthDeclineCode = (typeof MICROSOFT_OAUTH_DECLINE_CODES)[number];

/** Runtime membership test for a `microsoft_oauth_error` value read off a URL. */
export function isMicrosoftOAuthDeclineCode(value: unknown): value is MicrosoftOAuthDeclineCode {
  return typeof value === 'string' && (MICROSOFT_OAUTH_DECLINE_CODES as readonly string[]).includes(value);
}

// === Microsoft return to the instance (CP → browser → engine card) ===

/**
 * The query parameter carrying the claim nonce when the control plane sends the
 * browser back to the instance after a Microsoft grant. The engine redeems it with
 * {@link OAuthClaimRequest} at `POST /internal/oauth/microsoft/claim`.
 *
 * Its own name rather than Google's `google_oauth`: a card that read a shared name
 * would redeem the other provider's nonce at the wrong claim route. The control
 * plane appends either this or {@link MICROSOFT_OAUTH_ERROR_PARAM}, never both.
 *
 * ⚠ Producer and reader import this constant; neither types the string. The
 * contract's twin check sees a re-declared NAME, not a re-typed literal, so a
 * hand-typed `'microsoft_oauth'` would drift silently: the card would never see
 * the nonce. A test in this repository sweeps `src/` and `packages/web-ui/src/`
 * for the literal; it checks this repository only.
 */
export const MICROSOFT_OAUTH_CLAIM_PARAM = 'microsoft_oauth';

/**
 * The query parameter carrying why a Microsoft connect came back without a grant.
 * Its value is one of {@link MICROSOFT_OAUTH_DECLINE_CODES}; anything else is not
 * ours, and the reader must treat it as a failed connect. Imported, never typed,
 * for the reason {@link MICROSOFT_OAUTH_CLAIM_PARAM} gives.
 */
export const MICROSOFT_OAUTH_ERROR_PARAM = 'microsoft_oauth_error';

/**
 * The query parameter carrying the user's work address on the Microsoft connect start
 * (`GET /oauth/microsoft/start`, browser → control plane), next to `instance_id` and the
 * start token. The control plane resolves the tenant from the address's domain and sets
 * `login_hint` from it; the engine only passes the address on (PRD-M365 §3.5).
 *
 * Next to the start token, not inside it. Signing it would protect nothing: the address
 * comes from no authenticated source, and the engine that mints the token would sign
 * whatever address it was given. What a start rests on is the token, which ties it to the
 * instance whose owner asked for it (not to a browser), and the sign-in at Microsoft, which
 * decides whose mailbox is connected. The address names neither. The control plane's start
 * route owes the following:
 *
 *  1. **A hint only.** The connected identity and its `tid` come from the token exchange
 *     alone (id_token, Graph `/me`). Nothing read from this parameter is stored, and it
 *     decides nothing beyond `login_hint` and the tenant discovery. The `tid` the route
 *     resolves from the address only checks that the sign-in went to the tenant the hint
 *     named (`wrong_tenant`); it proves nothing about the address, because a different
 *     address names a different tenant to compare with. A test signs in as someone other
 *     than the address names and finds only the signed-in identity stored. A plan that
 *     would store the address reopens the question of signing it.
 *  2. **Checked before it is used.** At most 254 characters, exactly one `@`; the domain is
 *     turned into its ASCII form first (an internationalised domain such as `müller.ch`
 *     is valid), and that form is letters, digits and hyphens with at least one dot and is
 *     what the discovery uses. `common`, `organizations` and
 *     `consumers` are refused, or the start would fall back to a multi-tenant authority.
 *     The authority and the `tid` the route keeps come only from the discovered directory
 *     id, never from the raw domain, and `login_hint` is set as one encoded query value.
 *  3. **Token first.** The start token is verified before the tenant discovery runs, and
 *     the discovery is limited in rate and cached, so that a start link cannot drive
 *     unbounded outbound lookups.
 *  4. **Personal data in a URL.** The address is in a URL only on this last hop, from the
 *     browser to the control plane; it reaches the engine in a request body. It still lands
 *     in browser history and in whatever records the request URL. The control plane does
 *     not log it, never echoes it in an error text or a redirect, and keeps it out of what
 *     its error tracking reports about the request.
 *
 * Imported, never typed, for the reason {@link MICROSOFT_OAUTH_CLAIM_PARAM} gives.
 */
export const MICROSOFT_OAUTH_START_ADDRESS_PARAM = 'microsoft_work_address';

// === Admin consent status — GET /internal/oauth/microsoft/adminconsent/status (engine → CP) ===

/**
 * Whether an admin consent was reported for this instance, read by the card.
 * Sent as query parameters, as `?instance_id=…`.
 *
 * Authenticated exactly like the claim: `x-instance-secret`, matched in constant
 * time against the secret of the instance this `instance_id` names. An unknown
 * id, an instance without a secret, and a secret of one instance presented with
 * another's id all get the same 403 and nothing about the named instance, so the
 * status code does not tell them apart. A request missing the id or the secret
 * is a 400. This is how the claim and refresh routes answer.
 */
export interface AdminConsentStatusRequest {
  instance_id: string;
}

/**
 * The last time an admin-consent return reached the control plane for this
 * instance with a valid admin-link state and without an `error`, or `null` when
 * none did. `admin_consent=True` alone does not count: Microsoft documents it
 * in the error answer too.
 *
 * ⚠ DISPLAY ONLY. The return is forgeable by anyone holding the link, so this
 * is "reported", never "granted": it hides no link, starts no state and stands
 * in for no connect attempt. Whether the consent took effect is shown by the
 * user's next connect.
 *
 * A second click on the same link reports again, so this is the latest report.
 * Absolute time, epoch milliseconds (not a TTL, not seconds).
 */
export interface AdminConsentStatusResponse {
  reported_at: number | null;
}

// === Chat run idempotency — POST /api/sessions/:id/run (web-ui → engine) ===
//
// engine ↔ web-ui (browser); the control plane does not read it. The file header speaks of the
// engine↔control-plane boundary; this section is the one exception, kept here so the browser and
// the engine read the same names from the same vendored file.

/**
 * The key the web-ui gives one chat message and sends with every send of THAT message, so a send
 * repeated after its answer was lost (network gone, a proxy's 502/503, a dropped stream) does not
 * run and pay for the turn a second time. Only this field of the run request is contract; the rest
 * of the payload is not described here.
 *
 * `client_key` is opaque to the engine and must match {@link isChatRunClientKey}
 * (`^[A-Za-z0-9_-]{16,64}$`); a value of any other form is refused with 400. Absent = today's
 * behaviour, unchanged: the engine neither looks for nor holds anything for the request.
 *
 * A key counts only together with its thread and the principal that sends it: the engine looks
 * it up within the thread of the route, under the sender's own author tag, never across threads
 * or principals. One key belongs to one message; a client must never put it on another message,
 * because that message would be answered `turn_already_ran` and not run.
 *
 * The engine decides in this order: thread ownership, then the refusal of a mandate's key
 * input (422), then this key, then the takeover of a stale run and the busy check.
 *
 * Without RunHistory the key protects a running turn only (reservation, slot); `turn_already_ran`
 * is never sent.
 */
export interface ChatRunIdempotency {
  client_key?: string | undefined;
}

/** The form a {@link ChatRunIdempotency} `client_key` must have: a UUID, 32 hex characters and
 *  the like pass; it is safe in logs, exports and the UI as it stands. */
export function isChatRunClientKey(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(value);
}

/**
 * The machine codes of a refusal from the chat run route, which the client tells apart by `code`
 * (a 409 without a code is "the conversation is busy"). All are 409s except `turn_unknown`:
 * - `review_pending`: the last run's changes wait for a review the sender may answer.
 * - `review_pending_owner`: they wait for the owner's review, which this sender cannot answer.
 * - `turn_in_progress`: the turn of this `client_key` is being run. With `runId`, attach to
 *   `/api/runs/:runId/stream` (a 404 there means it has finished: load the conversation). Without
 *   `runId`, the turn is still being prepared: send the same request again after `retryAfterMs`.
 * - `turn_already_ran`: the turn of this `client_key` has run to its end. Load the conversation;
 *   nothing was started.
 * - `turn_unknown` (503): the engine could not read whether the turn of this `client_key` ran, so
 *   it started nothing. Send the same request again after `retryAfterMs`.
 * - `turn_stopped` (409): the turn of this `client_key` was stopped (`/abort`) while it was still being
 *   prepared, so nothing was started. Do not send it again.
 */
export const CHAT_RUN_CONFLICT_CODES = ['review_pending', 'review_pending_owner', 'turn_in_progress', 'turn_already_ran', 'turn_unknown', 'turn_stopped'] as const;

export type ChatRunConflictCode = (typeof CHAT_RUN_CONFLICT_CODES)[number];

/** Runtime membership test for a value parsed off the wire. */
export function isChatRunConflictCode(value: unknown): value is ChatRunConflictCode {
  return typeof value === 'string' && (CHAT_RUN_CONFLICT_CODES as readonly string[]).includes(value);
}

/**
 * The body of such a refusal. `error` is human-readable and NOT part of the contract (it is copy).
 * `runId` is the id of the run to attach to (`turn_in_progress`) or of the run whose review waits
 * (`review_pending`); `retryAfterMs` is how long to wait before sending the same request again
 * (`turn_in_progress` without `runId`, `turn_unknown`). It rides in the body because this route sets no headers on
 * a refusal.
 */
export interface ChatRunConflictBody {
  error: string;
  code: ChatRunConflictCode;
  runId?: string | undefined;
  retryAfterMs?: number | undefined;
}

// === Owner's export — GET /api/export (control plane → engine) ===

/**
 * The control plane's own id for one export it runs for the owner, sent once per attempt as this
 * header (lower case, as both sides read it). It is the id of the control plane's record of that
 * attempt, so the engine's access trail can name which export it was. It is a reference, not proof
 * of the owner's consent: whoever holds the admin secret can send a well-formed one.
 */
export const CP_EXPORT_REQUEST_HEADER = 'x-lynox-cp-request';

/** The id's form: 32 lower-case hex characters (16 random bytes). */
export const CP_EXPORT_REQUEST_ID_PATTERN = /^[0-9a-f]{32}$/;

/** Whether a header value is a control-plane export id. A repeated header (an array) is not. */
export function isCpExportRequestId(value: unknown): value is string {
  return typeof value === 'string' && CP_EXPORT_REQUEST_ID_PATTERN.test(value);
}
