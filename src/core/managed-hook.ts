/**
 * Managed hosting usage hook — reports AI cost (USD cents) to the control plane.
 *
 * Active whenever LYNOX_BILLING_TIER (legacy alias LYNOX_MANAGED_MODE) is set,
 * i.e. on every control-plane-provisioned instance. Hosted/BYOK instances run
 * it too and receive `spend_gate: 'unfunded'`; their mirror stays inert.
 *
 * - onBeforeRun: blocks if the cached state is too stale to trust (fail-closed
 *   under CP outage); on a credit refuse (`allowed` false or the local mirror
 *   spent) it forces at most one flush→/status per 30 s and decides again on that
 *   fresh answer, so a credit pack bought since the last sync admits the run
 *   While the control plane asks for runs only within the balance (`overrun_hold`),
 *   an admitted run reserves what is free and is bounded to it (`admitWithinBalance`)
 * - onAfterRun: queues cost report and periodically flushes to control plane
 * - Periodic re-sync: refreshes `allowed` flag every 5 min when denied
 *
 * Wave 3 — fail-closed contract:
 *  - Initial state is `allowed = false`; the first onInit syncStatus() MUST
 *    succeed before any request is allowed. Previously a fresh boot started
 *    in `allowed = true` and a silent sync failure left it that way.
 *  - Every successful flush/syncStatus updates `lastSyncedAtMs`. If the
 *    cached state grows older than STALE_THRESHOLD_MS, onBeforeRun denies
 *    new runs with a "control plane unreachable" message. Demo tenants
 *    tighten the threshold via LYNOX_MANAGED_FLUSH_INTERVAL_MS.
 */

import type { CostPot, LynoxHooks, RunContext } from './engine.js';
import type {
  UsageReportRun,
  UsageFlushRequest,
  SetupPotFlushRequest,
  UsageFlushResponse,
  UsageStatusResponse,
  ProviderIncidentRequest,
  EscalationNoticeRequest,
  EscalationNoticeKind,
} from '../contract/http.js';
import { readExactHeld, readOverrunHold, readSetupPotRemaining, SETUP_POT_PATH } from '../contract/http.js';
import { RunAdmissionRefusedError, type RunAdmission } from './run-admission.js';
import { keyDeliveryHeaders } from './vault-key-source.js';
import type { ProviderBillingFailure } from './provider-failure.js';
import type { DeliverySummary } from './notification-router.js';
import type { NoticeLanguage } from './notice-language.js';

const DEFAULT_FLUSH_INTERVAL_MS = 30_000;
const FLUSH_BATCH_SIZE = 10;
const MAX_PENDING = 500;
const FLUSH_TIMEOUT_MS = 15_000;
// How long `onShutdown` waits for flushes already sending and starts attempts of
// its own (up to three, 1 s apart, each cut to what is left). 48 s is what the
// three attempts alone could take before (3 × 15 s + 3 × 1 s), so waiting for a
// flush in flight comes out of that worst case instead of adding to it.
export const SHUTDOWN_FLUSH_BUDGET_MS = 48_000;
const SHUTDOWN_RETRY_PAUSE_MS = 1_000;
// Coalesce provider-incident reports per host: every tenant on a down provider
// fails at once, so a burst of runs must not storm the CP — one POST per host per
// window (the CP dedups again on its side).
const PROVIDER_INCIDENT_COALESCE_MS = 10 * 60_000;
// Cap on distinct hosts tracked for incident coalescing. Bounded in practice (a
// funded instance talks to ~1 pooled provider), the cap just stops a misconfigured
// or hostile host-cycling proxy from growing the map without bound — same shape as
// SEEN_RUN_IDS_CAP.
const INCIDENT_HOSTS_CAP = 100;
// At most one escalation notice per kind per window. The CP throttles the MAIL on its side (one
// per six hours per instance and kind); this only keeps a burst of failing schedules, or a CP
// that does not have the route yet and answers 404, from turning every escalation into a POST.
// Per kind, as the CP's throttle is: a failure reported a minute ago must not hold back the
// notice that a run is waiting for its owner's answer.
const ESCALATION_NOTICE_COALESCE_MS = 10 * 60_000;
const SYNC_TIMEOUT_MS = 5_000;
// Stale threshold: how long we trust the cached `allowed` flag when the
// control plane is unreachable. After this, fail-closed on new runs.
// Matches 10× the flush interval — leaves headroom for transient CP
// restarts but won't silently allow uncapped spend if the CP is genuinely
// down. Demo tenants override via LYNOX_MANAGED_FLUSH_INTERVAL_MS + this
// same 10× multiplier.
const STALE_MULTIPLIER = 10;
// Hard floor + ceiling on the env-tunable flush interval. The floor stops a
// fat-fingered `LYNOX_MANAGED_FLUSH_INTERVAL_MS=1` from firing fetch every
// millisecond (RPS-to-CP storm). The ceiling stops a hostile tenant who
// controls their own env from setting a huge value to stretch the staleness
// window into "fail-closed effectively disabled" territory.
const MIN_FLUSH_INTERVAL_MS = 1_000;
const MAX_FLUSH_INTERVAL_MS = 5 * 60_000;
// Resync default: 5 min between resync calls when the cached state is dead
// or stale. Demo tenants shrink this to (staleThreshold / 2) so they recover
// within one staleness window instead of getting stuck deny-throwing for
// nearly RESYNC_INTERVAL_MS after the CP comes back.
const DEFAULT_RESYNC_INTERVAL_MS = 5 * 60_000;
// At most one forced flush→/status per window when a run is refused for credit. Short
// enough that the first message after a credit-pack purchase is decided on the CP's
// current answer, long enough that a looping agent cannot storm the CP.
const REFUSE_RESYNC_COALESCE_MS = 30_000;
/**
 * Why a call on lynox's setup pot was refused. Not shown to anyone: the one caller that asks
 * for the pot stops with a reason of its own, so this text only reaches logs.
 */
