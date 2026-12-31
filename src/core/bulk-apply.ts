/**
 * The write half of a bulk run (PRD bulk-changes-reversible §3.4/§3.5): the worker
 * effects `bulk_apply` and `bulk_undo`. Deterministic, no model run — the trigger that
 * starts them is armed only by the approval route (`BulkLedger.approve`/`resume`).
 *
 * One loop, both effects: an undo is its own run whose targets expect the state the
 * source wrote and write the source's before-image back (see `BulkLedger.planUndo`).
 *
 * Per target: claim (one conditional UPDATE), read the target's current state, and write
 * only when it still holds the state the run expects. Anything else is a conflict and
 * is shown, never overwritten. A target that already holds the planned state counts as
 * applied — the loop that wrote it died before recording it.
 */
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import type { DataStore } from './data-store.js';
import type { BulkWriteEffect } from '../types/index.js';
import type { AttachedConnection } from './bulk-connection.js';
import { coercePlainColumnValue, SYSTEM_COLUMNS } from './data-store.js';
import {
  BULK_CLAIM_HEARTBEAT_MS, BULK_HALT_REASONS, BULK_TARGET_BUDGET_MS, bulkFailureLimit, bulkWriteCap, externalHostOf, recreatedGrants, sameValue,
  type ActualImage, type ApplyTarget, type BeforeImage, type BulkFenced, type BulkHaltReason, type BulkLease, type BulkLedger, type BulkRunForApply,
  type BulkTargetError,
} from './bulk-ledger.js';
import { BULK_MAX_TARGET_BYTES, BulkForeignFile, BulkLinkOnTheWay, bulkKeyRel, dataStoreColumns, heldWorkspace, readBulkKey, resolveBulkFilePath } from './bulk-plan.js';
import { processUmask } from './workspace-rel.js';
import { shopifySavedForm } from './shopify-saved-form.js';
import { canonicalHtml, withinReadingBounds } from './html-tree.js';
import { BULK_NOTICES, type BulkAtomicCause, type BulkNotices } from './bulk-notices.js';
import { shopifyConsentBlock, shopifyProductWriteAccess, translationWriteAccess } from './bulk-shopify.js';
import { isShopifyStoreHostName } from './shopify-graphql.js';
import { normalizeHostForMatch } from './shopify-host.js';
import { sidecarReplaceMode, sidecarWriteModes } from './workspace-write-modes.js';
import { statEntry, unlinkAt, WorkspaceAccessError, writeFileAt } from './workspace-fd.js';
import type { StampAccess } from './containment.js';

export type BulkEffect = BulkWriteEffect;

/**
 * How the loop reaches a target system. `read` returns the target's current state;
 * `path_changed` when the key no longer names the same confined target, `foreign` when
 * it exists as something the run cannot compare (not a text file, too large). `fields`
 * are the fields the run writes, for a system that compares over them (an external
 * target); a local writer reads the whole target. `write` produces `after` — removing
 * the target when `after` is absent — and returns a short ENGINE-authored result, or
 * that result with what the target held right after ({@link ActualImage}).
 */
export interface TargetWriter {
  /** The target may hold something other than what was sent (an external host
   *  normalises). A write reports what it read back through its return value; this flag
   *  makes a target found already holding the planned state record what it holds, too. */
  readonly readsBack?: boolean | undefined;
  /** The writer calls `write`'s `onSend` right before its request leaves, so a write stopped
   *  before that (a refused credential, a blocked host) does not count as sent. A writer
   *  without it is taken to have sent whenever `write` is called. Such a writer also calls
   *  `onRefused` once for a send the host refused (or that never left), right after its
   *  answer; every other send that is not a success counts as one without a clear answer,
   *  and the target is not sent to again. */
  readonly reportsSend?: boolean | undefined;
  /** A writer whose requests carry a stored credential (an external host): start noting the
   *  connections of what it sends from now on (`ExternalClient.track`). A local writer has none. */
  readonly track?: (() => () => AttachedConnection | null) | undefined;
  /** `titleNow`: the product title the same read answered, for a form the store saves in its
   *  own way ({@link shopifySavedForm}); null where the answer holds none. Never part of the image. */
  read(key: string, fields: readonly string[] | null): Promise<(BeforeImage & { readonly titleNow?: string | null }) | 'path_changed' | 'foreign'>;
  /** `hostAddedMarkup`: the read-back holds markup the write never sent (PRD shopify-preset
   *  §21.2 item 6). The target is written all the same — the value is in the store — and is
   *  recorded with its mark; the run then halts. `hostRewrote`: the host stored the value otherwise
   *  than sent, within what the run may write — counted on the target, not halted.
   *  `grants`: the stamp a data-store row is written with (`_source_grants`); null or absent is
   *  unknown. A writer with no such stamp ignores it. */
  write(key: string, after: BeforeImage, onSend?: () => void, onRefused?: () => void, grants?: readonly string[] | null): Promise<string | { result: string; actual: ActualImage; hostAddedMarkup?: true; hostRewrote?: true }>;
}

/**
 * Thrown by a writer when nothing past this target would be sent any differently — the
 * credential cannot be attached, the host refused it, the policy blocks the host. The run
 * halts with the reason instead of collecting a failure per target.
 */
export class BulkWriterHalt extends Error {
  constructor(readonly reason: BulkHaltReason) {
    super(reason);
    this.name = 'BulkWriterHalt';
  }
}

/**
 * Thrown by a writer that met the owner's stop while it waited between two requests of one target
 * (a rate limit's pause): it sends nothing more to that target. Where it reaches the loop, the
 * request before the pause was refused or never left, so the target is given back unwritten, not
 * failed, and the run ends on the stop as it does between targets. In the pause before a
 * read-back the write has landed: the writer keeps the target written, as on a failed read-back.
 */
export class BulkWriterStopped extends Error {
  constructor() {
    super('stopped');
    this.name = 'BulkWriterStopped';
  }
}

/** Thrown at a send by a loop whose claim on the target another loop holds now: nothing is sent. */
class BulkClaimLost extends Error {
  constructor() {
    super('claim lost');
    this.name = 'BulkClaimLost';
  }
}

/** Thrown by a writer for a target that answered with a redirect. */
export class BulkRedirectError extends Error {
  constructor() {
    super('redirect');
    this.name = 'BulkRedirectError';
  }
}

/** Thrown by a writer for a target the host refused with a 403 after a write of the same pass
 *  was accepted: the access may write, so the refusal is about this target. It fails the target,
 *  which counts toward the run's failure rules like any other. */
export class BulkForbiddenError extends Error {
  constructor() {
    super('forbidden');
    this.name = 'BulkForbiddenError';
  }
}

/**
 * Thrown by a writer whose host refused a write because the target is no longer what the run
 * read: a value someone else changed since, or a type that no longer fits it. The host wrote
 * nothing, so the target is a conflict, as one found changed before the send is.
 */
export class BulkWriteConflict extends Error {
  constructor() {
    super('conflict');
    this.name = 'BulkWriteConflict';
  }
}

/**
 * Thrown by a writer for a target whose request would carry what looks like a secret. It
 * belongs to the target, not the run: the same target fails the same way on every attempt,
 * so a halt at it would come back on every resume. As a failed target it counts toward the
 * run's failure rules like any other, and a resume does not retry it.
 */
export class BulkSecretError extends Error {
  constructor() {
    super('secret');
    this.name = 'BulkSecretError';
  }
}

/** The fields a target's write names, when its after-state is an object. */
function fieldsOf(t: ApplyTarget): readonly string[] | null {
  const v = t.after.absent ? null : t.after.value;
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v) : null;
}

export interface BulkEffectOutcome {
  /** `pending`: targets are left that another loop holds — try again shortly.
   *  `stopped`: the owner stopped the run between two targets. A non-atomic run is halted
   *  where it stood (a resume carries on, an undo takes back what was written); an atomic
   *  one was rolled back, as on a failed target.
   *  `displaced`: this loop lost its run lease to a loop of another engine process, which
   *  carries the run on. This one recorded nothing further, and its trigger is not booked:
   *  the run's end is the other loop's to give. */
  status: 'done' | 'halted' | 'refused' | 'aborted' | 'pending' | 'stopped' | 'displaced';
  /** Set on a `halted` run that stopped where its approval told it to — its approved maximum
   *  — with no failed write in this pass. The run did what was asked and waits for the owner,
   *  so the trigger records it as `halted`, not as a failure. Every other halt leaves it unset:
   *  a failure halt, an unreachable host, the time budget, a cap reached with a failed write
   *  in this pass, and the probe's cap over a wider approval. A failure from an earlier pass
   *  was announced at that pass's halt; the run's summary still counts it. */
  planned?: true;
  /** The halt reason this pass recorded, set with the sentence it says wherever the pass halts the
   *  run, its own sentence included: the run's end is told from it, not from the row, which a
   *  resume or a purge may have changed since (`bulkHaltForReaders`). */
  haltReason?: string;
  /** Engine-authored, counts only. Recorded as the trigger's run result. */
  summary: string;
  /** Set where the push says the same shorter than `summary`, so that it fits the web-push cut;
   *  the run result keeps `summary`, the way included. */
  pushSummary?: string;
}