export const SETUP_POT_REFUSED = 'The setup pot cannot cover this call: the control plane states no amount left, or less than the call may cost.';
// How long a pot admission holds its worst case against the pot when its call never reports
// (it failed, or cost nothing): longer than any single model call may run.
export const POT_RESERVATION_TTL_MS = 15 * 60_000;
// How many run ids admitted on the pot are remembered, so their report is booked on the pot,
// and for how long: a call that fails or costs nothing never reports, and its binding goes
// after this long. Longer than any single model call may run, as the reservation's TTL.
const POT_BOUND_CAP = 10_000;
export const POT_BINDING_TTL_MS = 60 * 60_000;
// The pot's own queue: at most this many reports, none older than this. A control plane that
// does not know the pot route (an older one) answers 404 and the reports wait; past either
// bound they are dropped as lynox's own cost, never sent anywhere else.
export const MAX_POT_PENDING = 500;
export const POT_REPORT_MAX_AGE_MS = 24 * 60 * 60_000;

/** Parse a positive integer env var with fallback; rejects 0/NaN/negative.
 *  Clamps to [min, max] so an out-of-range env value can't disable safety. */
function parsePositiveIntEnv(name: string, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  const raw = process.env[name];
  if (!raw) return Math.min(Math.max(fallback, min), max);
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.max(n, min), max);
}

interface ManagedHookText {
  /** The billing service did not answer in time, so the credit could not be confirmed. */
  readonly unreachable: string;
  /** The credit of this period is used up. */
  readonly exhausted: string;
}

/** Why the hook refused a run, in the instance's language: the chat shows it under the note. */
export const MANAGED_HOOK_TEXT: Readonly<Record<NoticeLanguage, ManagedHookText>> = {
  en: {
    unreachable: 'lynox cannot reach its billing service right now, so it could not confirm your credit and holds new runs for safety. '
      + 'This usually clears within a minute; runs start again on their own.',
    exhausted: 'AI budget for this period reached. Buy a credit pack to continue now, or wait for your next billing cycle.\n'
      + 'Manage your account at https://lynox.ai/managed/account',
  },
  de: {
    unreachable: 'lynox erreicht gerade seinen Abrechnungsdienst nicht und konnte darum dein Guthaben nicht bestätigen. '
      + 'Neue Läufe hält lynox zur Sicherheit an. Meist ist das nach einer Minute vorbei, danach starten sie von selbst wieder.',
    exhausted: 'Das KI-Budget für diesen Zeitraum ist aufgebraucht. Kauf ein Guthaben-Paket, um gleich weiterzumachen, '
      + 'oder warte auf deinen nächsten Abrechnungszeitraum.\nDein Konto: https://lynox.ai/managed/account',
  },
};