/** A run left `pending` is tried again after this. */
export const BULK_RETRY_DELAY_MS = 30_000;
/** Floor of a run's time budget, whatever its size. */
const MIN_RUN_BUDGET_MS = 60_000;
/** Halt thresholds (PRD §3.4): whichever comes first — this many failures in a row, or more
 *  than {@link bulkFailureLimit} in the pass. */
const HALT_CONSECUTIVE = 3;

/** Two images equal: both absent, or values equal — the run's HTML fields under `htmlEqual` ({@link sameValue}). */
function sameImage(a: BeforeImage, b: BeforeImage, htmlFields: readonly string[] = []): boolean {
  if (a.absent || b.absent) return a.absent === b.absent;
  return sameValue(a.value, b.value, htmlFields);
}

/**
 * A read holding what the store would have saved of a planned image ({@link shopifySavedForm}),
 * with the title the read answered where the plan sets none. The read is taken as it is. A read
 * without that title leaves the planned `seo_title` as it is: unknown is not equal.
 */
function sameInSavedForm(cur: BeforeImage & { readonly titleNow?: string | null }, planned: BeforeImage, htmlFields: readonly string[] = []): boolean {
  if (cur.absent || planned.absent) return false;
  const titleNow = cur.titleNow ?? null;
  return sameValue(cur.value, shopifySavedForm(planned.value, titleNow), htmlFields);
}

/**
 * The first HTML field of a target's after-state that would leave in other bytes than the
 * canonical form the markup check read (1130), or null. A field equal to its before-image's value
 * is the store's own and is not asked: the check skips it, and the ledger keeps it byte for byte.
 */
export function rawHtmlField(t: Pick<ApplyTarget, 'after' | 'expected'>, fields: readonly string[]): string | null {
  if (fields.length === 0 || t.after.absent) return null;
  const after = t.after.value;
  if (typeof after !== 'object' || after === null || Array.isArray(after)) return null;
  const was = !t.expected.absent && typeof t.expected.value === 'object' && t.expected.value !== null ? t.expected.value as Record<string, unknown> : {};
  for (const f of fields) {
    const v = (after as Record<string, unknown>)[f];
    // A value beyond the reading bounds is not parsed: it counts as not canonical.
    if (typeof v === 'string' && v !== was[f] && (!withinReadingBounds(v) || canonicalHtml(v) !== v)) return f;
  }
  return null;
}

function summarize(ledger: BulkLedger, runId: string, lead: string, say: BulkNotices = BULK_NOTICES.en): string {
  const s = ledger.getStatus(runId);
  if (!s) return lead;
  return `${lead} ${say.applyCounts(s)}`;
}

export interface BulkEffectDeps {
  ledger: BulkLedger;
  /** The writer for the run's target system, or null when it is not available. */
  writerFor: (run: BulkRunForApply) => TargetWriter | null;
  now?: () => number;
  /** How often a loop renews the claim on the target it writes ({@link BULK_CLAIM_HEARTBEAT_MS}).
   *  Set by tests only. */
  claimHeartbeatMs?: number;
  /** A stop given in this process whose mark the ledger refused: read beside the mark. */
  stopMarkFailed?: () => boolean;
  /**
   * Who the stop the run ends on came from: the owner (their stop, or their config turning bulk
   * runs off), or the lynox team (`operator`: the control plane turned bulk runs off for a pool
   * instance). Only the stored reason differs; the run ends the same way. The owner without one.
   */
  stopCause?: 'owner' | 'operator' | undefined;
  /**
   * The run lease this loop works under: the trigger it executes and its holder id. Every record
   * the loop makes holds it in the same statement, and a loop that lost it ends as `displaced`
   * at once. Without one (a caller outside the worker), the records are not fenced.
   */
  lease?: BulkLease | undefined;
  /**
   * The actor trail of this call of the run, or null for a run that writes none (PRD
   * customer-granted-operator-access §3.9). Required, so no caller leaves it out by accident:
   * the engine builds one for an external run a delegated session planned, and passes null
   * for every other.
   */
  trailFor: (run: BulkRunForApply) => BulkRunTrail | null;
  /** The sentences of the outcome's summary, in the instance's notice language; English without. */
  notices?: BulkNotices | undefined;
  /**
   * The grant of the Shopify connection a store host maps to (`OAuthGrantRecord`), read on every
   * call of a Shopify run: which customer text it was confirmed under decides which fields the run
   * may write (`shopifyConsentBlock`). Without it, or for a host no single connection maps to, no
   * grant is known, and the run writes only what a connection confirmed under no text may.
   */
  shopifyGrantOf?: ((host: string) => unknown) | undefined;
}

/**
 * The trail of one call of a run: a row before the call reads or writes anything, and one when
 * it ends, with how many targets it wrote. A run that is resumed, or waits for targets another
 * loop holds, is written in several calls, and each has its pair, all with the run's id.
 */
export interface BulkRunTrail {
  /** Writes the row before the call. Throws when it cannot be written: the call then sends nothing. */
  begin(): void;
  /**
   * Writes the row after the call. Never throws: a row before stands alone if this one fails.
   * The counts are `null` when the ledger could not be read for them, which is not "none".
   */
  end(outcome: BulkEffectOutcome['status'] | 'error', written: number | null, failed: number | null, planned: boolean): void;
}

/**
 * Run the effect for one bulk run. Refuses unless the run is approved or writing, not
 * halted, inside its approval window, and still matching the checksum approved.
 */
export async function runBulkEffect(runId: string, effect: BulkEffect, deps: BulkEffectDeps): Promise<BulkEffectOutcome> {
  // Set once the row before the call is written; every way out of the call then writes the
  // row after it, a thrown error included.
  let opened: { trail: BulkRunTrail; applied: number; failed: number } | null = null;
  let outcome: BulkEffectOutcome | undefined;
  try {
    outcome = await applyRunEffect(runId, effect, deps, (trail, run) => {
      opened = { trail, applied: run.applied, failed: run.failed };
    });
    return outcome;
  } finally {
    const o = opened as { trail: BulkRunTrail; applied: number; failed: number } | null;
    if (o !== null) {
      // The counts are read here, where the ledger may already be failing: a read that throws
      // must neither drop the row nor turn a finished call into an error, and the row then says
      // the counts are unknown rather than zero.
      let after: { applied: number; failed: number } | null;
      try { after = deps.ledger.getRunForApply(runId) ?? null; } catch { after = null; }
      o.trail.end(outcome?.status ?? 'error', after === null ? null : after.applied - o.applied, after === null ? null : after.failed - o.failed, outcome?.planned === true);
    }
  }
}

/** A record's answer with or without a run lease, as one: the unfenced `false` is the record's own miss. */
function asFenced<Miss extends string>(answer: boolean | BulkFenced<Miss>, miss: Miss): BulkFenced<Miss> {
  return answer === false ? miss : answer;
}

/** When a run's approval expires, as a time: one with no expiry, or one that does not read as a
 *  date, has already expired, so neither lets a write through unbounded. */
function expiryOf(expiresAt: string | null): number {
  const at = expiresAt === null ? Number.NaN : Date.parse(expiresAt);
  return Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
}

async function applyRunEffect(
  runId: string, effect: BulkEffect, deps: BulkEffectDeps, opened: (trail: BulkRunTrail, run: BulkRunForApply) => void,
): Promise<BulkEffectOutcome> {
  const { ledger } = deps;
  const say = deps.notices ?? BULK_NOTICES.en;
  const now = deps.now ?? Date.now;
  const heartbeatMs = deps.claimHeartbeatMs ?? BULK_CLAIM_HEARTBEAT_MS;
  const lease = deps.lease ?? null;
  const byOperator = deps.stopCause === 'operator';
  // A refusal read off the run before any record: a loop that lost the lease meanwhile reads
  // what the loop holding it did, so it ends displaced like every record of it would.
  const refusedUnlessDisplaced = (out: BulkEffectOutcome): BulkEffectOutcome =>
    lease !== null && !ledger.holdsLease(lease) ? displaced() : out;
  const run = ledger.getRunForApply(runId);
  if (!run) return refusedUnlessDisplaced({ status: 'refused', summary: say.noRun });
  if ((effect === 'bulk_undo') !== (run.kind === 'undo')) {
    return refusedUnlessDisplaced({ status: 'refused', summary: say.effectMismatch });
  }
  if (run.phase !== 'approved' && run.phase !== 'writing') {
    return refusedUnlessDisplaced({ status: 'refused', summary: summarize(ledger, runId, say.notApproved(run.phase), say) });
  }
  if (run.haltReason !== null) {
    return refusedUnlessDisplaced({ status: 'refused', summary: summarize(ledger, runId, say.haltedResume, say) });
  }
  if (now() > expiryOf(run.expiresAt)) {
    if (ledger.halt(runId, BULK_HALT_REASONS.expired, lease) === 'lease') return displaced();
    return { status: 'refused', haltReason: BULK_HALT_REASONS.expired, summary: summarize(ledger, runId, say.halted('apply', BULK_HALT_REASONS.expired), say) };
  }
  if (run.approvalChecksum === null || ledger.computeChecksum(runId) !== run.approvalChecksum) {
    if (ledger.halt(runId, BULK_HALT_REASONS.checksum, lease) === 'lease') return displaced();
    return { status: 'refused', haltReason: BULK_HALT_REASONS.checksum, summary: summarize(ledger, runId, say.halted('apply', BULK_HALT_REASONS.checksum), say) };
  }
  // A form measured at the approval that an engine update has made unmeasured since: no approval
  // confirmed it (for an undo, neither its own nor its chain's apply run's), so nothing more is sent
  // until the owner confirms it on a resume. Checked on every call, so a run picked up again after
  // a restart is held before it sends anything.
  if (ledger.writeFormUnconfirmed(runId)) {
    if (ledger.halt(runId, BULK_HALT_REASONS.writeFormUnconfirmed, lease) === 'lease') return displaced();
    return { status: 'refused', haltReason: BULK_HALT_REASONS.writeFormUnconfirmed, summary: summarize(ledger, runId, say.halted('apply', BULK_HALT_REASONS.writeFormUnconfirmed), say) };
  }
  // Approved before the store's bulk runs were switched off: it writes no further.
  if (ledger.isWriteSwitchedOff(runId)) {
    if (ledger.halt(runId, BULK_HALT_REASONS.shopifyWriteOff, lease) === 'lease') return displaced();
    return { status: 'refused', haltReason: BULK_HALT_REASONS.shopifyWriteOff, summary: summarize(ledger, runId, say.halted('apply', BULK_HALT_REASONS.shopifyWriteOff), say) };
  }
  // A contained run writes only to the store of its one connection, at the host recorded when it
  // was contained (`runTargetLock`, containment.ts): asked once per pass, before its writer is
  // built, so a run the lock refuses sends nothing, neither a read nor a write. Here too, not only
  // when the run was planned: a run planned before the lock, and an undo, never met that check.
  const lock = ledger.targetLock(runId, run.targetSystem);
  if (lock.kind === 'refused') {
    // A connection being erased halts the run as the erasure itself would: by that name.
    const reason = lock.cause === 'erasing' ? BULK_HALT_REASONS.connectionErasing : BULK_HALT_REASONS.containedTarget;
    if (ledger.halt(runId, reason, lease) === 'lease') return displaced();
    return { status: 'refused', haltReason: reason, summary: summarize(ledger, runId, say.halted('apply', reason), say) };
  }
  const lockedHost = lock.kind === 'held' ? lock.host : null;
  const host = externalHostOf(run.targetSystem);
  // A translation run, or an undo of one, writes only through a connection whose grant and confirmed
  // customer text cover translations (`translationWriteAccess`). Read on every call and before the
  // hold below that lets an undo restore without it: an undo writes translations as much as a run.
  if (ledger.writesTranslations(runId) && translationWriteAccess(host === null ? undefined : deps.shopifyGrantOf?.(host)) !== 'writable') {
    if (ledger.halt(runId, BULK_HALT_REASONS.contract, lease) === 'lease') return displaced();
    return { status: 'refused', haltReason: BULK_HALT_REASONS.contract, summary: summarize(ledger, runId, say.halted('apply', BULK_HALT_REASONS.contract), say) };
  }
  // A run on a store host that is not a Shopify run by its rows (`shopifyApplyOf` null) writes
  // nothing: neither the consent below nor the markup check before sending would read it.
  const apply = ledger.shopifyApplyOf(runId);
  if (apply === null && host !== null && isShopifyStoreHostName(host)) {
    if (ledger.halt(runId, BULK_HALT_REASONS.contract, lease) === 'lease') return displaced();
    return { status: 'refused', haltReason: BULK_HALT_REASONS.contract, summary: summarize(ledger, runId, say.halted('apply', BULK_HALT_REASONS.contract), say) };
  }
  // A value the markup rule now refuses, in a run previewed under an older rule: halted before its
  // writer is built, so nothing of the run is sent, on the first call and on every resume. The
  // rule is never the older one: a run previewed before a stricter rule must not get past it. So
  // also a run whose values were read with the older HTML parser, where no check runs again before
  // its writes, or one of them would leave in bytes the check did not read (`heldUnderOlderParser`).
  if ((apply !== null && apply.markupRuleChanged) || ledger.heldUnderOlderParser(runId)) {
    if (ledger.halt(runId, BULK_HALT_REASONS.markupRuleChanged, lease) === 'lease') return displaced();
    const nothingYet = run.applied === 0 && ledger.sentCount(runId) === 0;
    return {
      status: 'refused',
      summary: summarize(ledger, runId, say.markupRuleChanged(nothingYet), say),
      // The push takes the reason's short form, which fits the web-push cut with the counts (U-516 N1).
      haltReason: BULK_HALT_REASONS.markupRuleChanged, pushSummary: summarize(ledger, runId, say.halted('apply', BULK_HALT_REASONS.markupRuleChanged), say),
    };
  }
  // A translation's text the price rule now refuses, in a run previewed before that rule: halted
  // before its writer is built as the markup rule's change is, with its own cause (`priceRuleChanged`).
  if (apply !== null && apply.priceRuleChanged === true) {
    if (ledger.halt(runId, BULK_HALT_REASONS.priceRuleChanged, lease) === 'lease') return displaced();
    const nothingYet = run.applied === 0 && ledger.sentCount(runId) === 0;
    return {
      status: 'refused',
      summary: summarize(ledger, runId, say.priceRuleChanged(nothingYet), say),
      haltReason: BULK_HALT_REASONS.priceRuleChanged, pushSummary: summarize(ledger, runId, say.halted('apply', BULK_HALT_REASONS.priceRuleChanged), say),
    };
  }
  // A Shopify run that writes a field its connection was not confirmed for writes nothing: halted
  // before its writer is built, on the first call and on every resume. An undo of a run that was not
  // itself an undo restores what that run found and is not held back; an undo of an undo writes the
  // new values again and is held like the run that first wrote them. Further down a chain every undo
  // is held, also one that only restores: held too much, never too little.
  const source = run.kind === 'undo' && run.sourceRunId !== null ? ledger.getRunForApply(run.sourceRunId) : null;
  const restoresOnly = source !== null && source.kind !== 'undo';
  if (!restoresOnly) {
    const grant = host === null ? undefined : deps.shopifyGrantOf?.(host);
    // The product form writes only through a connection that asked for `write_products` and was
    // granted it (`shopifyProductWriteAccess`), read on every call like the grant below. A
    // product's metafields are written under the same scope.
    if (apply !== null && (apply.form === 'shopify_product' || apply.form === 'shopify_product_metafields')) {
      const access = shopifyProductWriteAccess(grant);
      if (access !== 'writable') {
        if (ledger.halt(runId, BULK_HALT_REASONS.productWriteNotAsked, lease) === 'lease') return displaced();
        const nothingYet = run.applied === 0 && ledger.sentCount(runId) === 0;
        return {
          status: 'refused',
          haltReason: BULK_HALT_REASONS.productWriteNotAsked,
          summary: summarize(ledger, runId, say.productWriteNotAsked(access, nothingYet), say),
          pushSummary: summarize(ledger, runId, say.productWriteNotAskedPush(access, nothingYet), say),
        };
      }
    }
    const blocked = apply === null ? [] : shopifyConsentBlock(apply, grant);
    if (blocked.length > 0) {
      if (ledger.halt(runId, BULK_HALT_REASONS.consentOutdated, lease) === 'lease') return displaced();
      const nothingYet = run.applied === 0 && ledger.sentCount(runId) === 0;
      return { status: 'refused', haltReason: BULK_HALT_REASONS.consentOutdated, summary: summarize(ledger, runId, say.consentOutdated(blocked, nothingYet), say) };
    }
  }
  // A writer that cannot be built for a reason of its own (a data-store run that may not write to its
  // collection, `bulkWriterFor`) halts the run with it, before anything is read.
  let writer: TargetWriter | null;
  try {
    writer = deps.writerFor(run);
  } catch (err: unknown) {
    if (!(err instanceof BulkWriterHalt)) throw err;
    if (ledger.halt(runId, err.reason, lease) === 'lease') return displaced();
    return { status: 'refused', haltReason: err.reason, summary: summarize(ledger, runId, say.halted('apply', err.reason), say) };
  }
  if (!writer) {
    if (ledger.halt(runId, BULK_HALT_REASONS.unavailable, lease) === 'lease') return displaced();
    return { status: 'refused', haltReason: BULK_HALT_REASONS.unavailable, summary: summarize(ledger, runId, say.halted('apply', BULK_HALT_REASONS.unavailable), say) };
  }
  // A run stopped before its first write (the owner's stop, or bulk runs switched off while it
  // waited for its first tick) sends nothing to the host: it is halted here, before its row is
  // written, so the log shows no attempt that never reached the host. It stays `approved`, as a run
  // halted by any check above does. Only an `approved` run: it has written nothing, so nothing to
  // roll back, and as a rule no row yet (a call that lost its lease or failed between its row and
  // the phase change below leaves one, which then stays its last). A run already `writing` has a
  // row from an earlier call, and its stop goes on to the row and the loop, which end it as before,
  // so the log shows how it ended.
  if (run.phase === 'approved' && stopRequested()) return haltStopped();
  // Before anything of this call is read or written: a run whose row cannot be written does
  // not run.
  const trail = deps.trailFor(run);
  if (trail !== null) {
    try {
      trail.begin();
    } catch {
      if (ledger.halt(runId, BULK_HALT_REASONS.runUnrecorded, lease) === 'lease') return displaced();
      return { status: 'halted', haltReason: BULK_HALT_REASONS.runUnrecorded, summary: summarize(ledger, runId, say.halted('apply', BULK_HALT_REASONS.runUnrecorded), say) };
    }
    opened(trail, run);
  }
  if (ledger.setPhase(runId, ['approved'], 'writing', null, lease) === 'lease') return displaced();

  const writingTotal = ledger.countWriting(runId);
  // Compared under `htmlEqual` where a value is HTML: a store re-serialises a description.
  const htmlFields = ledger.comparedAsHtml(runId);
  // Compared also in the form the store saves a value in, on a Shopify product run only.
  const savedForm = ledger.comparedInSavedForm(runId);
  // Sent only in the canonical bytes the markup check read (1130), a Shopify run's and any other
  // run's alike. Not an undo: it restores a before-image, the store's own bytes.
  const sentCanonical = run.kind === 'undo' ? [] : ledger.htmlFieldsOf(runId);
  const pending = ledger.listPending(runId);
  const budgetEnd = now() + Math.max(MIN_RUN_BUDGET_MS, pending.length * BULK_TARGET_BUDGET_MS);
  let consecutive = 0;
  // A target passed over because the maximum is reached: the run then ends halted on it.
  let cappedOut = false;
  // …and the cap was the probe's, not the approval's: the halt names the probe.
  let cappedByProbe = false;
  // The approval and every resume check the probe, but a run approved wide under an earlier
  // rule, or whose probe stopped holding since, would still be written wide: the effect checks
  // it again and writes one target at most without a probe that holds.
  const probeCap = ledger.probeHoldsFor(runId) ? null : 1;

  for (const seq of pending) {
    // Let other work (and another loop on the same ledger) in between targets.
    await yieldToLoop();
    const current = ledger.getRunForApply(runId);
    // Another loop on the same ledger closed the run: nothing is left for this one. Read, not
    // written, so the lease is asked here: a loop that lost it reports neither end, which is the
    // other loop's to report.
    if (current?.phase === 'done') return readEnd({ status: 'done', summary: summarize(ledger, runId, say.applyDone, say) });
    if (!current || current.phase !== 'writing' || current.haltReason !== null) {
      return readEnd({ status: 'halted', summary: summarize(ledger, runId, say.otherLoop, say) });
    }
    // The owner's stop lands HERE, between targets and never inside a write: a target whose
    // write is under way when the stop arrives is finished and recorded first, so the ledger
    // names every target the host received and an undo or a resume works from it. An atomic
    // run must not stop half written, so it rolls back as it does on a failed target. The stop
    // is the mark in the ledger, which every way of stopping writes ({@link BulkLedger.requestStop}),
    // so a loop in another process reads it too, and a resumed run is not stopped again.
    if (stopRequested()) return endStopped();
    // The approval bounds how many different targets receive the verb, not how many writes
    // landed: a failed write may have reached its target. A retry of a target that already
    // had the verb sends it to no new one, so it is not refused here — and a target never sent
    // to is passed over rather than stopped in front of, so a later retry still runs.
    const cap = bulkWriteCap(current.maxTargets, probeCap === null);
    if (cap !== null && ledger.sentCount(runId) >= cap && !ledger.wasSent(runId, seq)) {
      cappedOut = true;
      if (probeCap !== null && (current.maxTargets === null || current.maxTargets > probeCap)) cappedByProbe = true;
      continue;
    }
    // The approval's expiry bounds the pass as well as its own budget: a pass that begins shortly
    // before it (a late or re-fired trigger) sends to no further target once it has passed, and
    // the halt names the expiry rather than the time budget, so the owner reads why. Read off the
    // run as it is now: a resume during the pass renews the approval, and the pass goes on under it.
    const expiry = expiryOf(current.expiresAt);
    if (now() > Math.min(budgetEnd, expiry)) {
      // An atomic run must not stop half written: out of time, it rolls back instead. One that
      // has written nothing is not half written — a rollback would only end it for good, so it
      // halts like any run and can be resumed (as `endStopped` does for the owner's stop).
      if (run.atomic && ledger.listAppliedDesc(runId).length > 0) return rollBack(ledger, writer, run, now, say, 'time', lease);
      const outOfTime = expiry < budgetEnd ? BULK_HALT_REASONS.expired : BULK_HALT_REASONS.timeBudget;
      if (ledger.halt(runId, outOfTime, lease) === 'lease') return displaced();
      return { status: 'halted', haltReason: outOfTime, summary: summarize(ledger, runId, say.halted('apply', outOfTime), say) };
    }
    const claimedAt = now();
    const claimed = asFenced(ledger.claimTarget(runId, seq, claimedAt, lease), 'claim');
    if (claimed === 'lease') return displaced();
    if (claimed !== true) continue;
    const target = ledger.loadTarget(runId, seq);
    if (!target) continue;

    // The connections of every request this target's write sends, its reads included: one
    // connection and grant per target, since a re-consent can land between two targets.
    const carried = writer.track?.() ?? null;
    // The claim this loop holds, renewed on a heartbeat while the target's requests and waits run,
    // and at each send: a live loop keeps it however long they take. `since` is the time of the
    // last renewal, which every record of this target is fenced on. `displaced`: the renewal or a
    // send found the run lease gone, which ends the loop once the write returns.
    const held = { since: claimedAt, lost: false, displaced: false };
    // run-group-starter: renews this one target's claim until its write returns (cleared in the
    // `finally` below, whichever way it ends); it writes only `claimed_at` and reports no spend.
    const beat = setInterval(() => {
      try {
        const at = now();
        const renewed = asFenced(ledger.renewClaim(runId, seq, held.since, at, lease), 'claim');
        if (renewed === true) held.since = at;
        else {
          held.lost = true;
          if (renewed === 'lease') held.displaced = true;
        }
      } catch {
        // A missed beat (the store busy) is not a lost claim: the next one renews it.
      }
    }, heartbeatMs);
    let outcome: Awaited<ReturnType<typeof writeOne>>;
    try {
      outcome = await writeOne(writer, target, carried, held);
    } finally {
      clearInterval(beat);
    }
    // Another loop may hold the target now (`lost`): it records what happens there, and this one
    // records nothing on it. A halt this loop met still halts the run — a writer's halt holds for
    // every target, and markup a host added is the run's to stop on — but never over an end the
    // other loop already gave the run. Otherwise this loop goes on to the next target, where the
    // checks between targets (the owner's stop among them) apply as on any other.
    const lost = outcome.kind === 'lost' || held.lost;
    // `taken`: this loop found the target taken, at the write or at its fenced record.
    // When the other loop already ended or halted the run, this loop reports that, not its own reason.
    const haltRun = (reason: BulkHaltReason, taken: boolean): BulkEffectOutcome => {
      if (taken) {
        const halted = asFenced(ledger.haltIfWriting(runId, reason, lease), 'ended');
        if (halted === 'lease') return displaced();
        if (halted !== true) return { status: 'halted', summary: summarize(ledger, runId, say.otherLoop, say) };
      }
      if (!taken && ledger.halt(runId, reason, lease) === 'lease') return displaced();
      return { status: 'halted', haltReason: reason, summary: summarize(ledger, runId, say.halted('apply', reason), say) };
    };
    // The run lease went while the write ran: the loop that holds it now carries the run on, and
    // this one records nothing more, on this target or any other.
    if (held.displaced) return displaced();
    if (outcome.kind === 'lost') continue;
    const via = carried?.() ?? null;
    if (outcome.kind === 'halt') {
      // The target is released unwritten, while it is still this loop's; a resume takes it again.
      // A write the host refused with a 403 marks its target instead: the halt's sentence points at
      // it, and the refused send was answered, so it failed. A resume clears the mark and tries it again.
      const released = lost ? 'claim' : asFenced(outcome.reason === BULK_HALT_REASONS.forbiddenWrite
        ? ledger.recordFailed(runId, seq, 'forbidden', via, held.since, lease)
        : ledger.releaseClaim(runId, seq, held.since, lease), 'claim');
      if (released === 'lease') return displaced();
      return haltRun(outcome.reason, released !== true);
    }
    if (outcome.kind === 'stopped') {
      // Stopped in a pause: given back unwritten while it is still this loop's, as on a halt, so
      // a resume takes it again; then the run ends on the stop as it does between two targets.
      // A target another loop took in the pause is that loop's: this one goes on, and the checks
      // before the next target read what the run is now before ending it on the stop. Where no
      // target follows, the end after the loop decides, as for a stop during a lost last write.
      const released = lost ? 'claim' : asFenced(ledger.releaseClaim(runId, seq, held.since, lease), 'claim');
      if (released === 'lease') return displaced();
      if (released !== true) continue;
      return endStopped();
    }
    if (outcome.kind === 'applied') {
      const recorded = asFenced(ledger.recordApplied(run, seq, outcome.result, now(), outcome.actual, via, outcome.hostAddedMarkup === true, outcome.hostRewrote === true, held.since, lease), 'claim');
      if (recorded === 'lease') return displaced();
      // Recorded with its mark first where this loop still holds the target, so a halt that
      // another loop's reason overwrites still leaves it marked: the mark is the truth, not
      // `halt_reason`. Where the other loop holds it, that loop records what it finds there, or
      // gives it back unrecorded on a halt of its own, and a resume reads it again.
      if (outcome.hostAddedMarkup === true) return haltRun(BULK_HALT_REASONS.markupAddedByShop, lost || recorded !== true);
      if (recorded !== true) continue;
      consecutive = 0;
      continue;
    }
    if (lost) continue;
    const failedRecorded = asFenced(ledger.recordFailed(runId, seq, outcome.kind, via, held.since, lease), 'claim');
    if (failedRecorded === 'lease') return displaced();
    if (failedRecorded !== true) continue;
    // No new attempt, so no failure: the send that left it unclear was counted, halted the
    // run, or belonged to a loop that died. Counting it on every pass would halt a small run
    // at the same target on every resume. It neither extends nor breaks a run of failures.
    // Only an external writer gives it, and an external run is never atomic.
    if (outcome.kind === 'sent_unknown') continue;
    if (run.atomic) return rollBack(ledger, writer, run, now, say, 'failed', lease);
    if (outcome.kind === 'conflict') {
      // A conflict is not a failure, and it breaks a run of failures.
      consecutive = 0;
      continue;
    }
    consecutive++;
    const failed = ledger.getRunForApply(runId)?.failed ?? 0;
    if (consecutive >= HALT_CONSECUTIVE) {
      if (ledger.halt(runId, BULK_HALT_REASONS.consecutiveFailures, lease) === 'lease') return displaced();
      return { status: 'halted', haltReason: BULK_HALT_REASONS.consecutiveFailures, summary: summarize(ledger, runId, say.halted('apply', BULK_HALT_REASONS.consecutiveFailures), say) };
    }
    if (failed > bulkFailureLimit(writingTotal)) {
      if (ledger.halt(runId, BULK_HALT_REASONS.failureRate, lease) === 'lease') return displaced();
      return { status: 'halted', haltReason: BULK_HALT_REASONS.failureRate, summary: summarize(ledger, runId, say.halted('apply', BULK_HALT_REASONS.failureRate), say) };
    }
  }

  if (ledger.listPending(runId).length > 0) {
    // Another loop may have written or failed the rest: with no target left to write, the
    // run is finished, not stopped at its maximum.
    if (cappedOut) {
      const reason = cappedByProbe ? BULK_HALT_REASONS.probeRequired : BULK_HALT_REASONS.maxTargets;
      if (ledger.halt(runId, reason, lease) === 'lease') return displaced();
      // Planned only when the bound is the approval's own and nothing in this pass failed (a
      // resume sets the count back; an earlier pass's failure was announced then). The
      // cap counts targets SENT, so a failed write uses up a slot: a run whose writes failed
      // under the failure thresholds still ends here, and it is a failure the owner must see.
      // The probe's cap over a wider approval (its probe stopped holding since) is not the
      // approval's bound either: something changed underneath the run.
      const planned = !cappedByProbe && (ledger.getRunForApply(runId)?.failed ?? 0) === 0;
      return { status: 'halted', ...(planned ? { planned: true as const } : {}), haltReason: reason, summary: summarize(ledger, runId, say.halted('apply', reason), say) };
    }
    // The stop that came during the loop's last write, with the rest held by another loop:
    // no pass between targets is left to read it, and `pending` would re-arm the trigger and
    // write on behind the owner's stop.
    //
    // ⚠ "Another loop" is a DEAD one here, which is what makes the atomic rollback below safe:
    // a run has one trigger, and its lease (`TriggerStore.claimLease`, renewed by the run's
    // heartbeat) admits one live loop at a time, so the claim this loop passed over belongs to
    // a loop whose lease lapsed. A live loop writing the same atomic run would race the
    // rollback's read of what was applied — that takes two processes on one engine.db.
    if (stopRequested()) return endStopped();
    return { status: 'pending', summary: summarize(ledger, runId, say.otherLoopHolds, say) };
  }
  if (ledger.finish(run, lease) === 'lease') return displaced();
  return { status: 'done', summary: summarize(ledger, runId, say.applyDone, say) };

  /** The end of a loop that lost its run lease: it says nothing of the run, which the loop that
   *  holds the lease now carries on. */
  function displaced(): BulkEffectOutcome {
    return { status: 'displaced', summary: say.otherLoop };
  }

  /** An end this loop READ off the run (another loop ended or halted it): reported only while
   *  this loop still holds its run lease; a loop that lost it is displaced instead. */
  function readEnd(end: BulkEffectOutcome): BulkEffectOutcome {
    return lease === null || ledger.holdsLease(lease) ? end : displaced();
  }

  /** The owner's stop: the mark in the ledger, or a stop given here whose mark the ledger refused. */
  function stopRequested(): boolean {
    return ledger.isStopRequested(runId) || deps.stopMarkFailed?.() === true;
  }

  /** End the run on the owner's stop: an atomic run with a recorded write rolls back, any other
   *  is halted. An atomic run with no recorded write gives the rollback nothing to take back
   *  (it reads the same record): rolling it back would only end it for good, so it is halted and
   *  can be resumed like any other. A write a dead loop sent but did not record is found again
   *  on that resume, as planned, and counted then. */
  async function endStopped(): Promise<BulkEffectOutcome> {
    if (run!.atomic && ledger.listAppliedDesc(runId).length > 0) {
      const rolled = await rollBack(ledger, writer!, run!, now, say, byOperator ? 'operator' : 'stopped', lease);
      if (rolled.status === 'displaced') return rolled;
      return { ...rolled, status: 'stopped' };
    }
    return haltStopped();
  }

  /** Halt the run on the owner's stop without a rollback: it can be resumed like any other. A stop
   *  that came from the lynox team turning bulk runs off is stored under its own reason. */
  function haltStopped(): BulkEffectOutcome {
    const reason = byOperator ? BULK_HALT_REASONS.bulkRunsOff : BULK_HALT_REASONS.stoppedByOwner;
    if (ledger.halt(runId, reason, lease) === 'lease') return displaced();
    return { status: 'stopped', haltReason: reason, summary: summarize(ledger, runId, say.halted('apply', reason), say) };
  }

  /** One claimed target: what to record for it. */
  async function writeOne(
    w: TargetWriter, t: ApplyTarget, carried: (() => AttachedConnection | null) | null,
    /** This loop's claim on the target: renewed at each send, and lost once another loop holds it. */
    held: { since: number; lost: boolean; displaced: boolean },
  ): Promise<{ kind: 'applied'; result: string; actual: ActualImage | null; hostAddedMarkup?: true; hostRewrote?: true } | { kind: BulkTargetError } | { kind: 'halt'; reason: BulkHaltReason } | { kind: 'stopped' } | { kind: 'lost' }> {
    let localSent = false;
    // Belt to the pass's lock: a key that names a host names the locked one, compared in memory.
    if (lockedHost !== null && keyLeavesHost(t.key, lockedHost)) return { kind: 'halt', reason: BULK_HALT_REASONS.containedTarget };
    try {
      const cur = await w.read(t.key, fieldsOf(t));
      if (cur === 'path_changed') return { kind: 'path_changed' };
      if (cur !== 'foreign' && (sameImage(cur, t.after, htmlFields) || (savedForm && sameInSavedForm(cur, t.after, htmlFields)))) {
        // Found as planned: a send of this run may have written it (one still unclear, or on a
        // local run a writer that threw after its write), or someone else set the value; the run
        // sends nothing to it, and the ledger tells the two apart ({@link
        // BulkLedger.recordApplied}, `found_unsent`). What is there is
        // also what an undo must expect.
        // Found only under the HTML comparison is not counted as a rewrite: the comparison explains
        // the store's form of the planned description, as for a read-back.
        return {
          kind: 'applied', result: 'already',
          // The digests a metafield read answered go along: an undo writes against them.
          actual: w.readsBack === true && !cur.absent ? (cur.digests === undefined ? { value: cur.value, estimated: false } : { value: cur.value, estimated: false, digests: cur.digests }) : null,
        };
      }
      if (cur === 'foreign' || !sameImage(cur, t.expected, htmlFields)) return { kind: 'conflict' };
      // The belt of 1130: an HTML field leaves in the canonical bytes the check read, which the
      // ledger stores (`canonicalAfterOf`). Raw bytes here (a row stored before that) may carry a
      // tag the check never saw, so nothing is sent and the run halts, as a Shopify write the
      // mint leaves out does.
      if (rawHtmlField(t, sentCanonical) !== null) return { kind: 'halt', reason: BULK_HALT_REASONS.contract };
      // Still as expected, but an earlier send reached it without a clear answer: that write
      // may land later or not be visible yet, and sending it again could carry the change out
      // twice. A local writer's outcome is always known.
      if (w.reportsSend === true && ledger.hasUnknownSend(runId, t.seq)) return { kind: 'sent_unknown' };
      // Marked as it leaves, with the connection it leaves under: a loop that dies before the
      // target is recorded still left a row saying whose credential reached the host.
      // Each send first renews this loop's claim, a retry after a 429 included: a loop that lost
      // it to another sends nothing, whatever it read before.
      let openSends = 0;
      const sent = (): void => {
        const at = now();
        const marked = held.lost ? 'claim' : asFenced(ledger.markSent(runId, t.seq, carried?.() ?? null, { since: held.since, now: at }, lease), 'claim');
        if (marked !== true) {
          held.lost = true;
          if (marked === 'lease') held.displaced = true;
          throw new BulkClaimLost();
        }
        held.since = at;
        openSends++;
      };
      // Only a send this pass marked: a request refused before it left (a blocked address, a
      // mail target) was never counted, and booking it would take back another loop's send —
      // one that may have landed, which the count of open sends must keep.
      const refused = (): void => {
        if (openSends === 0) return;
        openSends--;
        ledger.markRefused(runId, t.seq, lease);
      };
      if (w.reportsSend !== true) { sent(); localSent = true; }
      // The run's stamp, or the one an undo target writes back (`ApplyTarget.writeGrants`).
      const out = await w.write(t.key, t.after, sent, refused, t.writeGrants !== undefined ? t.writeGrants : run!.plannerGrants);
      if (typeof out === 'string') return { kind: 'applied', result: out, actual: null };
      return {
        kind: 'applied', result: out.result, actual: out.actual,
        ...(out.hostAddedMarkup === true ? { hostAddedMarkup: true as const } : {}),
        ...(out.hostRewrote === true ? { hostRewrote: true as const } : {}),
      };
    } catch (err: unknown) {
      // A local writer that throws has answered: its outcome is known, so its send is booked as
      // answered, as an external writer's refusal is (`onRefused`). Only the send of this pass,
      // never one a loop that died left before it. No count reads a local run's open sends today;
      // this keeps the column true for whatever reads it next.
      if (localSent) ledger.markRefused(runId, t.seq, lease);
      if (err instanceof BulkClaimLost) return { kind: 'lost' };
      if (err instanceof BulkWriterHalt) return { kind: 'halt', reason: err.reason };
      if (err instanceof BulkWriterStopped) return { kind: 'stopped' };
      if (err instanceof BulkRedirectError) return { kind: 'redirect' };
      if (err instanceof BulkForbiddenError) return { kind: 'forbidden' };
      if (err instanceof BulkSecretError) return { kind: 'secret' };
      if (err instanceof BulkWriteConflict) return { kind: 'conflict' };
      return { kind: 'write_failed' };
    }
  }
}