export function createManagedHook(opts: {
  /** What each successful status sync read for `exact_held` (`readExactHeld`), for the re-assert (B7). */
  onExactHeld?: ((held: boolean | null) => void) | undefined;
  /** The instance's language, read per refusal: a person reads the reason in the chat. */
  language?: (() => NoticeLanguage) | undefined;
} = {}): LynoxHooks {
  const text = (): ManagedHookText => MANAGED_HOOK_TEXT[opts.language?.() ?? 'en'];
  const controlPlaneUrl = process.env['LYNOX_MANAGED_CONTROL_PLANE_URL'] ?? '';
  const instanceId = process.env['LYNOX_MANAGED_INSTANCE_ID'] ?? '';
  const secret = process.env['LYNOX_HTTP_SECRET'] ?? '';

  if (!controlPlaneUrl || !instanceId || !secret) {
    throw new Error(
      'Managed hook: missing LYNOX_MANAGED_CONTROL_PLANE_URL, LYNOX_MANAGED_INSTANCE_ID, or LYNOX_HTTP_SECRET',
    );
  }

  // Fail-closed default: first sync must succeed before any request runs.
  // Previously this was `true`, so a fresh-boot CP outage left the engine
  // burning credit indefinitely until the first successful flush.
  let allowed = false;
  // Set from /status: does the CP fund this instance's LLM spend (a pooled key)?
  // Gates provider-incident emission — see reportProviderIncident.
  let cpFunded = false;
  let lastSyncedAtMs = 0;
  const flushIntervalMs = parsePositiveIntEnv(
    'LYNOX_MANAGED_FLUSH_INTERVAL_MS',
    DEFAULT_FLUSH_INTERVAL_MS,
    MIN_FLUSH_INTERVAL_MS,
    MAX_FLUSH_INTERVAL_MS,
  );
  const staleThresholdMs = flushIntervalMs * STALE_MULTIPLIER;
  // Recover-from-outage cadence: don't wait the full 5 min default when the
  // staleness window itself is shorter than that (demo tenants run with
  // ~50s staleness; a 5min resync gap means a 4min stuck-deny after CP
  // recovery). Floor at 30s so we don't hammer the CP on flaky links.
  const resyncIntervalMs = Math.max(
    30_000,
    Math.min(DEFAULT_RESYNC_INTERVAL_MS, Math.floor(staleThresholdMs / 2)),
  );
  const pending: UsageReportRun[] = [];
  let flushTimer: ReturnType<typeof setInterval> | null = null;
  let resyncTimer: ReturnType<typeof setInterval> | null = null;
  let flushing = false;
  // Cumulative un-debited spend the hook has had to drop this process lifetime.
  let droppedReports = 0;
  let droppedCents = 0;
  // ── Local balance mirror ─────────────────────────────────────────────────────
  // A best-effort, bounded local tightening of the coarse ≤5-min allow-boolean.
  // `undefined` until the first authoritative /status parse — a `0` sentinel would
  // refuse every run on a healthy fresh boot. The CP `debitUsage` stays the exact
  // authority + backstop; the mirror only ever TIGHTENS admission (it can never
  // admit what the existing `!isStale() && allowed` predicate already refuses).
  let mirror: number | undefined = undefined;
  // The current in-flight flush batch: spliced out of `pending` but not yet acked
  // by the CP, so invisible to BOTH `pending` and the CP's next status_balance.
  // Set at the splice, cleared when the flush resolves (FD1). Distinct from the
  // (correctly-dropped) run-grain reserve accumulator: this rides the flush
  // lifecycle's paired splice→ack seam and sums actual reported cents.
  let inflightCents = 0;
  // Coalesce forced resyncs on the refuse path so a looping/injected agent cannot
  // turn refuses into a CP fetch-storm (S2).
  let lastForcedResyncAtMs = 0;
  // Whether the control plane asks the engine to admit new runs only within the balance
  // (`overrun_hold`). /status states it every time (absent = no); a flush answer that
  // leaves it out keeps what the last statement said.
  let overrunHold = false;
  // Whether the last /status said the balance gates this instance (`spend_gate: 'balance'`).
  // The hold applies only then: an unfunded (hosted/BYOK) or ungated instance has no balance
  // to admit runs within, so a stray `overrun_hold` there holds nothing.
  let balanceGated = false;
  // What runs admitted while that holds have set aside, in cents, until they end. Held
  // in this process only and given back by each caller's `finally`; there is no expiry, so
  // a run that holds its reservation for hours (a question waiting for its owner) still
  // keeps a second run out. A reservation never given back refuses until a restart.
  const reservations = new Map<number, number>();
  let nextReservationId = 0;
  // Sub-cent billing carry, in integer micro-cents (1 cent = 1000 micro-cents).
  // The CP debits whole cents, so each run's exact cost accumulates here and only
  // whole cents are reported — the sub-cent fraction carries to the next run.
  // Integer units, not a float, so millions of tiny runs can't drift the total.
  let microCentsCarry = 0;
  // ── Setup pot (lynox pays, not the customer) ─────────────────────────────────
  // Pot reports have their own queue and their own route (SETUP_POT_PATH); they never join
  // `pending`, so no path can send one to the usage route, where a control plane books on the
  // customer's balance.
  const potPending: Array<{ report: UsageReportRun; atMs: number }> = [];
  let potFlushing = false;
  let potInFlight: { batch: Array<{ report: UsageReportRun; atMs: number }>; done: Promise<void> } | null = null;
  let inflightPotCents = 0;
  // What is left of the pot this month: the control plane's last statement minus the pot
  // reports it has not booked yet. `undefined` while no statement holds: no call is admitted.
  let potMirror: number | undefined = undefined;
  let potMicroCentsCarry = 0;
  // The calls admitted on the pot whose report has not come in yet: each holds its stated
  // worst case against what is left, so calls running side by side cannot all be admitted on
  // the same remainder. Given back by the call's report, or after POT_RESERVATION_TTL_MS.
  const potReservations = new Map<string, { cents: number; atMs: number }>();
  // Which run ids were admitted on the pot. A report goes to the pot because its run id is in
  // here, not because the caller says so: a caller that loses the pot on the way still books
  // on it, and one that names the pot without an admission books on neither side.
  const potBound = new Map<string, number>(); // run id → when it was admitted
  // Set when the pot route did not take a batch (404, 5xx, network): no call is admitted on
  // the pot, whatever a status answer states, until the route itself answers again. Otherwise
  // reports dropped past the queue's bounds would give their cents back as room on the pot,
  // and calls would go on while none of their cost is booked.
  let potRouteDown = false;
  // Run ids whose binding aged out or was pushed out before they reported. A late report of one
  // is lynox's cost the pot did not book: it is dropped as such, never booked on the balance.
  const potExpired = new Set<string>();
  function retirePotBinding(id: string): void {
    potBound.delete(id);
    potExpired.add(id);
    if (potExpired.size > POT_BOUND_CAP) {
      const oldest = potExpired.values().next().value; // FIFO evict
      if (oldest !== undefined) potExpired.delete(oldest);
    }
  }
  // Dropped pot reports: lynox's own cost left unrecorded, not money a customer owes.
  let droppedPotReports = 0;
  let droppedPotCents = 0;
  // Run-level idempotency for the carry. Session.run() can fire onAfterRun a
  // SECOND time with the SAME run_id — the success path reports, then a throw in
  // the post-hook window re-fires from the catch (session.ts). The CP dedups
  // WHOLE-cent reports by run_id (ledger unique index), but a sub-cent fire
  // accumulates WITHOUT emitting a dedupable report, so the re-fire would
  // double-count that run's cost into the carry. Skip a run_id already
  // accumulated — a bounded FIFO of recent ids (a re-fire is immediate, so a
  // small window suffices; the cap just bounds memory).
  const seenRunIds = new Set<string>();
  const SEEN_RUN_IDS_CAP = 1000;

  /**
   * A usage report is money owed to lynox — every drop is spend the tenant used
   * but was never billed for. The in-memory queue is best-effort (the durable
   * at-least-once reconciler is the follow-up), so when a drop is unavoidable it
   * must be LOUD, not vanish into stderr: track the running total and capture to
   * Bugsink so the loss shows up in monitoring instead of silently eroding
   * margin. Best-effort itself — monitoring must never throw into the caller.
   */
  function reportDrop(dropped: UsageReportRun[], reason: string): void {
    if (dropped.length === 0) return;
    const cents = dropped.reduce((n, r) => n + (Number.isFinite(r.cost_cents) ? r.cost_cents : 0), 0);
    droppedReports += dropped.length;
    droppedCents += cents;
    try {
      process.stderr.write(
        `[lynox] Managed usage DROP (${reason}): ${dropped.length} report(s), ${cents}c un-debited; ` +
        `lifetime ${droppedReports} report(s)/${droppedCents}c\n`,
      );
    } catch { /* stderr unavailable — the Bugsink capture below still fires */ }
    void import('./error-reporting.js')
      .then(({ captureError }) => {
        captureError(
          new Error(
            `Managed usage report dropped (${reason}) on instance ${instanceId}: ` +
            `${dropped.length} report(s) / ${cents}c un-debited this event; ` +
            `${droppedReports} report(s) / ${droppedCents}c cumulative`,
          ),
        );
      })
      .catch(() => { /* monitoring is best-effort */ });
  }

  /** A pot report dropped: lynox's own cost unrecorded. Said apart from un-debited customer spend. */
  function reportPotDrop(dropped: UsageReportRun[], reason: string): void {
    if (dropped.length === 0) return;
    const cents = sumReportCents(dropped);
    droppedPotReports += dropped.length;
    droppedPotCents += cents;
    try {
      process.stderr.write(
        `[lynox] Managed setup-pot report DROP (${reason}): ${dropped.length} report(s), ${cents}c of lynox's own cost unrecorded; ` +
        `lifetime ${droppedPotReports} report(s)/${droppedPotCents}c\n`,
      );
    } catch { /* stderr unavailable — the Bugsink capture below still fires */ }
    void import('./error-reporting.js')
      .then(({ captureError }) => {
        captureError(
          new Error(
            `Managed setup-pot report dropped (${reason}) on instance ${instanceId}: ` +
            `${dropped.length} report(s) / ${cents}c of lynox's own cost unrecorded this event; ` +
            `${droppedPotReports} report(s) / ${droppedPotCents}c cumulative`,
          ),
        );
      })
      .catch(() => { /* monitoring is best-effort */ });
  }

  /** Σ the pot reports not yet booked: those queued. */
  function potPendingCents(): number {
    return sumReportCents(potPending.map((p) => p.report));
  }

  /** Drop the pot reports past the queue's bounds (oldest first), as lynox's own cost. */
  function trimPotPending(): void {
    const now = Date.now();
    const expired: UsageReportRun[] = [];
    while (potPending.length > 0 && now - potPending[0]!.atMs > POT_REPORT_MAX_AGE_MS) expired.push(potPending.shift()!.report);
    reportPotDrop(expired, 'pot-report-expired');
    const over: UsageReportRun[] = [];
    while (potPending.length > MAX_POT_PENDING) over.push(potPending.shift()!.report);
    reportPotDrop(over, 'pot-queue-full');
  }

  /**
   * Send the queued pot reports to the pot route. Never to the usage route. While the route is
   * down and nothing is queued (the reports were dropped), an empty batch asks the route
   * whether it is back: only its answer opens the pot again.
   */
  function flushPot(timeoutMs: number = FLUSH_TIMEOUT_MS): Promise<void> {
    trimPotPending();
    if (potFlushing || (potPending.length === 0 && !potRouteDown)) return Promise.resolve();
    potFlushing = true;
    const batch = potPending.splice(0);
    // run-group-starter: clears the slot when this one request ends; it reports no spend.
    const done: Promise<void> = sendPotBatch(batch, timeoutMs).finally(() => {
      if (potInFlight?.done === done) potInFlight = null;
    });
    potInFlight = { batch, done };
    return done;
  }

  async function sendPotBatch(batch: Array<{ report: UsageReportRun; atMs: number }>, timeoutMs: number): Promise<void> {
    inflightPotCents = sumReportCents(batch.map((p) => p.report));
    try {
      const res = await fetch(`${controlPlaneUrl}/internal/usage/${instanceId}${SETUP_POT_PATH}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-instance-secret': secret },
        body: JSON.stringify({ runs: batch.map((p) => p.report) } satisfies SetupPotFlushRequest),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        // What is left after this batch, minus what was queued since. An answer without it is
        // no statement: no call is admitted on the pot until one comes.
        const potLeft = readSetupPotRemaining(await res.json() as unknown);
        potRouteDown = false;
        potMirror = potLeft === null ? undefined : potLeft - potPendingCents();
      } else {
        // A control plane that does not know the route (404) predates the pot; one that answers
        // 5xx cannot book it now. Either way no call is admitted on the pot until the route
        // takes a batch again. The reports wait, bounded.
        potRouteDown = true;
        potMirror = undefined;
        potPending.unshift(...batch);
        potFlushing = false;
        trimPotPending();
        process.stderr.write(`[lynox] Managed setup-pot report failed: ${res.status}\n`);
      }
    } catch (err: unknown) {
      potRouteDown = true;
      potMirror = undefined;
      potPending.unshift(...batch);
      potFlushing = false;
      trimPotPending();
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[lynox] Managed setup-pot report error: ${msg}\n`);
    } finally {
      potFlushing = false;
      inflightPotCents = 0;
    }
  }

  /** Σ the whole-cent reports in a list — a mirror in-flight bucket sum. */
  function sumReportCents(reports: UsageReportRun[]): number {
    return reports.reduce((n, r) => n + (Number.isFinite(r.cost_cents) ? r.cost_cents : 0), 0);
  }

  // The batch a flush has taken out of `pending` and is still sending. A second
  // flush returns at once while one runs, so without this a shutdown that starts
  // mid-flush would neither wait for it nor know what it carries.
  let inFlight: { batch: UsageReportRun[]; done: Promise<void> } | null = null;

  function flush(timeoutMs: number = FLUSH_TIMEOUT_MS): Promise<void> {
    if (flushing || pending.length === 0) return Promise.resolve();
    flushing = true;
    const batch = pending.splice(0);
    // run-group-starter: clears the slot when this one request ends; it reports no spend.
    const done: Promise<void> = sendBatch(batch, timeoutMs).finally(() => {
      if (inFlight?.done === done) inFlight = null;
    });
    inFlight = { batch, done };
    return done;
  }

  async function sendBatch(batch: UsageReportRun[], timeoutMs: number): Promise<void> {
    // Track this batch as in-flight for the mirror: spliced out of `pending` but
    // not yet debited by the CP, so a /status re-anchor in this window must still
    // subtract it (FD1). Success → the CP debits it (lands in the next
    // status_balance); requeue → it returns to `pending` (counted there). Either
    // way it is cleared in the finally below.
    inflightCents = sumReportCents(batch);
    const url = `${controlPlaneUrl}/internal/usage/${instanceId}`;

    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-instance-secret': secret },
        body: JSON.stringify({ runs: batch } satisfies UsageFlushRequest),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.ok) {
        const raw: unknown = await res.json();
        const data = raw as UsageFlushResponse;
        // Only the boolean `true` allows: a malformed truthy value must not open the gate.
        allowed = data.allowed === true;
        // No statement (absent, not a boolean) keeps the last one.
        const hold = readOverrunHold(raw);
        if (hold !== null) overrunHold = hold;
        lastSyncedAtMs = Date.now();
      } else {
        requeueBatch(batch);
        process.stderr.write(`[lynox] Managed usage report failed: ${res.status}\n`);
      }
    } catch (err: unknown) {
      requeueBatch(batch);
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[lynox] Managed usage report error: ${msg}\n`);
    } finally {
      flushing = false;
      // Batch resolved (debited on success, or requeued into `pending` on
      // failure) — either way it is no longer a separate in-flight term.
      inflightCents = 0;
    }
  }

  /** Put failed batch back, respecting the max queue size. */
  function requeueBatch(batch: UsageReportRun[]): void {
    const available = MAX_PENDING - pending.length;
    if (available <= 0) {
      reportDrop(batch, 'requeue-queue-full'); // Queue full, whole batch lost
      return;
    }
    const toKeep = batch.slice(-available); // Keep newest entries
    if (toKeep.length < batch.length) {
      // The oldest entries that didn't fit are dropped — report them.
      reportDrop(batch.slice(0, batch.length - toKeep.length), 'requeue-partial');
    }
    pending.unshift(...toKeep);
  }

  /**
   * Sync credit status from control plane. Returns true only when a /status answer was
   * read AND it said `allowed: true` as a boolean. The value is returned in the same
   * synchronous step that stores it, so it is what this one answer said: a caller that
   * read the shared `allowed` after the await could see a concurrent flush's value.
   */
  async function syncStatus(): Promise<boolean> {
    const url = `${controlPlaneUrl}/internal/usage/${instanceId}/status`;
    try {
      const res = await fetch(url, {
        // Where the vault key came from, as a word (`keyDeliveryHeaders`), never the key: the
        // control plane checks that the key it delivers is the one this engine runs on.
        headers: { 'x-instance-secret': secret, ...keyDeliveryHeaders() },
        signal: AbortSignal.timeout(SYNC_TIMEOUT_MS),
      });
      if (res.ok) {
        // Parse-tolerant: only `allowed`, `balance_cents` and `spend_gate` are
        // dereferenced — the contract type documents the full emitted shape.
        const raw: unknown = await res.json();
        const data = raw as UsageStatusResponse;
        // Read off the raw body, so only a boolean speaks; absent is no statement (F7).
        opts.onExactHeld?.(readExactHeld(raw));
        allowed = data.allowed === true; // as in flush(): only the boolean `true` allows
        // /status states the hold on every answer: anything but `true` is no hold.
        overrunHold = readOverrunHold(raw) === true;
        balanceGated = data.spend_gate === 'balance';
        lastSyncedAtMs = Date.now();
        // Whether the control plane FUNDS this instance's LLM spend (a pooled
        // key). Only a CP-funded instance's provider failure is the CP's account
        // to alert on; a BYOK/hosted instance (`spend_gate: 'unfunded'`) runs on
        // the tenant's own key, so its billing failure is the tenant's problem and
        // must NOT raise a pooled-provider incident. Gates reportProviderIncident.
        cpFunded = data.spend_gate === 'balance' || data.spend_gate === 'none';
        // Re-anchor the mirror off the AUTHORITATIVE /status balance (flush's
        // balance is unreliable — an all-skipped/dedup batch returns 0). The
        // mirror is that balance minus the two LOCAL in-flight buckets the CP
        // response cannot yet reflect: Σ(pending, not yet flushed) and the current
        // in-flight flush batch (spliced out, not yet acked, FD1). Always a FULL
        // recompute, never a bare overwrite (else those double-count) and never a
        // running increment (so a /status straddling a concurrent flush's debit —
        // re-anchoring high by up to one batch — is absorbed by the next CP debit
        // rather than stacking).
        //
        // Decision order is load-bearing: the gate statement first, then a
        // numeric balance, then keep.
        if (data.spend_gate === 'none') {
          // The CP states this account is funded but not balance-gated (a comp:
          // its balance is a real, often negative, number — anchoring on it
          // would be the refusal). Clear: once anchored the mirror only goes
          // DOWN, and this re-anchor is the only thing that can lift it.
          mirror = undefined;
        } else if (typeof data.balance_cents === 'number') {
          mirror = data.balance_cents - sumReportCents(pending) - inflightCents;
        }
        // The pot is stated on every answer that has one: no statement means no call is
        // admitted on it, until an answer states it again.
        const potLeft = readSetupPotRemaining(raw);
        potMirror = potLeft === null || potRouteDown ? undefined : potLeft - potPendingCents() - inflightPotCents;
        // Anything else keeps the current mirror, exactly as a failed sync does:
        // `'unfunded'`, an absent or unrecognised token (`'NONE'`, `'none '` —
        // strict equality is what makes that true), and a bare `null`. The
        // null case reverses #1102, which cleared on it: a null says only that
        // the CP has nothing to report, not that the account is ungated, and a
        // `JSON.stringify(NaN)` emits exactly that null. Keeping the mirror is
        // bounded and a restart clears it; clearing it was unbounded.
        return allowed;
      }
    } catch {
      // Sync failed — keep current state. The staleness check in
      // onBeforeRun will deny new runs if this persists past the threshold.
    }
    return false;
  }

  /** The mirror term: the local balance is unknown or not spent. */
  function mirrorAdmits(): boolean {
    return mirror === undefined || mirror > 0;
  }

  /** Σ live reservations. */
  function reservedCents(): number {
    let sum = 0;
    for (const cents of reservations.values()) sum += cents;
    return sum;
  }

  /**
   * Admission while the control plane asks for runs only within the balance. Free is the
   * mirror minus what admitted runs have set aside. A run (no `maxCostCents` in its
   * context) takes ALL of it and is bounded to it, so a second run is refused until the
   * first gives it back. A call with a stated worst case takes that much, if it fits. An
   * unknown mirror admits nothing.
   */
  function admitWithinBalance(context: RunContext): RunAdmission {
    if (mirror === undefined) throw new RunAdmissionRefusedError(text().exhausted);
    const available = mirror - reservedCents();
    const requested = context.maxCostCents;
    if (!(available > 0)) throw new RunAdmissionRefusedError(text().exhausted);
    // A stated worst case that is negative, NaN or not a number cannot be held to: refused.
    if (requested !== undefined && !(typeof requested === 'number' && requested >= 0)) {
      throw new RunAdmissionRefusedError(text().exhausted);
    }
    const cents = requested === undefined ? available : requested;
    if (!(cents <= available)) throw new RunAdmissionRefusedError(text().exhausted);
    const id = nextReservationId++;
    reservations.set(id, cents);
    return { maxCostCents: cents, release: () => { reservations.delete(id); } };
  }

  /**
   * Admission of a call lynox pays for. Only the pot counts: neither `allowed`, the balance
   * mirror nor the hold, which are the customer's money. The call must state its worst case,
   * and that much must be left of the pot after what calls admitted before it and not yet
   * reported hold. A call that costs more than it stated can still take the pot below zero;
   * the control plane books it all, and the pot then shows less than nothing until it is
   * raised or the month turns.
   */
  function admitOnPot(runId: string, context: RunContext): RunAdmission {
    const now = Date.now();
    for (const [id, r] of potReservations) if (now - r.atMs > POT_RESERVATION_TTL_MS) potReservations.delete(id);
    for (const [id, atMs] of potBound) {
      if (now - atMs <= POT_BINDING_TTL_MS) break; // admitted in order: the rest are younger
      retirePotBinding(id);
    }
    let reserved = 0;
    for (const r of potReservations.values()) reserved += r.cents;
    const available = potMirror === undefined ? undefined : potMirror - reserved;
    const requested = context.maxCostCents;
    if (context.pot !== 'setup' || available === undefined || !(available > 0) || !runId
      || !(typeof requested === 'number' && requested > 0 && requested <= available)) {
      throw new Error(SETUP_POT_REFUSED);
    }
    potReservations.set(runId, { cents: requested, atMs: now });
    potBound.delete(runId); // so the map's order stays the order of admission
    potBound.set(runId, now);
    potExpired.delete(runId);
    if (potBound.size > POT_BOUND_CAP) {
      const oldest = potBound.keys().next().value; // FIFO evict, as seenRunIds
      if (oldest !== undefined) retirePotBinding(oldest);
    }
    // Called when a later hook refuses the call: it never runs, so it holds nothing. A call
    // that is admitted keeps its hold until it reports (the gate does not release a pot call).
    return {
      release: () => {
        potReservations.delete(runId);
        potBound.delete(runId);
      },
    };
  }

  /** Queue a pot call's cost on the pot's own queue, with its own sub-cent carry. */
  function reportOnPot(runId: string, costUsd: number, context: RunContext): void {
    potMicroCentsCarry += Math.round(costUsd * 100_000);
    const costCents = Math.floor(potMicroCentsCarry / 1000);
    if (costCents <= 0) return;
    potMicroCentsCarry -= costCents * 1000;
    potPending.push({
      report: {
        run_id: runId,
        model: context.modelTier,
        cost_cents: costCents,
        ...(context.runGroupId !== undefined && context.runGroupId !== runId
          ? { run_group_id: context.runGroupId }
          : {}),
      },
      atMs: Date.now(),
    });
    if (potMirror !== undefined) potMirror -= costCents;
    trimPotPending();
    if (potPending.length >= FLUSH_BATCH_SIZE) void flushPot();
  }

  /** Has the cached `allowed` state grown stale (CP unreachable too long)? */
  function isStale(): boolean {
    // Pre-first-sync state — lastSyncedAtMs===0 — is treated as stale,
    // so even with `allowed=true` (e.g. test injection) we still gate on
    // a real sync having happened.
    if (lastSyncedAtMs === 0) return true;
    return Date.now() - lastSyncedAtMs > staleThresholdMs;
  }

  // ── Provider-incident reporting ────────────────
  // A provider billing/quota stop (a suspended or credit-exhausted pooled account)
  // is a full outage for every tenant on that provider, and it surfaces only as a
  // per-request error the CP never sees. Report it so the CP can alert the operator
  // naming the provider — but ONLY for a CP-funded instance (see below).
  const lastIncidentAtMsByHost = new Map<string, number>();

  function reportProviderIncident(failure: ProviderBillingFailure): void {
    // SOURCE-SIDE gate, not a reliance on the CP filtering it: only a CP-funded
    // instance's provider failure is the CP's account to alert on. A BYOK/hosted
    // instance runs on the tenant's own key, so its 402/credit-balance is the
    // tenant's problem — and a tenant who controls their endpoint could otherwise
    // forge an incident with an arbitrary host/status.
    if (!cpFunded) return;

    const host = failure.providerHost || 'unknown';
    const now = Date.now();
    const last = lastIncidentAtMsByHost.get(host);
    if (last !== undefined && now - last < PROVIDER_INCIDENT_COALESCE_MS) return;
    lastIncidentAtMsByHost.set(host, now);
    // Bound the map (host is normally a single pooled provider; the cap only stops
    // a host-cycling proxy from growing it). FIFO evict, like seenRunIds.
    if (lastIncidentAtMsByHost.size > INCIDENT_HOSTS_CAP) {
      const oldest = lastIncidentAtMsByHost.keys().next().value;
      if (oldest !== undefined) lastIncidentAtMsByHost.delete(oldest);
    }

    const url = `${controlPlaneUrl}/internal/usage/${instanceId}/incident`;
    const body: ProviderIncidentRequest = {
      kind: 'provider_billing',
      provider_host: host,
      status: failure.status,
    };
    // Fire-and-forget and NEVER requeued: unlike a usage report, an incident is
    // not money owed — it is a liveness signal that repeats on the next failing
    // run. On a FAILED post (network error OR a non-2xx from the CP) clear the
    // coalesce stamp so the next failing run retries immediately instead of waiting
    // out the window; on success the stamp holds for the window. Its failure must
    // never surface into the caller's run-failure path.
    void fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-instance-secret': secret },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(FLUSH_TIMEOUT_MS),
    })
      .then((res) => { if (!res.ok) lastIncidentAtMsByHost.delete(host); })
      .catch(() => { lastIncidentAtMsByHost.delete(host); });
  }

  // ── Escalation notice ────────────────
  // An escalation whose push reached nobody: tell the CP, which may mail the owner from a lynox
  // sender (fixed text, nothing from the run). Every CP-provisioned instance, whatever its tier:
  // the hook is installed only where the CP set LYNOX_BILLING_TIER, so self-host never posts.
  const lastEscalationNoticeAtMs = new Map<EscalationNoticeKind, number>();

  function reportEscalation(delivery: DeliverySummary, kind: EscalationNoticeKind): void {
    if (delivery === 'delivered') return;
    const now = Date.now();
    const last = lastEscalationNoticeAtMs.get(kind);
    if (last !== undefined && now - last < ESCALATION_NOTICE_COALESCE_MS) return;
    // The stamp holds whether or not the POST lands. Unlike the incident report, a failed notice
    // is not retried at once: a CP without the route, or a slow one, would otherwise get a POST
    // for every escalation. The next one after the window tries again.
    lastEscalationNoticeAtMs.set(kind, now);
    const body: EscalationNoticeRequest = { kind };
    void fetch(`${controlPlaneUrl}/internal/usage/${instanceId}/escalation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-instance-secret': secret },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(FLUSH_TIMEOUT_MS),
    })
      // A refusal is said in the log: a control plane that predates a kind answers it with 400,
      // and then the owner gets no mail at all. Nothing else tells anyone.
      .then((res) => {
        if (!res.ok) process.stderr.write(`[lynox] escalation notice (${kind}) refused by the control plane: HTTP ${res.status}\n`);
      })
      .catch(() => { /* a liveness signal, not money owed: the next escalation tries again */ });
  }

  return {
    fundsPot(pot: CostPot): boolean {
      // lynox pays for the pot wherever it funds the instance's model spend: the last status
      // answer said so (`balance` or `none`). On an own-key instance the call is the
      // customer's money. Whether anything is left is the admission's question, not this one:
      // a funded instance's pot call never falls back onto the customer's balance.
      return pot === 'setup' && cpFunded;
    },

    onEscalationReported(delivery: DeliverySummary, kind: EscalationNoticeKind) {
      reportEscalation(delivery, kind);
    },

    async onInit() {
      await syncStatus();
      process.stderr.write(
        `[lynox] Managed hook initialized: allowed=${allowed}, instance=${instanceId}, flushInterval=${flushIntervalMs}ms, staleThreshold=${staleThresholdMs}ms, resyncInterval=${resyncIntervalMs}ms\n`,
      );
      // run-group-starter: started at boot, before any run; it sends reports, it reports no spend.
      flushTimer = setInterval(() => { void flush(); void flushPot(); }, flushIntervalMs);
      // Heartbeat re-sync on a fixed cadence that is always shorter than the
      // staleness threshold (resyncIntervalMs targets staleThreshold/2). This
      // is UNCONDITIONAL on purpose: an IDLE tenant produces no usage reports,
      // so flush() early-returns and never refreshes lastSyncedAtMs — leaving
      // syncStatus() as the only thing that resets the staleness clock. The
      // previous `if (!allowed || isStale())` guard meant the clock was only
      // reset AFTER it had already gone stale, so a perfectly healthy idle
      // tenant oscillated fresh->stale->resync every staleThreshold and any
      // run that landed in the stale window was wrongly fail-closed with
      // "control plane unreachable". A proactive heartbeat keeps the cached
      // state fresh, still picks up credit-pack purchases, and still recovers
      // a denied/failed-boot state once the CP is reachable again. The
      // fail-closed contract is intact: if the CP is genuinely unreachable,
      // the heartbeats fail, lastSyncedAtMs freezes, and isStale() denies new
      // runs after the threshold.
      resyncTimer = setInterval(() => { void syncStatus(); }, resyncIntervalMs);
    },

    async onBeforeRun(runId: string, context: RunContext): Promise<void | RunAdmission> {
      // Admit predicate: three terms CONJOINED over one snapshot, `isStale()` FIRST as
      // the fail-closed staleness backstop. The mirror is a THIRD condition
      // ANDed after the existing two — it can only REFUSE more, never admit what
      // `!isStale() && allowed` already refuses.
      if (isStale()) {
        throw new Error(text().unreachable);
      }
      if (context.pot !== undefined) return admitOnPot(runId, context);
      if (allowed && mirrorAdmits()) return overrunHold && balanceGated ? admitWithinBalance(context) : undefined;
      // Refused on the cached state, which can be minutes old: a credit pack bought since
      // then shows up only at the next heartbeat. Force ONE coalesced authoritative resync —
      // flush pending THEN /status, so `/status` is the LAST writer of `allowed` (a bare
      // /status could read a degenerate flush-written state) — and decide again on
      // what that resync leaves. The `allowed` term is the answer of THIS /status, taken
      // from its return value: never a flush-written `allowed`, a sync that failed, or a
      // non-boolean. A read /status is fresh by construction, so the staleness term holds.
      // The resync writes through the existing flush/syncStatus paths only, so the state it
      // leaves is one a heartbeat landing at this moment would have left; the mirror still
      // only refuses more than `allowed` does.
      const now = Date.now();
      if (now - lastForcedResyncAtMs >= REFUSE_RESYNC_COALESCE_MS) {
        lastForcedResyncAtMs = now;
        await flush();
        if ((await syncStatus()) && mirrorAdmits()) return overrunHold && balanceGated ? admitWithinBalance(context) : undefined;
      }
      throw new Error(text().exhausted);
    },

    onAfterRun(runId: string, costUsd: number, context: RunContext) {
      // A provider billing/quota stop is reported BEFORE the cost skip below: a
      // billing failure spent 0 tokens, so gating this on cost would drop exactly
      // the signal that matters. Independent of the usage-report path.
      if (context.failure?.kind === 'provider_billing') {
        reportProviderIncident(context.failure);
      }

      // The call's report gives back what its admission held on the pot, whatever it cost.
      const onPot = runId !== '' && potBound.has(runId);
      const potLapsed = !onPot && runId !== '' && potExpired.has(runId);
      if (onPot) potReservations.delete(runId);

      if (!Number.isFinite(costUsd) || costUsd <= 0) return; // Skip zero/negative/NaN

      // Idempotency: a re-fire of the same run (the failed-run double-fire window)
      // must not accumulate the cost twice. Match the CP's per-run_id dedup here,
      // since a sub-cent fire emits no report for the CP to dedup on. Only a
      // non-empty id is dedupable; without one, fall through and bill normally.
      if (runId) {
        if (seenRunIds.has(runId)) return;
        seenRunIds.add(runId);
        if (seenRunIds.size > SEEN_RUN_IDS_CAP) {
          const oldest = seenRunIds.values().next().value; // FIFO evict
          if (oldest !== undefined) seenRunIds.delete(oldest);
        }
      }

      if (onPot) {
        // Taken now: the binding goes once the report is in. Calls that never report (failed,
        // cost nothing) age out after POT_BINDING_TTL_MS, so the FIFO cap meets them first; a
        // late report of one is still kept off the balance (potExpired).
        potBound.delete(runId);
        reportOnPot(runId, costUsd, context);
        return;
      }
      if (potLapsed) {
        // Admitted on the pot, but reporting after its binding lapsed: lynox's cost, never the
        // customer's, whatever the report says.
        potExpired.delete(runId);
        reportPotDrop([{ run_id: runId, model: context.modelTier, cost_cents: Math.round(costUsd * 100) }], 'pot-binding-expired');
        return;
      }
      if (context.pot !== undefined) {
        // Booked on neither side, so counted and reported like any other pot drop.
        reportPotDrop([{ run_id: runId, model: context.modelTier, cost_cents: Math.round(costUsd * 100) }], 'pot-named-without-admission');
        return;
      }

      // Exact whole-cent billing with a carried sub-cent remainder. The old
      // `Math.max(1, Math.round(costUsd * 100))` floored EVERY run to at least
      // 1 cent, so a $0.001 run was billed 1c (a 10x overcharge) — and per-helper
      // debits multiplied it (five $0.002 helper runs → 5c billed for $0.01 of
      // real spend). Accumulate this run's cost in micro-cents, debit only the
      // whole cents that have built up, and carry the fraction forward.
      microCentsCarry += Math.round(costUsd * 100_000);
      const costCents = Math.floor(microCentsCarry / 1000);
      if (costCents <= 0) return; // Still sub-cent — carry it to the next run.
      microCentsCarry -= costCents * 1000;

      pending.push({
        run_id: runId,
        model: context.modelTier,
        cost_cents: costCents,
        // Taken now, when the run reports, not when the batch is flushed later from a timer.
        // Omitted when it is the run's own id: that is what an absent field already means.
        ...(context.runGroupId !== undefined && context.runGroupId !== runId
          ? { run_group_id: context.runGroupId }
          : {}),
      });
      // Move the mirror in lockstep with what the CP will debit: decrement by the
      // SAME whole-cent costCents just queued (not the sub-cent `microCentsCarry`
      // remainder), placed AFTER the `seenRunIds` dedup guard above so a failed-run
      // double-fire cannot double-decrement. No-op until the first /status anchor.
      if (mirror !== undefined) mirror -= costCents;

      // Drop oldest if over capacity — report each dropped report as un-debited.
      while (pending.length > MAX_PENDING) {
        const evicted = pending.shift();
        if (evicted) reportDrop([evicted], 'overflow-evict');
      }

      if (pending.length >= FLUSH_BATCH_SIZE) {
        void flush();
      }
    },

    async onShutdown() {
      if (flushTimer) clearInterval(flushTimer);
      if (resyncTimer) clearInterval(resyncTimer);
      const deadline = Date.now() + SHUTDOWN_FLUSH_BUDGET_MS;
      let attempts = 0;
      // Runs still finishing can start a flush of their own at any point in here,
      // so each round looks again: a flush sending is waited for (on failure it
      // puts its batch back into `pending`), otherwise one more attempt, each cut
      // to what is left of the budget.
      // run-group-starter: ends at the budget, inside the shutdown; it reports no spend.
      for (;;) {
        const left = deadline - Date.now();
        if (left <= 0) break;
        // The pot's queue is flushed in the same rounds, to its own route.
        const running = inFlight ?? potInFlight;
        if (running) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          // run-group-starter: a timer that ends this wait at the budget; it reports no spend.
          await Promise.race([
            running.done.catch(() => { /* counted below if its batch is back in `pending` */ }),
            new Promise<void>(r => { timer = setTimeout(r, left); }),
          ]);
          clearTimeout(timer);
          continue;
        }
        if ((pending.length === 0 && potPending.length === 0) || attempts === 3) break;
        attempts++;
        await Promise.all([flush(Math.min(FLUSH_TIMEOUT_MS, left)), flushPot(Math.min(FLUSH_TIMEOUT_MS, left))]);
        if ((pending.length > 0 || potPending.length > 0) && attempts < 3 && deadline - Date.now() > SHUTDOWN_RETRY_PAUSE_MS) {
          // run-group-starter: the 1 s pause between attempts; it reports no spend.
          await new Promise(r => setTimeout(r, SHUTDOWN_RETRY_PAUSE_MS));
        }
      }
      // Counted in the same tick, with no await between the two: a batch still
      // sending can only land back in `pending` after both counts.
      const unsettled = inFlight;
      if (unsettled) {
        // Still sending when the budget ran out. Whether the control plane got it
        // is unknown; it is counted as lost, so a drop is never silent, even if it
        // was debited after all.
        reportDrop(unsettled.batch, 'shutdown-unflushed');
      }
      if (pending.length > 0) {
        // Reports that survived all retries at shutdown are lost — report them.
        reportDrop(pending.splice(0), 'shutdown-unflushed');
      }
      const unsettledPot = potInFlight;
      if (unsettledPot) reportPotDrop(unsettledPot.batch.map((p) => p.report), 'shutdown-unflushed');
      if (potPending.length > 0) reportPotDrop(potPending.splice(0).map((p) => p.report), 'shutdown-unflushed');
    },
  };
}