/**
 * An atomic run hit a target it could not write, was stopped, or ran out of time: take back
 * every target it wrote, newest first, each only while it still holds what the run wrote, and
 * end the run `aborted`. A target left as it is keeps no `undone_at`, which is how the owner's
 * view finds it. Local only — an external target has no transaction to lean on (PRD §3.4).
 */
async function rollBack(
  ledger: BulkLedger, writer: TargetWriter, run: BulkRunForApply, now: () => number, say: BulkNotices,
  cause: BulkAtomicCause = 'failed',
  /** The loop's run lease: a rollback record that finds it gone ends the rollback as `displaced`. */
  lease: BulkLease | null = null,
): Promise<BulkEffectOutcome> {
  const displaced: BulkEffectOutcome = { status: 'displaced', summary: say.otherLoop };
  let complete = true;
  // A target a dead loop sent to and never recorded is taken back too: its write may hold there,
  // and a rollback that skipped it would call itself complete over a target the run changed.
  const targets = [
    ...ledger.listAppliedDesc(run.id).map((t) => ({ t, recorded: true })),
    ...ledger.listSentUnrecordedDesc(run.id).map((t) => ({ t, recorded: false })),
  ].sort((a, b) => b.t.seq - a.t.seq);
  for (const { t, recorded } of targets) {
    try {
      // Local only (an external run is never atomic), so there are no fields to project on.
      const cur = await writer.read(t.key, null);
      // Still as before the run: the unrecorded send never landed, and there is nothing to take back.
      if (!recorded && cur !== 'path_changed' && cur !== 'foreign' && sameImage(cur, t.expected)) {
        if (ledger.recordUnrecordedSettled(run.id, t.seq, now(), lease) === 'lease') return displaced;
        continue;
      }
      // Left as it is, and unmarked: the owner's view marks it as one to check by hand.
      if (cur === 'path_changed' || cur === 'foreign' || !sameImage(cur, t.after)) { complete = false; continue; }
      // A loop that lost its lease restores nothing more: the holder may have written the target since.
      if (lease !== null && !ledger.holdsLease(lease)) return displaced;
      // Taken back with the stamp the row held before the run wrote it. A row the run deleted is
      // re-created, and its recorded stamp may be older than the row it removed: `unknown` beside
      // it (`recreatedGrants`).
      let restored = true;
      try {
        await writer.write(t.key, t.expected, undefined, undefined, t.change === 'delete' ? recreatedGrants(t.beforeGrants) : t.beforeGrants);
      } catch {
        // A writer can land the write and throw after it, as forwards: read again, and book the
        // target taken back where it holds its value from before the run; otherwise it stays one
        // to check by hand.
        const again = await writer.read(t.key, null);
        restored = again !== 'path_changed' && again !== 'foreign' && sameImage(again, t.expected);
      }
      if (!restored) { complete = false; continue; }
      const booked = recorded ? ledger.recordRolledBack(run, t.seq, now(), lease) : ledger.recordUnrecordedSettled(run.id, t.seq, now(), lease);
      if (booked === 'lease') return displaced;
    } catch {
      complete = false;
    }
  }
  // The reason names the cause: a stopped or timed-out run that read "could not be written"
  // would tell the owner a target failed when none did.
  const reason = cause === 'operator'
    ? (complete ? BULK_HALT_REASONS.atomicOffRolledBack : BULK_HALT_REASONS.atomicOffRollbackIncomplete)
    : cause === 'stopped'
    ? (complete ? BULK_HALT_REASONS.atomicStoppedRolledBack : BULK_HALT_REASONS.atomicStoppedRollbackIncomplete)
    : cause === 'time'
      ? (complete ? BULK_HALT_REASONS.atomicTimeRolledBack : BULK_HALT_REASONS.atomicTimeRollbackIncomplete)
      : (complete ? BULK_HALT_REASONS.atomicRolledBack : BULK_HALT_REASONS.atomicRollbackIncomplete);
  if (ledger.setPhase(run.id, ['writing'], 'aborted', reason, lease) === 'lease') return displaced;
  return { status: 'aborted', summary: summarize(ledger, run.id, say.atomicEnded(cause, complete, run.kind === 'undo'), say) };
}

// ── Target systems ────────────────────────────────────────────────────────────

/**
 * Workspace files. The key is the file's real path as planned; it is resolved again at
 * write time, and a key that no longer resolves to itself (a directory on the way
 * became a symlink, the file left the area) is `path_changed`. Reads refuse a symlink
 * at the leaf; writes go to a fresh temp file beside the target (O_EXCL|O_NOFOLLOW) and
 * are renamed over it, so a crash mid-write leaves the old content, never half of it,
 * and a symlink planted at the leaf is replaced rather than followed.
 */
export function workspaceWriter(
  /** The confinement resolver of the by-name writer. Injected so a test can stand in for the
   *  moment a path is swapped between this check and the file operation after it — a race no
   *  static setup reproduces, and the only case the leaf guards below exist for. Without it, and
   *  with isolation, the writer is {@link anchoredWorkspaceWriter}, which has no such check. */
  resolve?: (target: string) => string | null,
): TargetWriter {
  if (resolve === undefined && heldWorkspace() !== null) return anchoredWorkspaceWriter();
  return workspaceWriterByName(resolve ?? resolveBulkFilePath);
}

/** {@link workspaceWriter} without isolation: by the confined real path, checked before each step. */
function workspaceWriterByName(resolve: (target: string) => string | null): TargetWriter {
  const confined = (key: string): boolean => resolve(key) === key;
  return {
    async read(key) {
      if (!confined(key)) return 'path_changed';
      let fh;
      try {
        fh = await open(key, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return { absent: true };
        if (code === 'ELOOP') return 'foreign';
        throw err;
      }
      try {
        const st = await fh.stat();
        if (!st.isFile() || st.size > BULK_MAX_TARGET_BYTES) return 'foreign';
        const buf = Buffer.alloc(st.size);
        if (st.size > 0) await fh.read(buf, 0, st.size, 0);
        const value = buf.toString('utf-8');
        if (!Buffer.from(value, 'utf-8').equals(buf)) return 'foreign';
        return { absent: false, value };
      } finally {
        await fh.close();
      }
    },
    async write(key, after) {
      // Checked again right before touching the path: the read's check is a step back.
      if (!confined(key)) throw new Error('path changed');
      if (after.absent) {
        const st = await lstat(key);
        if (!st.isFile()) throw new Error('not a regular file');
        await unlink(key);
        return 'deleted';
      }
      if (typeof after.value !== 'string') throw new Error('not text');
      const dir = dirname(key);
      await mkdir(dir, { recursive: true });
      // mkdir may have created directories the plan did not see; the key must still
      // resolve to itself through them.
      if (!confined(key)) throw new Error('path changed');
      let mode: number | undefined;
      try {
        const st = await lstat(key);
        // Something other than a file at the leaf (a link planted since the read) is not
        // what the run planned for — and a link's mode would be copied onto the new file.
        if (!st.isFile()) throw new Error('not a regular file');
        mode = st.mode & 0o7777;
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        mode = undefined;
      }
      const temp = join(dir, `.${basename(key)}.lynox-bulk-${randomUUID()}`);
      const fh = await open(temp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, mode ?? 0o666);
      try {
        await fh.writeFile(after.value, 'utf-8');
        if (mode !== undefined) await fh.chmod(mode);
        await fh.datasync();
      } catch (err: unknown) {
        await fh.close();
        await unlink(temp).catch(() => {});
        throw err;
      }
      await fh.close();
      try {
        await rename(temp, key);
      } catch (err: unknown) {
        await unlink(temp).catch(() => {});
        throw err;
      }
      return mode === undefined ? 'created' : 'written';
    },
  };
}

/**
 * Workspace files with isolation: every read and write goes through the context workspace's open
 * directory, one component at a time with O_NOFOLLOW, never by name. The key is the file's path
 * relative to the workspace ({@link bulkKeyRel} maps a run's absolute key into it). A
 * link on the way or at the file, or a non-directory on the way, is `path_changed`; a non-file, a
 * file with a second name or one that is not text is `foreign`. Writes are atomic as before: a
 * temp file beside the target, renamed over it. A write refuses anything but a file at the leaf.
 */
export function anchoredWorkspaceWriter(): TargetWriter {
  const relOf = (key: string): { anchor: Parameters<typeof statEntry>[0]; rel: string } | null => {
    const base = heldWorkspace();
    if (base === null) throw new Error('the workspace is not set');
    const rel = bulkKeyRel(key, base.ws);
    return rel === null ? null : { anchor: base.anchor, rel };
  };
  return {
    async read(key) {
      const at = relOf(key);
      if (at === null) return 'path_changed';
      let image: ReturnType<typeof readBulkKey>;
      try {
        image = readBulkKey(key, BULK_MAX_TARGET_BYTES);
      } catch (err: unknown) {
        // A link on the way or at the file was not there when the run was planned (it would have
        // been refused then): the path changed.
        if (err instanceof BulkLinkOnTheWay) return 'path_changed';
        if (err instanceof WorkspaceAccessError) {
          if (err.code === 'SYMLINK' || err.code === 'NOT_DIR') return 'path_changed';
          if (err.code === 'NOT_FILE') return 'foreign';
        }
        if (err instanceof BulkForeignFile) return 'foreign';
        throw err;
      }
      if (image === 'too_large' || image === 'not_text') return 'foreign';
      return image;
    },
    async write(key, after) {
      const at = relOf(key);
      if (at === null) throw new Error('path changed');
      let st: ReturnType<typeof statEntry>;
      try {
        st = statEntry(at.anchor, at.rel);
      } catch (err: unknown) {
        // A missing directory on the way: writeFileAt makes it.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        st = null;
      }
      if (after.absent) {
        if (st === null) throw new Error('not found');
        if (st.type !== 'file') throw new Error('not a regular file');
        unlinkAt(at.anchor, at.rel);
        return 'deleted';
      }
      if (typeof after.value !== 'string') throw new Error('not text');
      // Something other than a file at the leaf (a link planted since the read) is not what the
      // run planned for — and a link's mode would be copied onto the new file.
      if (st !== null && st.type !== 'file') throw new Error('not a regular file');
      const sidecar = sidecarWriteModes();
      const umask = sidecar === null ? processUmask() : 0;
      writeFileAt(at.anchor, at.rel, after.value, sidecar !== null ? {
        // In sidecar mode the shell's pool keeps group read and write on what the run replaced
        // (a pool file written under umask 022 is 0644), and a new file takes the layout's mode.
        fileMode: st !== null ? sidecarReplaceMode(st.mode) : sidecar.fileMode,
        dirMode: sidecar.dirMode,
        group: sidecar.group,
      } : {
        // The new file is the engine's: setuid and setgid are not carried over, as the kernel drops
        // them on a write to the file in place.
        fileMode: st !== null ? st.mode & ~0o6000 : 0o666 & ~umask,
        dirMode: 0o777 & ~umask,
      });
      return st === null ? 'created' : 'written';
    },
  };
}

/**
 * Rows of one data-store collection, addressed by its single-column unique key. Rows are
 * read raw (subject cells as stored ids, like the before-images) and written whole with
 * {@link DataStore.putRowVerbatim}, which does not re-resolve subject cells. `untrusted` marks
 * every write as written from outside content (`_written_untrusted`); `markCreated` marks every
 * write that creates a row. `collectionId` is the collection the run was planned on: before every
 * read and every write the name must still hold it, so a collection removed and created again
 * during a pass halts the run before a row of it is read or written.
 */
export function dataStoreWriter(store: DataStore, collection: string, untrusted: boolean, markCreated: boolean, collectionId: string): TargetWriter | null {
  const info = store.getCollectionInfo(collection, BULK_APPLY_WRITER);
  if (!info || !info.uniqueKey || info.uniqueKey.length !== 1) return null;
  const keyCol = info.uniqueKey[0]!;
  const keyDef = info.columns.find((c) => c.name === keyCol);
  if (!keyDef) return null;
  const meta = SYSTEM_COLUMNS;
  // The id and the stamp, as at the start of the pass: a table a store chat writes into during the
  // pass keeps its id, but now holds data a store chat read.
  const sameCollection = (): void => {
    const state = dataStoreTargetState(store, collection, collectionId);
    if (state.kind === 'gone') throw new BulkWriterHalt(BULK_HALT_REASONS.unavailable);
    if (state.kind === 'changed') throw new BulkWriterHalt(BULK_HALT_REASONS.targetCollectionChanged);
  };
  const readRow = (key: string): BeforeImage => {
    sameCollection();
    const stored = coercePlainColumnValue(key, keyDef);
    let rows: Record<string, unknown>[];
    try {
      ({ rows } = store.queryRecords({ collection, filter: { [keyCol]: stored }, limit: 2, reader: BULK_APPLY_WRITER }));
    } catch (err: unknown) {
      // The read rule refuses a stamped table to the run, also one a store chat created again since
      // the check: such a refusal is named by what the table is now, not as the target's own failure.
      sameCollection();
      throw err;
    }
    // Again after the read: another process on the same file may have created the collection again
    // between the check and the query. What was read then is dropped, never used.
    sameCollection();
    const row = rows[0];
    if (!row) return { absent: true };
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) if (!meta.has(k)) clean[k] = v;
    return { absent: false, value: clean };
  };
  return {
    async read(key) {
      return readRow(key);
    },
    async write(key, after, _onSend, _onRefused, grants) {
      sameCollection();
      if (after.absent) {
        store.deleteRecords({ collection, filter: { [keyCol]: coercePlainColumnValue(key, keyDef) } }, BULK_APPLY_WRITER);
        return 'deleted';
      }
      const row = after.value;
      if (row === null || typeof row !== 'object' || Array.isArray(row)) throw new Error('not a row');
      // Bulk apply runs in the worker, outside any conversation, so the stamp comes with the
      // write: the run's (`BulkRunForApply.plannerGrants`, the planning conversation's set with
      // its source's), or for an undo the one the row held before its source wrote it — with
      // `unknown` beside it where a row is re-created (`recreatedGrants`). A created row holds
      // exactly the stamp passed; an update keeps what the row already held beside it. Null
      // reads as unknown.
      // The outside-content mark is the run's as well (`BulkRunForApply.plannerUntrusted`); the
      // store keeps a row marked once any write marked it. A row an undo re-creates comes back
      // without the mark it held, which the before-image does not carry (a system column): it is
      // marked, as its grants get `unknown` beside them.
      const marked = untrusted || (markCreated && readRow(key).absent);
      return store.putRowVerbatim(collection, row as Record<string, unknown>, { grants: grants ?? null, runId: null, writtenBy: null, untrusted: marked }, BULK_APPLY_WRITER);
    },
  };
}

/**
 * How a bulk run writes a DataStore table, for the store's rule on stamped tables: in the worker,
 * without a chat, so a stamped table refuses it and a clean one takes it.
 */
const BULK_APPLY_WRITER: StampAccess = { kind: 'headless' };

/**
 * Whether a target's key names a host other than `host`: a key the web parser reads as an http or
 * https address, by its hostname, as the external writer reads it (`new URL`) and the funnel
 * matches a request's host. So a spelling it reads to another host (a backslash, one slash, a
 * leading space) leaves too. Any other key (a Shopify id such as `gid://shopify/Product/1`, a path)
 * names no host and goes to the run's own. A key that starts like a web address and does not parse
 * leaves.
 */
export function keyLeavesHost(key: string, host: string): boolean {
  let url: URL;
  try {
    url = new URL(key);
  } catch {
    return /^\s*https?:/i.test(key);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  return normalizeHostForMatch(url.hostname) !== normalizeHostForMatch(host);
}

/** The writer for a run's target system, or null when it cannot be reached. An external
 *  run's writer comes from `external`, which the worker builds from the engine's stores. */
export function bulkWriterFor(
  run: BulkRunForApply, store: DataStore | null, external: ((run: BulkRunForApply) => TargetWriter | null) | null = null,
): TargetWriter | null {
  if (run.targetSystem.startsWith('http:')) return external ? external(run) : null;
  if (run.targetSystem === 'workspace') return workspaceWriter();
  if (run.targetSystem === 'data_store') {
    if (!store || run.targetCollection === null) return null;
    const target = dataStoreTargetState(store, run.targetCollection, run.targetCollectionId);
    // A collection that is gone, or whose id cannot be read now, has nothing to read: the run halts
    // as unavailable, as before, and may go on once it can be read again.
    if (target.kind === 'gone') return null;
    if (target.kind === 'changed') throw new BulkWriterHalt(BULK_HALT_REASONS.targetCollectionChanged);
    return dataStoreWriter(store, run.targetCollection, run.plannerUntrusted, run.kind === 'undo', target.id);
  }
  return null;
}

/**
 * Whether a data-store run may still read and write its target collection, checked once per
 * pass before anything of the collection is read (the writer, the judge's columns). `gone`: no
 * collection under the name, or its id cannot be read now. `changed`: another id under the name is
 * a collection removed and created again; a stamp (or one that cannot be read) is a store chat's
 * data: a table a store chat created again, or one that held such data when the run was planned.
 * Either way it is not a clean table the run may read. A run planned
 * before the id was kept (`plannedId` null) takes the id the collection holds now: the stamp covers
 * what was created again before this pass, the id what is created again during it.
 */
export function dataStoreTargetState(
  store: DataStore, collection: string, plannedId: string | null,
): { kind: 'ok'; id: string } | { kind: 'gone' } | { kind: 'changed' } {
  // By id, not by `getCollectionInfo`: that answers a reader without a chat about a stamped table as
  // if it were not there (the read rule), and this check has to find that table to name it.
  const now = collectionIdNow(store, collection);
  if (now === undefined) return { kind: 'gone' };
  if ((plannedId !== null && now !== plannedId) || stampOfTarget(store, collection) !== null) return { kind: 'changed' };
  return { kind: 'ok', id: now };
}

/**
 * A judged data-store run's collection as its judge reads it: key column and column types, read only
 * once {@link dataStoreTargetState} found that the run may read it. Null when it is gone or cannot be
 * read (the run halts as unavailable), `'changed'` when the run may not read it (another collection
 * under the name, or a stamped one).
 */
export function dataStoreJudgeColumns(
  store: DataStore, collection: string, plannedId: string | null,
): ReturnType<typeof dataStoreColumns> | 'changed' | null {
  let targetId: string;
  try {
    const target = dataStoreTargetState(store, collection, plannedId);
    if (target.kind === 'gone') return null;
    if (target.kind === 'changed') return 'changed';
    targetId = target.id;
  } catch {
    return null;
  }
  let cols: ReturnType<typeof dataStoreColumns> | undefined;
  try {
    // The run reads without a chat: a stamped target is refused by the read rule here, and the check
    // after the read finds its stamp.
    cols = dataStoreColumns(store, collection, BULK_APPLY_WRITER);
  } catch {
    // A read that fails is judged by the table it met: one created again in the meantime (without the
    // key the plan read, say) is a changed table, not an unavailable one.
    cols = undefined;
  }
  try {
    // Again after the read: another process on the same file may have created the collection again
    // between the check and the columns. What was read then is dropped, never used.
    const after = dataStoreTargetState(store, collection, targetId);
    if (after.kind === 'changed') return 'changed';
    if (after.kind === 'gone') return null;
  } catch {
    return null;
  }
  return cols ?? null;
}

/** The id the collection holds now, or undefined when it has none or cannot be read: either way the
 *  run reads nothing of it. */
function collectionIdNow(store: DataStore, collection: string): string | undefined {
  try {
    return store.collectionIdOf(collection);
  } catch {
    return undefined;
  }
}

/** The collection's stamp, `'unreadable'` included, or null for a clean one. */
function stampOfTarget(store: DataStore, collection: string): ReturnType<DataStore['stampOf']> {
  try {
    return store.stampOf(collection);
  } catch {
    return 'unreadable';
  }
}
