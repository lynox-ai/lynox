import { createHash, createHmac, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import BetterSqlite3 from 'better-sqlite3';
import type Database from 'better-sqlite3';
import { accessTokenKey, collectVaultKeys, purgeRecordedTokens, recordedWrites, refreshTokenKey, type ApiAuth, type ApiProfile, type ApiStore, type OAuthGrantRecord, type TokenPurge } from './api-store.js';
import type { Containment } from './containment.js';
import type { ContainmentMirror } from './history-markers.js';
import { ERASURE_DEADLINE_MS, erasureOnDeleteEnabled } from './connection-erasure.js';
import { presetStoreHost } from './oauth-presets.js';
import { runOutsideGroup } from './run-group.js';
import { isProvisionedInstance } from './wire-capture.js';
import type { PromptClosedReason } from './prompt-store.js';
import type { SecretStoreLike } from '../types/index.js';
import { CONTAINED_SUBJECTS_SINK, type ContainedSinkIds, type ContainedSinkRegistry } from './contained-sinks.js';
import type { ContainedSinkOutcome, SinkCoverage } from './thread-erasure.js';
import { bulkTriggerIds } from './store-erasure-sinks.js';
import { approvalsInFlight, containedPlanRows } from './contained-gap-sinks.js';
import { ERASED_PLANS, plansOfErasure, recordErasedPlanIds, recordErasedWorkflowIds } from './erased-plans.js';
import { clearStoreHostRemains, erasedStoreHosts, uncontainedRunsOn } from './store-host-remains.js';
import { isStoreErasureLeftCode, STORE_ERASURE_CONN_LABEL, STORE_ERASURE_DONE_MAX, type StoreErasureDone, type StoreErasureFilesStatus } from '../contract/http.js';

/**
 * The erasure of what one store connection's containers hold, when the owner removes the
 * connection: engine.db's `containment_erasures` (v93), one row per run. This module is its only
 * writer (`containment-erasure.test.ts` scans `src/` for any other).
 *
 * THE MARK. A row whose `released_at` is NULL fences the connection: engine.db's trigger refuses
 * every new `contained` row for it, the credential funnel refuses before it asks the clearance
 * (`mintStorePassFor` step 1b), and no token for it is fetched, refreshed or stored. Only the run
 * itself releases it, once the profile is gone; a failed run keeps it, and no boot clears it.
 *
 * THE ORDER. (0) Preconditions, nothing written: the switch is on, no open run for the
 * connection, and the profile's delete would not have to leave a token behind
 * (`ApiStore.deleteRefusal`). (1) In one IMMEDIATE transaction the mark, and the containers
 * engine.db records for the connection; (1b) after it, history.db's copy of the thread rows. Both
 * are final: the trigger refuses a new engine row, and the copy follows only committed engine rows.
 * No await between (0) and (1): the profile and the unreadable entries cannot change in between.
 * (2) Abort what runs in those containers: the chat turns, a refresh and a connect of the
 * connection. (3) The containers read again; they equal what (1) froze. (4) The contents go through
 * the engine's sinks (`contained-sinks.ts`, `thread-erasure.ts`), from the ids the record holds:
 * the own stores, then one engine.db transaction, then one history.db transaction, then what
 * follows the commits. Each sink's state is in `sinks_json`; a sink that failed stays `pending`
 * and the run stops with its mark set. (4b) Once every sink is done, while the mark stands: every
 * container that held the connection keeps it at the erased host alone (`Containment.scrubStoreHost`),
 * so the shop's address does not outlive the shop's data; a scrub that cannot run stops the run with
 * its mark set. (5) Then the profile is removed with
 * the record of its removal, as it was then (`profile_snapshot`), unless its delete would now have
 * to leave a token behind (the run ends `failed`). (5c) Then, before anything else, what engine.db
 * still says about the shop outside the containers is cleared (`store-host-remains.ts`): the
 * grants' host snapshots, the removal record's label, the shop's destinations in the vault
 * bindings, the bulk runs on exactly its host that no container record holds, its host on kept
 * plans, on workflows and the values of their schedules, the records of workflow grants that name
 * it, and the deliveries that name it. The clearing is one transaction; the idle triggers of those
 * bulk runs go just before it. A pass that cannot run stops the run with its mark set. Then the tokens
 * its exchanges wrote leave the vault, read from that snapshot. (6) The mark is released and the write-ahead logs folded in;
 * the run is `done`.
 *
 * ATTEMPTS. A run that stops short of `done` counts an attempt; the sweep starts the next one.
 * After {@link E6_MAX_ATTEMPTS} the row ends `failed`, naming the step (`failed_step`), and is
 * left alone, its mark still set, until the owner retries it ({@link ContainmentErasure.retry}).
 *
 * ONE RUNNER PER ROW. `begin`, the boot's resume, the sweep and a retry all go through
 * {@link ContainmentErasure.runOnce}, which hands back the run already going. Every phase write
 * only moves forward (`phase_no`).
 */

/** The phases of a run, in order; `phase_no` is the index. */
export const CONTAINMENT_ERASURE_PHASES = [
  'marked', 'aborting', 'enumerated', 'own_done', 'engine_done', 'history_done',
  'profile_removed', 'vault_purged', 'released', 'done',
] as const;
export type ContainmentErasurePhase = typeof CONTAINMENT_ERASURE_PHASES[number];

/** The position of a phase, as `phase_no` stores it. */
export function phaseNo(phase: ContainmentErasurePhase): number {
  return CONTAINMENT_ERASURE_PHASES.indexOf(phase);
}

/** A JSON object, not `null`, not an array: a stored profile is not checked against its type. */
function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/** The fields of `from` named in `keys` that hold a value (`null` counts as none). */
function picked(from: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (from[k] !== undefined && from[k] !== null) out[k] = from[k];
  return out;
}

/**
 * Of a profile's auth, only the type and the vault names a purge reads (`collectVaultKeys`):
 * `vault_keys`, `username_key`, `password_key` and the oauth block's three key names. An auth or
 * oauth block that is `null` or not an object is left out, as the purge reads it (`?.`).
 */
function vaultNamesOf(auth: unknown): ApiAuth | undefined {
  if (!isRecord(auth)) return undefined;
  const oauth = isRecord(auth['oauth']) ? picked(auth['oauth'], ['client_id_key', 'client_secret_key', 'refresh_token_key']) : undefined;
  return {
    ...picked(auth, ['type', 'vault_keys', 'username_key', 'password_key']),
    ...(oauth !== undefined ? { oauth } : {}),
  } as unknown as ApiAuth;
}

/**
 * Of a profile's grant record, only what a purge reads: `written`, the names and fingerprints its
 * exchanges wrote (`recordedWrites`, `writtenNames`), and `connected_by` (`isMandateConnection`).
 * Not the store it was bound to (`bound_shop_host`, `store_binding`, `account`).
 */
function grantWritesOf(grant: unknown): OAuthGrantRecord | undefined {
  if (!isRecord(grant)) return undefined;
  return picked(grant, ['written', 'connected_by']) as unknown as OAuthGrantRecord;
}

/** The step a run standing at `phase` takes next, by the name a `failed` row gives it. */
function stepAt(phase: ContainmentErasurePhase): string {
  if (phaseNo(phase) < phaseNo('enumerated')) return 'enumerate';
  if (phaseNo(phase) < phaseNo('history_done')) return 'reach';
  if (phaseNo(phase) < phaseNo('profile_removed')) return 'profile';
  if (phaseNo(phase) < phaseNo('vault_purged')) return 'vault';
  return 'release';
}

/** How long the run waits on each thing it stops (a chat turn, a refresh, a connect). Proposed, not measured. */
export const ERASURE_WAIT_BOUND_MS = 60_000;

/**
 * How long, from the mark, the run waits for the bulk runs it stopped to let go of their run
 * lease before it deletes their rows anyway: twice the longest lease a bulk effect holds (a
 * preview's or a judge's, 15 minutes, `worker-loop.ts`). A live loop renews its lease, so this
 * bounds a loop that keeps renewing; one that died lets it lapse sooner.
 */
export const BULK_LEASE_WAIT_MS = 30 * 60_000;

/** The step that clears what engine.db still says about the shop once the profile is gone (5c). */
const SCRUB_STEP = 'remains';

/** Attempts before a run ends `failed`: an hour of the 5-minute sweep. Proposed, not measured. */
export const E6_MAX_ATTEMPTS = 12;

/**
 * Whether removing a store connection erases what its containers hold. Off until the owner's
 * question that names the erasure is approved as binding text; while off, a store connection is
 * not removed at all, and the owner is told to ask lynox support.
 */
let containmentErasure = false;

export function containmentErasureEnabled(): boolean {
  return containmentErasure;
}

/** Test seam: sets the switch and returns the restore. */
export function setContainmentErasureForTests(on: boolean): () => void {
  const before = containmentErasure;
  containmentErasure = on;
  return () => { containmentErasure = before; };
}

/**
 * The owner texts below come in two versions: an instance lynox runs (`provisioned`,
 * {@link isProvisionedInstance}) names lynox support as the way on; a self-hosted one has no
 * support to name and says what stays where.
 */
// owner text: what stays on a self-hosted instance whose store data this version cannot erase.
const SELF_HOSTED_DATA_STAYS = 'The data stays on this instance until a later version can erase it.';

// owner text: removing a store connection while its erasure is switched off.
export function storeRemovalSupportText(provisioned: boolean = isProvisionedInstance()): string {
  return provisioned
    ? 'Removing a store connection erases what lynox holds from that store, and lynox cannot do that here yet. Nothing was changed. To remove the connection, ask lynox support to erase the store\'s data.'
    : `Removing a store connection erases what lynox holds from that store, and this version cannot do that yet. Nothing was changed. ${SELF_HOSTED_DATA_STAYS}`;
}

// owner text: the settings page's delete of a store connection, which is not erased from there.
export function storeRemovalSettingsText(provisioned: boolean = isProvisionedInstance()): string {
  return provisioned
    ? 'Removing a store connection erases what lynox holds from that store, and that is not possible here yet. Nothing was changed. To remove it, ask lynox support to erase the store\'s data.'
    : `Removing a store connection erases what lynox holds from that store, and this version cannot do that yet. Nothing was changed. ${SELF_HOSTED_DATA_STAYS}`;
}

// owner text: a store connection whose stored settings could not be read.
export function storeUnreadableText(provisioned: boolean = isProvisionedInstance()): string {
  const head = 'The settings of this store connection could not be read, so lynox cannot erase its data on its own. Nothing was changed.';
  return provisioned ? `${head} Ask lynox support to erase the store's data.` : `${head} ${SELF_HOSTED_DATA_STAYS}`;
}

// owner text: someone other than the owner asked to remove a store connection.
export const STORE_REMOVAL_OWNER_ONLY_TEXT =
  'Only the owner can remove a store connection, since removing it erases what lynox holds from that store. Nothing was changed.';

// owner text: someone other than the owner asked to start a failed store erasure again.
export const STORE_RETRY_OWNER_ONLY_TEXT = "Only the owner can start a store connection's erasure again. Nothing was changed.";

/** The most store connections {@link failedErasureNote} names. */
export const FAILED_ERASURE_NOTE_MAX = 5;
/** The form an API connection's id takes; api_setup refuses any other. */
export const CONNECTION_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * The line an owner's turn carries while store erasures failed and keep their mark: the push
 * asks the owner to have lynox start them again, and it names none, so the model is told which
 * and with what. Model-facing only; null when none failed. Only ids of the form a connection id
 * takes can appear.
 */
export function failedErasureNote(ids: readonly string[]): string | null {
  const named = ids.filter((id) => CONNECTION_ID_PATTERN.test(id)).slice(0, FAILED_ERASURE_NOTE_MAX);
  if (named.length === 0) return null;
  const when = 'When the user asks to start the erasure of store data again, or says it is stuck or has stopped,';
  if (named.length === 1) {
    return `Instance state: the erasure of store connection "${named[0]}" failed and has stopped. ${when} call api_setup with action "retry_erasure" and id "${named[0]}". The user need not name the store.`;
  }
  const list = named.map((id) => `"${id}"`).join(', ');
  return `Instance state: the erasures of store connections ${list} failed and have stopped. ${when} call api_setup with action "retry_erasure" once for each of these ids, unless the user names only some of them. Then tell the user, for each connection by its id, what the call answered.`;
}

/**
 * Whether `id` names a store connection: its stored profile (registered or held back by the boot)
 * is of a store preset, or a container is contained for it in either record (a thread the user
 * deleted counts). A profile that cannot be read is a store connection only by the second test.
 */
export function isStoreProfileId(
  apiStore: Pick<ApiStore, 'storedProfile'> | null | undefined,
  containment: Pick<Containment, 'namesConnection'> | null | undefined,
  id: string,
): boolean {
  const profile = apiStore?.storedProfile(id);
  if (profile !== undefined && presetStoreHost(profile) !== null) return true;
  return containment?.namesConnection({ kind: 'api', connectionId: id }) === true;
}

/** The containers of one connection, ids only. */
export interface ErasureContainers {
  readonly threads: readonly string[];
  readonly bulkRuns: readonly string[];
}

/**
 * The containers engine.db's `contained` and history.db's copy record for one connection now: the
 * one answer to "what does erasing this connection take", read by the erasure
 * ({@link ContainmentErasure.containersOf}) and by the owner's archive, which names the same set.
 */
export function containersFor(db: Database.Database, mirror: Pick<ContainmentMirror, 'threadsFor'> | null, kind: string, connectionId: string): ErasureContainers {
  const engine = db.prepare(
    'SELECT container_kind, container_id FROM contained WHERE kind = ? AND connection_id = ?',
  ).all(kind, connectionId) as Array<{ container_kind: string; container_id: string }>;
  const threads = new Set(engine.filter((r) => r.container_kind === 'thread').map((r) => r.container_id));
  for (const t of mirror?.threadsFor(kind, connectionId) ?? []) threads.add(t);
  const bulkRuns = new Set(engine.filter((r) => r.container_kind === 'bulk_run').map((r) => r.container_id));
  return { threads: [...threads].sort(), bulkRuns: [...bulkRuns].sort() };
}

/**
 * The containers of every connection either record names, for the owner's archive: each
 * connection of engine.db's `contained` and of history.db's copy, through {@link containersFor},
 * without the containers `erased` says a finished erasure of that connection took. Throws when
 * either cannot be read.
 */
export function containersOfAllConnections(db: Database.Database, mirror: Pick<ContainmentMirror, 'threadsFor' | 'allRows'> | null, erased: (kind: string, connectionId: string) => ErasureContainers = () => NO_CONTAINERS): ErasureContainers {
  const connections = new Map<string, { kind: string; connectionId: string }>();
  const add = (kind: string, connectionId: string): void => { connections.set(JSON.stringify([kind, connectionId]), { kind, connectionId }); };
  for (const r of db.prepare('SELECT DISTINCT kind, connection_id FROM contained').all() as Array<{ kind: string; connection_id: string }>) add(r.kind, r.connection_id);
  for (const r of mirror?.allRows() ?? []) add(r.kind, r.connectionId);
  const threads = new Set<string>();
  const bulkRuns = new Set<string>();
  for (const c of connections.values()) {
    const one = containersFor(db, mirror, c.kind, c.connectionId);
    const gone = erased(c.kind, c.connectionId);
    // Per container, not per connection: a chat contained again after the erasure is still named.
    for (const t of one.threads) if (!gone.threads.includes(t)) threads.add(t);
    for (const b of one.bulkRuns) if (!gone.bulkRuns.includes(b)) bulkRuns.add(b);
  }
  return { threads: [...threads].sort(), bulkRuns: [...bulkRuns].sort() };
}

const NO_CONTAINERS: ErasureContainers = Object.freeze({ threads: [], bulkRuns: [] });

/**
 * The containers one erasure froze at its mark, read strictly: both lists present and every id a
 * string, or null. The column's default `{}` is a row the mark never stamped, so it is null too;
 * only an explicit pair of lists is a stamp, empty lists included.
 */
export function frozenContainersOf(containersJson: string | null): ErasureContainers | null {
  if (containersJson === null) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(containersJson); } catch { return null; }
  if (!isRecord(parsed)) return null;
  const ids = (v: unknown): string[] | null => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? v as string[] : null);
  const threads = ids(parsed['threads']);
  const bulkRuns = ids(parsed['bulkRuns']);
  return threads === null || bulkRuns === null ? null : { threads, bulkRuns };
}

/**
 * For the owner's archive: per connection, the containers its finished erasures froze. A
 * finished erasure is the only one that took them all; a running or failed one may have left
 * data, so it takes nothing off here. A finished erasure whose list cannot be read takes nothing
 * off either: its containers are named again rather than left unnamed.
 */
export function finishedErasureContainers(db: Database.Database): (kind: string, connectionId: string) => ErasureContainers {
  const byConnection = new Map<string, { threads: Set<string>; bulkRuns: Set<string> }>();
  const rows = db.prepare("SELECT kind, connection_id, containers_json FROM containment_erasures WHERE state = 'done'").all() as Array<{ kind: string; connection_id: string; containers_json: string | null }>;
  for (const r of rows) {
    const frozen = frozenContainersOf(r.containers_json);
    if (frozen === null) continue;
    const key = JSON.stringify([r.kind, r.connection_id]);
    const into = byConnection.get(key) ?? { threads: new Set<string>(), bulkRuns: new Set<string>() };
    for (const t of frozen.threads) into.threads.add(t);
    for (const b of frozen.bulkRuns) into.bulkRuns.add(b);
    byConnection.set(key, into);
  }
  return (kind, connectionId) => {
    const one = byConnection.get(JSON.stringify([kind, connectionId]));
    return one === undefined ? NO_CONTAINERS : { threads: [...one.threads], bulkRuns: [...one.bulkRuns] };
  };
}

/** A run's row, as this module reads it. */
export interface ContainmentErasureRow {
  readonly id: string;
  readonly kind: string;
  readonly connectionId: string;
  readonly phase: ContainmentErasurePhase;
  readonly state: 'running' | 'failed' | 'done';
  readonly failedStep: string | null;
  readonly markedAt: string;
  readonly releasedAt: string | null;
  readonly containers: ErasureContainers;
}

/** What a removal of a store connection was answered with. */
export type ErasureBegin =
  /** The switch is off: nothing written. */
  | { readonly kind: 'off' }
  /** Not a store connection: the removal goes on as for any profile. */
  | { readonly kind: 'not_store' }
  /** The profile's delete would leave a token behind (`ApiStore.deleteRefusal`): nothing written. */
  | { readonly kind: 'refused'; readonly text: string }
  /** A run for the connection is open (running or failed), or its unreadable record stands: that one. */
  | { readonly kind: 'existing'; readonly id: string }
  /** The profile could not be read: a failed record, no mark, nothing erased. */
  | { readonly kind: 'unreadable'; readonly id: string }
  /** The mark is set and the run started. */
  | { readonly kind: 'started'; readonly id: string };

/** What of the profile store the run reads and changes. */
export type ErasureApiStore = Pick<ApiStore, 'storedProfile' | 'deleteRefusal' | 'unreadableSourceOf' | 'remove' | 'knownProfiles' | 'unreadableHolds' | 'waitingProfiles' | 'importWaitsOn' | 'flatFilesPass'>;

/** How one attempt of a run ended. */
type AttemptEnd =
  | { readonly kind: 'done' }
  /** Stopped short at `step`; the next attempt goes on from there. */
  | { readonly kind: 'pending'; readonly step: string }
  /** Cannot go on without the owner: `failed` at once. */
  | { readonly kind: 'failed'; readonly step: string }
  /** Waits on something it stopped that has a bound of its own; not counted as an attempt. */
  | { readonly kind: 'waiting'; readonly step: string };

/** What the owner reads of a run: ids, counts and states, never content. */
export interface ContainmentErasureView {
  readonly id: string;
  readonly connectionId: string;
  readonly phase: ContainmentErasurePhase;
  readonly state: 'running' | 'failed' | 'done';
  readonly failedStep: string | null;
  readonly attempts: number;
  readonly markedAt: string;
  readonly doneAt: string | null;
  readonly containers: { readonly threads: number; readonly bulkRuns: number };
  /** Per sink, and `vault`: how far it got and how many it erased. */
  readonly steps: Readonly<Record<string, { readonly state: 'pending' | 'done'; readonly count: number }>>;
  /** Credentials the owner stored for the connection alone, left in the vault: names only, theirs to remove. */
  readonly keptInVault: readonly string[];
  /** Names in the vault that keep the run from finishing (a value it cannot tell is the connection's): names only. */
  readonly blockingInVault: readonly string[];
  /**
   * Bulk runs of the connection the erasure cannot confirm as rolled back: one that ended short of
   * done with a write nothing took back (an atomic rollback that did not complete, an external run
   * stopped part-way), and one still held when the wait ran out. The store may hold values they
   * wrote, and their records are erased with the run. When in doubt a run is counted. A count,
   * nothing else.
   */
  readonly bulkRunsNotRolledBack: number;
  /**
   * Mails the contained chats' runs queued that were being sent when the erasure came: it waited
   * until each send was finished or its claim timed out, then removed them with the other queued
   * mails. A count.
   */
  readonly approvalsRemovedAfterSending: number;
  /**
   * Plans and workflows a contained chat wrote into that the erasure kept: another chat also wrote
   * them, none made them (the owner's own), or they run a workflow it erased. Their words stay,
   * hidden from every reader but the owner. The ones a contained chat made and only contained
   * chats wrote are erased. A count.
   */
  readonly plansKept: number;
  /**
   * Subjects the contained chats' writes created, or that one of those was merged into, that the
   * erasure kept: something else holds them (another chat's entry, a task, a table row), or a
   * merge brought in a subject the chats did not create. Each still carries what the chats wrote
   * into it: its name, the names merged into it as aliases, details a merge filled in. Ids only.
   */
  readonly subjectsKept: readonly string[];
  /**
   * True while {@link subjectsKept} names any: the erasure is not complete until each of those
   * subjects is checked by its id and what came from the store (aliases, details, a name) is
   * removed by hand. {@link handStepText} says so to the owner.
   */
  readonly handStep: boolean;
  /** The owner's text for the step by hand, or `null` when there is none. */
  readonly handStepText: string | null;
  /** While the `files` step waits on entries left in the profile directory: what that means and what ends it; else `null`. */
  readonly filesStepText: string | null;
}

/** What the run stops of the connection's bulk runs before it deletes them. */
export interface ErasureBulkFence {
  readonly triggers: { removeIdle(id: string, now: string): 'removed' | 'held' | 'absent' };
  /**
   * The ledger's side (`store-erasure-bulk.ts`); `null` without it: the triggers are still
   * removed and waited on.
   */
  readonly ledger: {
    /** Ask a run that writes to stop, and halt a preview or a judge that reads. */
    stop(runId: string): void;
    /** Whether the run ended short of done with a write in the target nothing took back. */
    leftWrites(runId: string): boolean;
  } | null;
}

/** The record's entry for the bulk runs it stopped (`sinks_json`). */
export const BULK_STOP = 'bulk-stop';

/** The record's entry for the queued mails the run waited on while they were being sent (`sinks_json`). */
export const APPROVALS_WAIT = 'approvals-wait';

/** The record's entry for the bulk runs no container holds that step (5c) waited on, and since when (`sinks_json`). */
export const REMAINS_WAIT = 'remains-wait';

/** The record's entry for the plans and workflows a contained chat wrote with another chat, kept (`sinks_json`). */
export const PLANS_KEPT = 'plans-kept';

/** The record's entry for the profile files from before engine.db the `files` step waits on (`sinks_json`). */
export const FLAT_FILES = 'flat-files';

/** The step that waits until the profile directory holds no entry. */
const FILES_STEP = 'files';

/** What the run stops: the engine's chat turns, and the server's own hold on a thread. */
export interface ErasureRunStopper {
  abortThreads(threadIds: readonly string[], reason: PromptClosedReason): string[];
  isActive(runId: string): boolean;
}

/** What the run stops of the plans it records (`ERASED_PLANS`): their runs in this process, by the plan's id. */
export interface ErasurePlanRunStopper {
  /** Asks the run in flight of each plan to stop, unless its stop was requested already; returns the plans a stop was requested for now. */
  stopPlanRuns(planIds: readonly string[]): string[];
  isPlanRunning(planId: string): boolean;
}

export interface ContainmentErasureDeps {
  readonly db: Database.Database;
  readonly mirror: ContainmentMirror | null;
  readonly apiStore: () => ErasureApiStore | null;
  /** Where a profile kept as a file is; engine.db's profiles need none. */
  readonly apisDir?: (() => string | undefined) | undefined;
  /** Whether a profile names a store connection, and the close of its host rows before the release. */
  readonly containment: () => Pick<Containment, 'namesConnection' | 'scrubStoreHost'> | null;
  readonly secretStore: () => SecretStoreLike | null;
  readonly runs?: (() => ErasureRunStopper | null) | undefined;
  /** The runs of the plans it records; `null` leaves them to the queue's refusal and the sinks. */
  readonly planRuns?: (() => ErasurePlanRunStopper | null) | undefined;
  /** The connection's bulk runs: their triggers and the ledger's stop; `null` leaves them to the sinks. */
  readonly bulk?: (() => ErasureBulkFence | null) | undefined;
  /** history.db, where the chats and their runs are. */
  readonly historyDb?: (() => Database.Database | null) | undefined;
  /** The sinks the contents go through; `null` leaves the run at `enumerated`. */
  readonly sinks?: (() => ContainedSinkRegistry | null) | undefined;
  /** {@link ERASURE_WAIT_BOUND_MS} unless a test shortens it. */
  readonly waitBoundMs?: number | undefined;
  readonly now?: (() => Date) | undefined;
  /** Told once a run ends failed and keeps its mark, so the owner can hear of it; never throws into the run. */
  readonly onFailed?: ((id: string) => void) | undefined;
}

/** Points a test can step in at. Never set in production. */
export interface ContainmentErasureSeams {
  /** Between the preconditions and the mark, inside the block that does not yield. */
  betweenPreAndMark?: (() => void) | undefined;
  /** After the mark is committed and before the containers are read again. */
  afterMark?: ((id: string) => void | Promise<void>) | undefined;
  /** After each phase write, with the phase the row holds now. */
  onPhase?: ((id: string, phase: ContainmentErasurePhase) => void) | undefined;
  /** After a stage of the deletion recorded its sinks (a crash between stages throws here). */
  afterStage?: ((id: string, stage: 'own' | 'history' | 'engine') => void) | undefined;
  /** After every sink ran, before their outcomes are recorded (a crash in between throws here). */
  afterSinks?: ((id: string) => void) | undefined;
}

/** One sink's state in `sinks_json`. Only `done` counts as erased. */
export interface ErasureSinkState {
  readonly state: 'pending' | 'done';
  readonly count: number;
  /** The ids, by list, a `done` sink ran over; it runs again over ids it has not seen. */
  readonly covered?: SinkCoverage | undefined;
  /**
   * `vault`: the owner's own credentials left in the vault, by name. A sink's step
   * (`ContainedSinkReport.kept`): what it left for the owner to check, by id.
   */
  readonly kept?: readonly string[] | undefined;
  /** `vault` only: the names that keep the step pending, by name. */
  readonly blocking?: readonly string[] | undefined;
  /** `bulk-stop` only: the bulk runs it asked to stop, by id. */
  readonly stopped?: readonly string[] | undefined;
  /** `bulk-stop` only: the runs it cannot confirm as rolled back (`bulkRunsNotRolledBack`). */
  readonly notRolledBack?: number | undefined;
  /** `approvals-wait` and `remains-wait`: the queued mails, or the bulk runs, it waited on, by id. */
  readonly held?: readonly string[] | undefined;
  /** `remains-wait` only: when an attempt first saw one of its runs held, which its wait counts from. */
  readonly since?: string | undefined;
  /** `flat-files` only: the code the cleanup pass recorded for what it left, or null. */
  readonly code?: string | null | undefined;
}

interface StoredRow {
  id: string;
  kind: string;
  connection_id: string;
  phase: string;
  state: string;
  failed_step: string | null;
  marked_at: string;
  released_at: string | null;
  containers_json: string;
}

const POLL_MS = 50;

export class ContainmentErasure {
  /** The run going for each row: one runner per row, in this one process. */
  private readonly running = new Map<string, Promise<void>>();
  /** The server's own hold on a thread (its run slot and session), dropped for each erased thread. */
  private stopThread: ((threadId: string) => void) | null = null;
  seams: ContainmentErasureSeams = {};

  constructor(private readonly deps: ContainmentErasureDeps) {}

  /** Registered by the HTTP server: what it holds for a thread that a chat turn's abort does not reach. */
  setThreadStopper(stop: ((threadId: string) => void) | null): void {
    this.stopThread = stop;
  }

  /**
   * Start the erasure of an API profile's store connection, or say why not. Synchronous from the
   * preconditions to the mark: nothing can change the profile or the unreadable entries in between.
   * The run itself goes on after this returns ({@link runOnce}).
   */
  begin(connectionId: string): ErasureBegin {
    const kind = 'api';
    // E6:pre
    const pre = this.preconditions(kind, connectionId);
    // The profile under this id could not be read: whose tokens it names, and what its delete
    // would purge, cannot be told. Nothing is marked or erased; the record says so.
    if (pre.kind === 'unreadable') return { kind: 'unreadable', id: this.writeUnreadableRecord(kind, connectionId) };
    if (pre.kind !== 'go') return pre;
    this.seams.betweenPreAndMark?.();
    // E6:mark
    const id = this.mark(kind, connectionId);
    void this.runOnce(id);
    return { kind: 'started', id };
  }

  /**
   * Whether {@link begin} would start an erasure of `connectionId` now: the same preconditions,
   * read without writing anything. What must happen while the connection can still send (its
   * webhook subscriptions) waits for this, so a removal that is refused changes nothing.
   */
  wouldStart(connectionId: string): boolean {
    return this.preconditions('api', connectionId).kind === 'go';
  }

  /** {@link begin}'s preconditions, in its order; writes nothing. */
  private preconditions(kind: string, connectionId: string): Exclude<ErasureBegin, { readonly kind: 'unreadable' } | { readonly kind: 'started' }> | { readonly kind: 'unreadable' } | { readonly kind: 'go' } {
    if (!containmentErasureEnabled()) return { kind: 'off' };
    const open = this.openRowId(kind, connectionId);
    if (open !== null) return { kind: 'existing', id: open };
    const unreadableRecord = this.unreadableRecordId(kind, connectionId);
    if (unreadableRecord !== null) return { kind: 'existing', id: unreadableRecord };
    const apiStore = this.deps.apiStore();
    if (!isStoreProfileId(apiStore, this.deps.containment(), connectionId)) return { kind: 'not_store' };
    const profile = apiStore?.storedProfile(connectionId);
    if (profile === undefined && apiStore !== null && apiStore.unreadableSourceOf(connectionId) !== null) return { kind: 'unreadable' };
    const refusal = profile === undefined || apiStore === null ? null : apiStore.deleteRefusal(profile, this.deps.secretStore(), 'owner');
    if (refusal !== null) return { kind: 'refused', text: refusal };
    return { kind: 'go' };
  }

  /** The run of `id`: the one going, or a new one. Never rejects; a failure is logged. */
  runOnce(id: string): Promise<void> {
    const going = this.running.get(id);
    if (going !== undefined) return going;
    // Outside any run's group: `begin` is reached from a chat's tool call, and the run's waits
    // must not report into that chat's group.
    const run = runOutsideGroup(() => this.run(id))
      .catch((err: unknown) => {
        process.stderr.write(`[lynox] containment erasure ${id}: the run stopped (${err instanceof Error ? err.name : 'error'})\n`);
      })
      // run-group-starter: only frees the claim; the run itself is started outside any group above.
      .finally(() => { this.running.delete(id); });
    this.running.set(id, run);
    return run;
  }

  /**
   * Resume every running row (the boot and the sweep). Rows already going are not started twice.
   * A `failed` row is left alone. A `done` or `failed` row whose logs a reader kept from folding is folded again.
   */
  resumeOpen(): Promise<void> {
    const ids = (this.deps.db.prepare("SELECT id FROM containment_erasures WHERE state = 'running' ORDER BY marked_at").all() as Array<{ id: string }>).map((r) => r.id);
    const unfolded = this.deps.db.prepare("SELECT id FROM containment_erasures WHERE state IN ('done', 'failed') AND wal_scrub_pending = 1").all() as Array<{ id: string }>;
    if (unfolded.length > 0 && this.foldLogs()) {
      const clear = this.deps.db.prepare('UPDATE containment_erasures SET wal_scrub_pending = 0 WHERE id = ?');
      for (const r of unfolded) clear.run(r.id);
    }
    return Promise.all(ids.map((id) => this.runOnce(id))).then(() => undefined);
  }

  /**
   * The owner's retry of a `failed` run: running again from its phase, its attempts counted from
   * zero. A run whose profile could not be read is not retried here: nothing was marked, and
   * lynox support erases it.
   */
  retry(id: string): 'not_found' | 'not_failed' | 'unreadable' | 'started' {
    const row = this.read(id);
    if (row === undefined) return 'not_found';
    if (row.failedStep === 'profile_unreadable') return 'unreadable';
    if (row.state !== 'failed') return 'not_failed';
    const moved = this.deps.db.prepare(
      "UPDATE containment_erasures SET state = 'running', attempts = 0, failed_step = NULL WHERE id = ? AND state = 'failed'",
    ).run(id).changes;
    if (moved === 0) return 'not_failed';
    void this.runOnce(id);
    return 'started';
  }

  /**
   * The sweep's resume of the runs that ended `failed` at the `files` step, once the profile
   * directory is empty: running again, their attempts counted from zero, as the owner's retry does.
   * A run failed at any other step stays failed. Returns how many it started.
   */
  resumeHeldAtFiles(): number {
    const ids = (this.deps.db.prepare(
      "UPDATE containment_erasures SET state = 'running', attempts = 0, failed_step = NULL WHERE state = 'failed' AND failed_step = ? AND released_at IS NULL RETURNING id",
    ).all(FILES_STEP) as Array<{ id: string }>).map((r) => r.id);
    for (const rid of ids) void this.runOnce(rid);
    return ids.length;
  }

  /** What the owner reads of a run, or `undefined`. */
  view(id: string): ContainmentErasureView | undefined {
    const row = this.read(id);
    if (row === undefined) return undefined;
    const extra = this.deps.db.prepare('SELECT attempts, done_at FROM containment_erasures WHERE id = ?').get(id) as { attempts: number; done_at: string | null };
    const sinks = this.readSinks(id);
    const steps: Record<string, { state: 'pending' | 'done'; count: number }> = {};
    for (const [name, st] of Object.entries(sinks)) steps[name] = { state: st.state, count: st.count };
    const subjectsKept = [...(sinks[CONTAINED_SUBJECTS_SINK]?.kept ?? [])].sort();
    return {
      id: row.id, connectionId: row.connectionId, phase: row.phase, state: row.state, failedStep: row.failedStep,
      attempts: extra.attempts, markedAt: row.markedAt, doneAt: extra.done_at,
      containers: { threads: row.containers.threads.length, bulkRuns: row.containers.bulkRuns.length },
      steps, keptInVault: sinks['vault']?.kept ?? [], blockingInVault: sinks['vault']?.blocking ?? [],
      bulkRunsNotRolledBack: sinks[BULK_STOP]?.notRolledBack ?? 0,
      approvalsRemovedAfterSending: sinks[APPROVALS_WAIT]?.state === 'done' ? sinks[APPROVALS_WAIT].count : 0,
      plansKept: sinks[PLANS_KEPT]?.count ?? 0,
      subjectsKept, handStep: subjectsKept.length > 0,
      handStepText: subjectsKept.length > 0 ? storeErasureHandStepText(subjectsKept.length) : null,
      filesStepText: sinks[FLAT_FILES]?.state === 'pending' && row.releasedAt === null ? storeErasureFilesText(sinks[FLAT_FILES].count) : null,
    };
  }

  /** A run's row, or `undefined`. */
  read(id: string): ContainmentErasureRow | undefined {
    const row = this.deps.db.prepare(
      'SELECT id, kind, connection_id, phase, state, failed_step, marked_at, released_at, containers_json FROM containment_erasures WHERE id = ?',
    ).get(id) as StoredRow | undefined;
    return row === undefined ? undefined : toRow(row);
  }

  /** The containers engine.db and history.db's copy record for the connection now. */
  containersOf(kind: string, connectionId: string): ErasureContainers {
    return containersFor(this.deps.db, this.deps.mirror, kind, connectionId);
  }

  /**
   * {@link ContainmentErasureDeps.onFailed} for a run that just ended failed, at any step; a throw
   * there stays there. One failed at the `files` step is told too: the sweep starts it again only
   * once the profile directory is empty, and an entry left there needs the owner.
   */
  private toldFailed(id: string): void {
    try { this.deps.onFailed?.(id); } catch { /* the owner's notice must not end the run's bookkeeping */ }
  }

  /**
   * The owner's retry of the failed erasure of `connectionId`, the way the chat reaches it: the open
   * run of that connection, or its unreadable record (which {@link retry} answers as such).
   */
  retryFor(connectionId: string): 'not_found' | 'not_failed' | 'unreadable' | 'started' {
    const id = this.openRowId('api', connectionId) ?? this.unreadableRecordId('api', connectionId);
    return id === null ? 'not_found' : this.retry(id);
  }

  /** Whether an erasure still holds its mark after it ended failed: the one the owner has to start again. */
  failedOpen(): boolean {
    return this.deps.db.prepare("SELECT 1 FROM containment_erasures WHERE released_at IS NULL AND state = 'failed' LIMIT 1").get() !== undefined;
  }

  /** The connections whose erasure ended failed and keeps its mark, oldest first, at most {@link FAILED_ERASURE_NOTE_MAX}. */
  failedIds(): string[] {
    return (this.deps.db.prepare(
      "SELECT connection_id FROM containment_erasures WHERE kind = 'api' AND released_at IS NULL AND state = 'failed' ORDER BY marked_at, id LIMIT ?",
    ).all(FAILED_ERASURE_NOTE_MAX) as Array<{ connection_id: string }>).map((r) => r.connection_id);
  }

  /** Whether the erasure `id` still keeps its mark after it ended failed. */
  failedStill(id: string): boolean {
    const row = this.read(id);
    return row !== undefined && row.state === 'failed' && row.releasedAt === null;
  }

  /** Whether the open run of `connectionId` ended failed. */
  failedFor(connectionId: string): boolean {
    const id = this.openRowId('api', connectionId);
    return id !== null && this.read(id)?.state === 'failed';
  }

  private openRowId(kind: string, connectionId: string): string | null {
    const row = this.deps.db.prepare(
      'SELECT id FROM containment_erasures WHERE kind = ? AND connection_id = ? AND released_at IS NULL',
    ).get(kind, connectionId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  private unreadableRecordId(kind: string, connectionId: string): string | null {
    const row = this.deps.db.prepare(
      "SELECT id FROM containment_erasures WHERE kind = ? AND connection_id = ? AND state = 'failed' AND failed_step = 'profile_unreadable' ORDER BY marked_at LIMIT 1",
    ).get(kind, connectionId) as { id: string } | undefined;
    return row?.id ?? null;
  }

  private nowIso(): { at: string; deadline: string } {
    const now = this.deps.now?.() ?? new Date();
    return { at: now.toISOString(), deadline: new Date(now.getTime() + ERASURE_DEADLINE_MS).toISOString() };
  }

  /** The record of a profile that could not be read: failed at once, never a mark (`released_at` = `marked_at`). */
  private writeUnreadableRecord(kind: string, connectionId: string): string {
    const id = randomUUID();
    const { at, deadline } = this.nowIso();
    this.deps.db.prepare(
      `INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, failed_step, marked_at, released_at, deadline)
       VALUES (?, ?, ?, 'owner_remove', 'marked', ?, 'failed', 'profile_unreadable', ?, ?, ?)`,
    ).run(id, kind, connectionId, phaseNo('marked'), at, at, deadline);
    return id;
  }

  /** (1) The mark and engine.db's containers in one transaction; (1b) history.db's copy after it. */
  private mark(kind: string, connectionId: string): string {
    const id = randomUUID();
    const { at, deadline } = this.nowIso();
    const db = this.deps.db;
    const engineSet = db.transaction(() => {
      db.prepare(
        `INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline)
         VALUES (?, ?, ?, 'owner_remove', 'marked', ?, 'running', ?, ?)`,
      ).run(id, kind, connectionId, phaseNo('marked'), at, deadline);
      return db.prepare('SELECT container_kind, container_id FROM contained WHERE kind = ? AND connection_id = ?')
        .all(kind, connectionId) as Array<{ container_kind: string; container_id: string }>;
    }).immediate();
    const threads = new Set(engineSet.filter((r) => r.container_kind === 'thread').map((r) => r.container_id));
    const bulkRuns = new Set(engineSet.filter((r) => r.container_kind === 'bulk_run').map((r) => r.container_id));
    // The copy may hold a thread whose engine.db row was lost; it gains none after the mark.
    for (const t of this.deps.mirror?.threadsFor(kind, connectionId) ?? []) threads.add(t);
    this.writeContainers(id, { threads: [...threads].sort(), bulkRuns: [...bulkRuns].sort() });
    return id;
  }

  private writeContainers(id: string, containers: ErasureContainers): void {
    this.deps.db.prepare('UPDATE containment_erasures SET containers_json = ? WHERE id = ?')
      .run(JSON.stringify({ threads: containers.threads, bulkRuns: containers.bulkRuns }), id);
  }

  /** Move the row to `phase`, never back: a row already at or past it is left as it is. */
  private advance(id: string, phase: ContainmentErasurePhase): void {
    const n = phaseNo(phase);
    this.deps.db.prepare('UPDATE containment_erasures SET phase = ?, phase_no = ? WHERE id = ? AND phase_no < ?').run(phase, n, id, n);
    const now = this.read(id);
    if (now !== undefined) this.seams.onPhase?.(id, now.phase);
  }

  private async run(id: string): Promise<void> {
    const row = this.read(id);
    if (row === undefined || row.state !== 'running') return;
    let end: AttemptEnd;
    try {
      const waited = phaseNo(row.phase) < phaseNo('enumerated') ? await this.enumerate(id, row) : null;
      if (waited !== null) end = waited;
      else {
        const erased = await this.erase(id);
        // A run that stopped between the release and its `done` (a crash in between) has nothing
        // left to scrub: the mark is gone, and the scrub, which runs only under it, would refuse.
        const released = (this.read(id)?.releasedAt ?? null) !== null;
        end = erased.kind === 'done' ? (released ? null : await this.scrubHost(id, row)) ?? this.finish(id) : erased;
      }
    } catch (err) {
      // A throw no step answered counts as an attempt of the step the row stands at, so a run
      // that keeps throwing ends `failed` like any other and the owner can retry it.
      process.stderr.write(`[lynox] containment erasure ${id}: the run stopped (${err instanceof Error ? err.name : 'error'})\n`);
      end = { kind: 'pending', step: stepAt(this.read(id)?.phase ?? row.phase) };
    }
    this.settle(id, end);
  }

  /** After an attempt: a `failed` end is written at once, a `pending` one counts an attempt. */
  private settle(id: string, end: AttemptEnd): void {
    if (end.kind === 'done') return;
    const db = this.deps.db;
    if (end.kind === 'waiting') {
      // The sweep comes back; nothing was erased, so there is nothing to fold.
      process.stderr.write(`[lynox] containment erasure ${id}: waits at ${end.step}\n`);
      return;
    }
    if (end.kind === 'failed') {
      const moved = db.prepare("UPDATE containment_erasures SET state = 'failed', failed_step = ? WHERE id = ? AND state = 'running'").run(end.step, id).changes;
      process.stderr.write(`[lynox] containment erasure ${id}: ended failed at ${end.step}; the mark stays until the owner retries it\n`);
      if (moved > 0) this.toldFailed(id);
    } else {
      const r = db.prepare("UPDATE containment_erasures SET attempts = attempts + 1 WHERE id = ? AND state = 'running' RETURNING attempts").get(id) as { attempts: number } | undefined;
      if (r !== undefined && r.attempts >= E6_MAX_ATTEMPTS) {
        const moved = db.prepare("UPDATE containment_erasures SET state = 'failed', failed_step = ? WHERE id = ? AND state = 'running'").run(end.step, id).changes;
        process.stderr.write(`[lynox] containment erasure ${id}: ended failed at ${end.step} after ${String(r.attempts)} attempts; the mark stays until the owner retries it\n`);
        if (moved > 0) this.toldFailed(id);
      }
    }
    // The contents go from `own_done` on (engine.db's at `engine_done`, history.db's at
    // `history_done`): their old page images are in the logs until a fold, so a run that stops
    // short of release folds them too, after its own writes. A fold a reader kept from finishing
    // is tried again by the sweep.
    if (phaseNo(this.read(id)?.phase ?? 'marked') >= phaseNo('own_done') && !this.foldLogs()) {
      db.prepare('UPDATE containment_erasures SET wal_scrub_pending = 1 WHERE id = ?').run(id);
    }
  }

  /**
   * Step (4b): the shop's address closed in every container that held the connection
   * (`Containment.scrubStoreHost`), so the address does not outlive the shop's data. Every
   * attempt whose sinks are done goes through it before the profile and the release, a run resumed
   * at a later phase as well, unless its mark is released already; a second call writes nothing.
   * Chat runs in its reach were stopped already, so `force` aborts only one that started since and
   * waits for it. Null when it is done; a scrub that cannot run, answers a live run or throws leaves
   * the mark set, and the next attempt tries again.
   */
  private async scrubHost(id: string, row: ContainmentErasureRow): Promise<AttemptEnd | null> {
    const containment = this.deps.containment();
    if (containment === null) return { kind: 'pending', step: 'host' };
    try {
      const wait = this.deps.waitBoundMs;
      const scrub = await containment.scrubStoreHost(
        { kind: row.kind, connectionId: row.connectionId },
        { force: true, closeUnwatched: true, ...(wait !== undefined ? { waitBoundMs: wait } : {}) },
      );
      if (scrub.scrubbed) return null;
    } catch (err) {
      process.stderr.write(`[lynox] containment erasure ${id}: the host step stopped (${err instanceof Error ? err.name : 'error'}); the mark stays\n`);
    }
    return { kind: 'pending', step: 'host' };
  }

  /**
   * Steps (5) and (6), each from the phase the row holds: a run resumed after the profile went
   * purges from the snapshot it took then.
   */
  private finish(id: string): AttemptEnd {
    const row = this.read(id);
    if (row === undefined) return { kind: 'pending', step: 'profile' };
    // The shop's host, read before the profile goes: from the profile while it is stored, and from
    // the grants' host snapshots, which say it until step (5c) clears them.
    // A throw here is the run's, logged and counted as an attempt of the step the row stands at.
    // Every profile another connection stores counts, the ones the import waits to write included.
    const store = this.deps.apiStore();
    const others = store === null ? [] : [...store.knownProfiles(), ...store.waitingProfiles()];
    const hosts = erasedStoreHosts(this.deps.db, row.connectionId, store?.storedProfile(row.connectionId), others);
    if (phaseNo(row.phase) < phaseNo('profile_removed')) {
      const end = this.removeProfile(id, row.connectionId);
      if (end !== null) return end;
    }
    if (row.releasedAt === null) {
      const end = this.clearRemains(id, row, hosts, store);
      if (end !== null) return end;
    }
    if (phaseNo(this.read(id)?.phase ?? 'marked') < phaseNo('vault_purged')) {
      const end = this.purgeVault(id, row.connectionId);
      if (end !== null) return end;
    }
    const files = this.flatFiles(id, store);
    if (files !== null) return files;
    this.release(id);
    return { kind: 'done' };
  }

  /**
   * The `files` step, after the vault and before the release: the profile files from before
   * engine.db may hold the connection's profile, so the run is not done while the profile directory
   * holds an entry. A cleanup pass runs (`ApiStore.flatFilesPass`, never throws); the step is done
   * once its listing succeeded and the directory is empty or gone. A pass kept from deleting can be
   * done too, with nothing to delete. Otherwise the record names how many entries are left and why
   * (`flat-files`), and the step stays pending: after {@link E6_MAX_ATTEMPTS} the row ends `failed` at
   * `files`, and the sweep starts it again once the directory is empty ({@link resumeHeldAtFiles}).
   * Never done with an entry left.
   */
  private flatFiles(id: string, store: ErasureApiStore | null): AttemptEnd | null {
    if (store === null) return { kind: 'pending', step: FILES_STEP };
    const pass = store.flatFilesPass();
    const seen = this.readSinks(id)[FLAT_FILES];
    if (pass.listed && pass.entries === 0) {
      if (seen !== undefined && seen.state !== 'done') this.writeSink(id, FLAT_FILES, { state: 'done', count: 0, code: null });
      return null;
    }
    this.writeSink(id, FLAT_FILES, { state: 'pending', count: pass.entries, code: pass.code ?? 'error' });
    return { kind: 'pending', step: FILES_STEP };
  }

  /**
   * (5) The profile, removed with its record. Its delete is asked again: an entry the boot could
   * not read may have appeared since `begin`, and then its tokens cannot be told from that
   * entry's; the run ends `failed` and nothing is removed. The snapshot and the removal are one
   * synchronous block, so the snapshot is the profile that was removed.
   */
  private removeProfile(id: string, connectionId: string): AttemptEnd | null {
    const store = this.deps.apiStore();
    if (store === null) return { kind: 'pending', step: 'profile' };
    const profile = store.storedProfile(connectionId);
    if (profile === undefined) {
      // Gone already (an attempt before removed it and stopped), unless its entry could not be read.
      if (store.unreadableSourceOf(connectionId) !== null) return { kind: 'pending', step: 'profile' };
      this.advance(id, 'profile_removed');
      return null;
    }
    if (store.deleteRefusal(profile, this.deps.secretStore(), 'owner') !== null) return { kind: 'failed', step: 'profile' };
    // Only what the vault step reads (`purgeRecordedTokens`): the id, the auth's type and vault
    // key names, and of the grant the tokens its exchanges wrote and who connected it. Nothing
    // else of the profile: not its address, endpoints, notes, token endpoint or preset parameters,
    // nor the store its grant was bound to. The connection's id stays, as everywhere in this row.
    const auth = vaultNamesOf(profile.auth);
    const grant = grantWritesOf(profile.oauth_grant);
    const snapshot: Pick<ApiProfile, 'id' | 'auth' | 'oauth_grant'> = {
      id: profile.id,
      ...(auth !== undefined ? { auth } : {}),
      ...(grant !== undefined ? { oauth_grant: grant } : {}),
    };
    this.deps.db.prepare('UPDATE containment_erasures SET profile_snapshot = ? WHERE id = ?').run(JSON.stringify(snapshot), id);
    try {
      // The same record the owner's own delete writes (`api_setup`): only the owner starts this run,
      // and only once the question names the erasure. Literal kinds; a source guard pins both callers.
      if (erasureOnDeleteEnabled()) store.remove(connectionId, this.deps.apisDir?.(), { record: 'erasure' });
      else store.remove(connectionId, this.deps.apisDir?.(), { record: 'closing' });
    } catch {
      return { kind: 'pending', step: 'profile' };
    }
    this.advance(id, 'profile_removed');
    return null;
  }

  /**
   * (5c) What engine.db still says about the shop outside the containers, once the profile and its
   * removal record are written (that record reads the grants' host snapshots, so they are cleared
   * after it) and before the release (`store-host-remains.ts`). Every attempt past the profile goes
   * through it again; a second pass writes nothing. A bulk run it deletes that a loop still holds is
   * asked to stop and waited for, as step (2) waits, until {@link BULK_LEASE_WAIT_MS} from the first
   * attempt that saw one held ({@link REMAINS_WAIT}).
   * While the store cannot be read, or its import still waits on entries (`importWaitsOn`), which
   * profiles reach the shop is not known: nothing of the step is written, and a later attempt runs
   * it. Not even the grants' host snapshots go, since a later attempt reads the shop's host there.
   * Null when it is done; a pass that throws leaves the mark set, and the next attempt tries again.
   */
  private clearRemains(id: string, row: ContainmentErasureRow, hosts: readonly string[], store: ErasureApiStore | null): AttemptEnd | null {
    const db = this.deps.db;
    try {
      if (store === null || store.importWaitsOn().length > 0) return { kind: 'pending', step: SCRUB_STEP };
      const runs = uncontainedRunsOn(db, hosts);
      if (this.disarmUncontained(id, runs)) return { kind: 'waiting', step: SCRUB_STEP };
      const cleared = clearStoreHostRemains(db, row.connectionId, hosts, runs, this.nowIso().at);
      if (cleared.bulkRuns + cleared.grantHosts + cleared.bindings + cleared.triggers + cleared.workflows + cleared.workflowGrants + cleared.inboundEvents + cleared.plans + cleared.auditRows > 0) {
        process.stderr.write(`[lynox] containment erasure ${id}: cleared what engine.db still said about the shop\n`);
      }
      return null;
    } catch (err) {
      process.stderr.write(`[lynox] containment erasure ${id}: the ${SCRUB_STEP} step stopped (${err instanceof Error ? err.name : 'error'}); the mark stays\n`);
      return { kind: 'pending', step: SCRUB_STEP };
    }
  }

  /**
   * The bulk runs step (5c) deletes that no container record holds: each trigger nobody holds is
   * removed; a run whose trigger is held is asked to stop. True while one is held and the wait has
   * time left; past it the step deletes the triggers anyway. The wait is measured from the first
   * attempt that saw a run held, recorded with the runs (`remains-wait`), not from the mark: steps
   * before this one, or a retry hours later, may have used the mark's whole wait already.
   */
  private disarmUncontained(id: string, runs: readonly string[]): boolean {
    const fence = this.deps.bulk?.() ?? null;
    if (fence === null || runs.length === 0) return false;
    const now = this.deps.now?.() ?? new Date();
    const held = runs.filter((runId) => bulkTriggerIds(runId).map((t) => fence.triggers.removeIdle(t, now.toISOString())).includes('held'));
    const seen = this.readSinks(id)[REMAINS_WAIT];
    if (held.length === 0) {
      if (seen !== undefined && seen.state !== 'done') this.writeSink(id, REMAINS_WAIT, { ...seen, state: 'done' });
      return false;
    }
    const since = seen?.since ?? now.toISOString();
    const waited = [...new Set([...(seen?.held ?? []), ...held])].sort();
    const waitLeft = now.getTime() < Date.parse(since) + BULK_LEASE_WAIT_MS;
    // Recorded before the stop: a crash after it still finds when the wait began.
    this.writeSink(id, REMAINS_WAIT, { state: waitLeft ? 'pending' : 'done', count: waited.length, held: waited, since });
    for (const runId of held) fence.ledger?.stop(runId);
    return waitLeft;
  }

  /**
   * (5b) The tokens the profile's exchanges wrote, from the snapshot, once the profile is gone.
   * Done only when none is left: one the vault could not delete, could not show, or that an
   * unreadable entry names; or a recorded name or the connection's own token slots still holding
   * a value nobody else's profile names. Credentials the owner stored stay and are named to them.
   */
  private purgeVault(id: string, connectionId: string): AttemptEnd | null {
    const snapshot = this.readSnapshot(id);
    if (snapshot === 'unreadable') return { kind: 'pending', step: 'vault' };
    if (snapshot === null) {
      // No profile was stored when the run removed it: no exchange of it recorded a token.
      this.advance(id, 'vault_purged');
      return null;
    }
    const store = this.deps.apiStore();
    const secrets = this.deps.secretStore();
    if (store === null || secrets === null) return { kind: 'pending', step: 'vault' };
    let purge: TokenPurge;
    try { purge = purgeRecordedTokens(store, snapshot, secrets); } catch { return { kind: 'pending', step: 'vault' }; }
    const elsewhere = new Set<string>();
    for (const other of store.knownProfiles()) if (other.id !== connectionId) for (const k of collectVaultKeys(other)) elsewhere.add(k);
    const ours = new Set([...recordedWrites(snapshot).map((w) => w.name), accessTokenKey(connectionId), refreshTokenKey(connectionId)]);
    const left = [
      ...purge.notRemovable, ...purge.notVisible, ...purge.heldByUnreadable,
      ...purge.kept.filter((k) => ours.has(k) && !elsewhere.has(k)),
    ];
    // Another stored profile's credentials are not the owner's to remove for this connection.
    const keptByOwner = purge.kept.filter((k) => !ours.has(k) && !elsewhere.has(k));
    const now = this.readSinks(id);
    now['vault'] = {
      state: left.length === 0 ? 'done' : 'pending', count: purge.removed.length + (now['vault']?.count ?? 0),
      kept: keptByOwner, blocking: [...new Set(left)].sort(),
    };
    this.deps.db.prepare('UPDATE containment_erasures SET sinks_json = ? WHERE id = ?').run(JSON.stringify(now), id);
    if (left.length > 0) return { kind: 'pending', step: 'vault' };
    this.advance(id, 'vault_purged');
    return null;
  }

  /** (6) The mark released, the snapshot dropped (it names the store), the logs folded in; `done`. */
  private release(id: string): void {
    const { at } = this.nowIso();
    const db = this.deps.db;
    db.transaction(() => {
      db.prepare('UPDATE containment_erasures SET released_at = ?, profile_snapshot = NULL WHERE id = ? AND released_at IS NULL').run(at, id);
      this.advance(id, 'released');
    })();
    db.prepare("UPDATE containment_erasures SET state = 'done', done_at = ? WHERE id = ?").run(at, id);
    this.advance(id, 'done');
    // Last, so the logs hold nothing written after it; a fold a reader kept from finishing is
    // retried by the sweep.
    if (!this.foldLogs()) db.prepare('UPDATE containment_erasures SET wal_scrub_pending = 1 WHERE id = ?').run(id);
  }

  /**
   * Fold both write-ahead logs into their files and truncate them: the deleted rows' old page
   * images are in the logs until then (the files' freed pages are zeroed, `secure_delete`).
   * False when a reader kept either from finishing; the sweep tries again.
   */
  private foldLogs(): boolean {
    const fold = (db: Database.Database | null): boolean => {
      if (db === null) return true;
      try {
        const r = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
        return (r[0]?.busy ?? 0) === 0;
      } catch {
        return false;
      }
    };
    const engine = fold(this.deps.db);
    const history = fold(this.deps.historyDb?.() ?? null);
    return engine && history;
  }

  /**
   * What the run kept of the profile it removed (id, auth, grant: all the purge reads); `null`
   * when none was stored, `unreadable` when the snapshot does not parse.
   */
  private readSnapshot(id: string): ApiProfile | null | 'unreadable' {
    const r = this.deps.db.prepare('SELECT profile_snapshot FROM containment_erasures WHERE id = ?').get(id) as { profile_snapshot: string | null } | undefined;
    if (r === undefined || r.profile_snapshot === null) return null;
    try {
      const parsed: unknown = JSON.parse(r.profile_snapshot);
      return typeof parsed === 'object' && parsed !== null && typeof (parsed as { id?: unknown }).id === 'string' ? parsed as ApiProfile : 'unreadable';
    } catch {
      return 'unreadable';
    }
  }

  /**
   * Steps (2) and (3). `waiting` while a bulk run it stopped still holds its lease, until
   * {@link BULK_LEASE_WAIT_MS} from the mark; `null` once the run stands at `enumerated`.
   */
  private async enumerate(id: string, row: ContainmentErasureRow): Promise<AttemptEnd | null> {
    await this.seams.afterMark?.(id);
    // (2) Stop what runs in the containers, and the connection's own refresh and connect.
    this.advance(id, 'aborting');
    await this.abortRunning(row);
    // And the bulk runs, over the containers read again as well, as step (3) takes them.
    const bulkRuns = [...new Set([...row.containers.bulkRuns, ...this.containersOf(row.kind, row.connectionId).bulkRuns])].sort();
    if (this.disarmBulk(id, bulkRuns, row.markedAt)) return { kind: 'waiting', step: 'bulk' };
    // (3) The containers again: the trigger refused every new row and the copy follows only
    // engine rows, so this is what (1) froze. Taken as the union all the same, so nothing read
    // here is lost to the record.
    const again = this.containersOf(row.kind, row.connectionId);
    const frozen = row.containers;
    const union: ErasureContainers = {
      threads: [...new Set([...frozen.threads, ...again.threads])].sort(),
      bulkRuns: [...new Set([...frozen.bulkRuns, ...again.bulkRuns])].sort(),
    };
    if (union.threads.length !== frozen.threads.length || union.bulkRuns.length !== frozen.bulkRuns.length) {
      process.stderr.write(`[lynox] containment erasure ${id}: the containers read again hold more than the mark froze\n`);
      this.writeContainers(id, union);
    }
    this.advance(id, 'enumerated');
    return null;
  }

  /**
   * Step (2) for bulk runs. Each trigger nobody holds is removed, so it cannot start the run
   * again; a run whose trigger is held is asked to stop (a write) and its preview halted (a
   * read), and the run waits for the lease to go: a loop that writes on would write into rows
   * the sinks delete. True while one is still held and the wait has time left. Past it the sinks
   * delete the triggers anyway, which fences the loop's later records. Then the runs it cannot
   * confirm as rolled back are counted for the owner (`bulk-stop`, `bulkRunsNotRolledBack`).
   */
  private disarmBulk(id: string, bulkRuns: readonly string[], markedAt: string): boolean {
    const fence = this.deps.bulk?.() ?? null;
    if (fence === null || bulkRuns.length === 0) return false;
    const now = this.deps.now?.() ?? new Date();
    const nowIso = now.toISOString();
    const held = bulkRuns.filter((runId) =>
      bulkTriggerIds(runId).map((t) => fence.triggers.removeIdle(t, nowIso)).includes('held'));
    const stopped = [...new Set([...(this.readSinks(id)[BULK_STOP]?.stopped ?? []), ...held])].sort();
    // Recorded before the stop: a crash after it still finds the run among the stopped.
    if (held.length > 0) this.writeSink(id, BULK_STOP, { state: 'pending', count: stopped.length, stopped });
    for (const runId of held) fence.ledger?.stop(runId);
    const waitLeft = now.getTime() < Date.parse(markedAt) + BULK_LEASE_WAIT_MS;
    if (held.length > 0 && waitLeft) return true;
    // A run still held cannot be confirmed; any other by what it left in the target.
    const notRolledBack = bulkRuns.filter((runId) => held.includes(runId) || (fence.ledger?.leftWrites(runId) ?? false)).length;
    if (stopped.length > 0 || notRolledBack > 0) {
      this.writeSink(id, BULK_STOP, { state: 'done', count: stopped.length, stopped, notRolledBack });
    }
    return false;
  }

  /**
   * Before the sinks delete the queued mails: true while one of them is being sent
   * (`approvalsInFlight`), so a send that happens keeps its outcome until the executor records it.
   * Bounded by the claim's own stale time. The mails waited on are recorded, and counted for the
   * owner once none is being sent (`approvalsRemovedAfterSending`). One claimed after this check
   * fails the sink's step, and the next attempt waits for it here.
   */
  private awaitApprovals(id: string, ids: ContainedSinkIds): boolean {
    const now = (this.deps.now?.() ?? new Date()).getTime();
    const flying = approvalsInFlight(this.deps.db, ids, now);
    const before = this.readSinks(id)[APPROVALS_WAIT];
    const held = [...new Set([...(before?.held ?? []), ...flying])].sort();
    if (held.length === 0) return false;
    this.writeSink(id, APPROVALS_WAIT, { state: flying.length > 0 ? 'pending' : 'done', count: held.length, held });
    return flying.length > 0;
  }

  /**
   * Before anything is deleted: records the plans whose runs carry what the sinks erase (a plan
   * they delete, or one that runs a workflow they delete) in `erased_plans`, and their count in
   * `ERASED_PLANS`, in one transaction. From then on the queue refuses a mail that names one of
   * them, filed or approved, and the sinks remove the ones queued, by this record. The record only
   * grows; a plan it holds is never released. It is not read from the progress record, so a
   * progress record that does not read loses no plan. The step lists them too (`held`): an image
   * from before the table reads them there, if one is put back. What that list holds is taken into
   * the table as well, and only ever added: an image put back may have recorded a plan there alone,
   * and the list is then written anew from the table. The saved workflows the sinks delete go into
   * `erased_workflows` in the same transaction: from then on no run of one starts or takes another
   * step, from a chat, the library or another run (`run-source.ts`).
   */
  private recordErasedPlans(id: string, ids: ContainedSinkIds): void {
    const { planIds, only } = containedPlanRows(this.deps.db, ids.threads);
    this.deps.db.transaction(() => {
      recordErasedWorkflowIds(this.deps.db, id, only.filter((r) => r.kind === 'workflow').map((r) => r.id));
      const before = this.readSinks(id)[ERASED_PLANS]?.held ?? [];
      recordErasedPlanIds(this.deps.db, id, [...planIds, ...before]);
      const held = plansOfErasure(this.deps.db, id);
      if (held.length === before.length && held.every((p, i) => p === before[i])) return;
      this.writeSink(id, ERASED_PLANS, { state: 'done', count: held.length, held });
    })();
  }

  /**
   * A run of a plan the record holds has a chat of its own, which no store connection contains,
   * so step (2) does not reach it: it may still be going and carry what the sinks erase into a
   * table, a report or the web. Before the sinks delete, the run of each such plan in this
   * process is asked to stop, by the plan's id. Every poll asks again: a run in a phase that
   * reads no abort yet, and a run of the plan that started after one stopped, are asked too,
   * until no run of them is left or the wait runs out.
   */
  private async stopErasedPlanRuns(id: string): Promise<void> {
    const runs = this.deps.planRuns?.() ?? null;
    const held = plansOfErasure(this.deps.db, id);
    if (runs === null || held.length === 0) return;
    const running = (): string[] => held.filter((planId) => runs.isPlanRunning(planId));
    await waitUntil(() => {
      const now = running();
      if (now.length > 0) runs.stopPlanRuns(now);
      return now.length === 0;
    }, this.deps.waitBoundMs ?? ERASURE_WAIT_BOUND_MS);
    const left = running().length;
    if (left > 0) process.stderr.write(`[lynox] containment erasure ${id}: ${String(left)} run(s) of a recorded plan still going after the wait\n`);
  }

  /** Records how many plans and workflows a contained chat wrote into the erasure keeps (`plansKept`). Read before the sinks delete. */
  private countKeptPlans(id: string, ids: ContainedSinkIds): void {
    const { kept } = containedPlanRows(this.deps.db, ids.threads);
    if (kept > 0 || this.readSinks(id)[PLANS_KEPT] !== undefined) this.writeSink(id, PLANS_KEPT, { state: 'done', count: kept });
  }

  /**
   * Names in the record what sink `name` left for the owner (`kept`), joined with what it named
   * before; its state and count stay. Called by the sink inside its own transaction on this
   * connection, so the names are recorded with the change that leaves them.
   */
  private recordKept(id: string, name: string, ids: readonly string[]): void {
    const before = this.readSinks(id)[name];
    const kept = [...new Set([...(before?.kept ?? []), ...ids])].sort();
    this.writeSink(id, name, { ...(before ?? { state: 'pending', count: 0 }), kept });
  }

  private writeSink(id: string, name: string, state: ErasureSinkState): void {
    const now = this.readSinks(id);
    now[name] = state;
    this.deps.db.prepare('UPDATE containment_erasures SET sinks_json = ? WHERE id = ?').run(JSON.stringify(now), id);
  }

  /**
   * Step (4): the contents, through the sinks, from the record's ids. Every attempt walks
   * history.db again from the record's chats and joins what it finds with `derived_json`, the
   * ids recorded so far, which only grows: a workflow of a chat still going between two attempts
   * may have reached more runs. Each sink's state records the ids it ran over (`covered`); a sink
   * whose record covers every id it reads now is not run again, any other runs over all of them.
   * So a finished erasure re-attempted while a workflow of its chats still runs erases the runs
   * that workflow added since, and nothing else. The run stops with its mark set while any sink
   * is `pending`.
   */
  private async erase(id: string): Promise<AttemptEnd> {
    const row = this.read(id);
    const registry = this.deps.sinks?.() ?? null;
    const historyDb = this.deps.historyDb?.() ?? null;
    if (row === undefined || registry === null || historyDb === null) return { kind: 'pending', step: 'reach' };
    const { eraseThreads, threadErasureIds, unionIds, covers } = await import('./thread-erasure.js');
    // Read, joined with what the record holds, and recorded as what is to be erased.
    const derive = (): ContainedSinkIds => {
      const fresh = threadErasureIds(historyDb, row.containers.threads, row.containers.bulkRuns);
      const recorded = this.readDerived(id);
      const derived = recorded === null ? fresh : unionIds(recorded, fresh);
      this.deps.db.prepare('UPDATE containment_erasures SET derived_json = ? WHERE id = ?').run(JSON.stringify(derived), id);
      return derived;
    };
    let first: ContainedSinkIds;
    try { first = derive(); } catch {
      process.stderr.write(`[lynox] containment erasure ${id}: the reach step stopped; the mark stays and the next attempt resumes it\n`);
      return { kind: 'pending', step: 'reach' };
    }
    const sinks = this.readSinks(id);
    const covered: Record<string, SinkCoverage> = {};
    for (const [name, st] of Object.entries(sinks)) if (st.state === 'done' && st.covered !== undefined) covered[name] = st.covered;
    const allCovered = registry.all().every((s) => covers(s, covered[s.name], first));
    if (allCovered && phaseNo(row.phase) >= phaseNo('history_done')) return { kind: 'done' };
    this.recordErasedPlans(id, first);
    await this.stopErasedPlanRuns(id);
    if (this.awaitApprovals(id, first)) return { kind: 'waiting', step: 'approvals' };
    this.countKeptPlans(id, first);
    const record = (outcomes: readonly ContainedSinkOutcome[]): void => {
      const now = this.readSinks(id);
      for (const o of outcomes) {
        // What a step left for the owner stays named, also after an attempt that found nothing more to leave.
        const kept = o.state === 'done' && o.kept !== undefined ? [...new Set([...(now[o.name]?.kept ?? []), ...o.kept])].sort() : now[o.name]?.kept;
        now[o.name] = {
          state: o.state === 'done' ? 'done' : 'pending', count: o.count,
          ...(o.state === 'done' ? { covered: o.covered } : {}), ...(kept !== undefined ? { kept } : {}),
        };
      }
      this.deps.db.prepare('UPDATE containment_erasures SET sinks_json = ? WHERE id = ?').run(JSON.stringify(now), id);
    };
    const phaseOf = { own: 'own_done', engine: 'engine_done', history: 'history_done' } as const;
    const result = await eraseThreads(registry, { history: historyDb, engine: this.deps.db }, {
      kind: row.kind, connectionId: row.connectionId, containerIds: derive,
      recordKept: (sink, ids) => this.recordKept(id, sink, ids),
    }, {
      covered,
      onStage: (stage, outcomes) => {
        record(outcomes);
        this.advance(id, phaseOf[stage]);
        this.seams.afterStage?.(id, stage);
      },
    });
    this.seams.afterSinks?.(id);
    record(result.sinks);
    if (!result.ok) {
      process.stderr.write(`[lynox] containment erasure ${id}: the ${result.stage} step stopped; the mark stays and the next attempt resumes it\n`);
      const failedOwn = result.sinks.find((o) => o.state === 'failed');
      return { kind: 'pending', step: failedOwn?.name ?? result.stage };
    }
    const pending = result.sinks.filter((o) => o.state === 'failed').map((o) => o.name);
    if (pending.length > 0) {
      process.stderr.write(`[lynox] containment erasure ${id}: ${pending.join(', ')} still pending; the mark stays\n`);
      return { kind: 'pending', step: pending[0]! };
    }
    // Every sink is done only when each covers the ids as they are now: one a stage skipped
    // because it had nothing due is covered already.
    const done = this.readSinks(id);
    const short = registry.all().find((s) => !covers(s, done[s.name]?.state === 'done' ? done[s.name]?.covered : undefined, result.ids));
    if (short !== undefined) return { kind: 'pending', step: short.name };
    return { kind: 'done' };
  }

  /** The record's sink states. A list that cannot be read reads as nothing done. */
  readSinks(id: string): Record<string, ErasureSinkState> {
    const r = this.deps.db.prepare('SELECT sinks_json FROM containment_erasures WHERE id = ?').get(id) as { sinks_json: string } | undefined;
    const out: Record<string, ErasureSinkState> = {};
    try {
      const parsed = JSON.parse(r?.sinks_json ?? '{}') as Record<string, { state?: unknown; count?: unknown; covered?: unknown; kept?: unknown; blocking?: unknown; stopped?: unknown; notRolledBack?: unknown; held?: unknown; since?: unknown }>;
      const names = (x: unknown): string[] | undefined => (Array.isArray(x) ? x.filter((n): n is string => typeof n === 'string') : undefined);
      for (const [k, v] of Object.entries(parsed)) {
        const covered = coverageFrom(v.covered);
        const kept = names(v.kept);
        const blocking = names(v.blocking);
        out[k] = {
          state: v.state === 'done' ? 'done' : 'pending', count: typeof v.count === 'number' ? v.count : 0,
          ...(covered !== undefined ? { covered } : {}), ...(kept !== undefined ? { kept } : {}),
          ...(blocking !== undefined ? { blocking } : {}),
          ...(names(v.stopped) !== undefined ? { stopped: names(v.stopped) } : {}),
          ...(typeof v.notRolledBack === 'number' ? { notRolledBack: v.notRolledBack } : {}),
          ...(names(v.held) !== undefined ? { held: names(v.held) } : {}),
          ...(typeof v.since === 'string' ? { since: v.since } : {}),
        };
      }
    } catch { /* nothing done */ }
    return out;
  }

  /** The ids the record derived before the deletion, or `null` while none are recorded. */
  private readDerived(id: string): ContainedSinkIds | null {
    const r = this.deps.db.prepare('SELECT derived_json FROM containment_erasures WHERE id = ?').get(id) as { derived_json: string } | undefined;
    try {
      const parsed = JSON.parse(r?.derived_json ?? '{}') as Partial<Record<keyof ContainedSinkIds, unknown>>;
      if (!Array.isArray(parsed.threads)) return null;
      const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
      return { threads: ids(parsed.threads), bulkRuns: ids(parsed.bulkRuns), runs: ids(parsed.runs), pipelines: ids(parsed.pipelines), workflows: ids(parsed.workflows) };
    } catch {
      return null;
    }
  }

  /** Step (2): the chat turns in the containers, a refresh and a connect of the connection, each bounded. */
  private async abortRunning(row: ContainmentErasureRow): Promise<void> {
    const bound = this.deps.waitBoundMs ?? ERASURE_WAIT_BOUND_MS;
    const runs = this.deps.runs?.() ?? null;
    const aborted = runs?.abortThreads(row.containers.threads, 'run_stopped') ?? [];
    for (const threadId of row.containers.threads) {
      try { this.stopThread?.(threadId); } catch { /* best-effort: the abort above is the stop */ }
    }
    if (runs !== null) await waitUntil(() => aborted.every((runId) => !runs.isActive(runId)), bound);
    // Imported here: the refresh module reaches the whole http tool, which the import route's
    // read of this module does not need.
    const { storeConnectsInFlight, storeRefreshInFlight } = await import('./store-token-refresh.js');
    const refresh = storeRefreshInFlight(row.connectionId);
    if (refresh !== undefined) await Promise.race([refresh.then(() => undefined, () => undefined), delay(bound)]);
    // Past the bound the run goes on; a connect still out then finds the mark before it stores.
    await waitUntil(() => storeConnectsInFlight(row.connectionId) === 0, bound);
  }
}

function toRow(r: StoredRow): ContainmentErasureRow {
  let containers: ErasureContainers = { threads: [], bulkRuns: [] };
  try {
    const parsed = JSON.parse(r.containers_json) as { threads?: unknown; bulkRuns?: unknown };
    const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    containers = { threads: ids(parsed.threads), bulkRuns: ids(parsed.bulkRuns) };
  } catch { /* an unreadable list reads as empty; the run reads the containers again in step 3 */ }
  const phase = (CONTAINMENT_ERASURE_PHASES as readonly string[]).includes(r.phase) ? r.phase as ContainmentErasurePhase : 'marked';
  const state = r.state === 'failed' || r.state === 'done' ? r.state : 'running';
  return { id: r.id, kind: r.kind, connectionId: r.connection_id, phase, state, failedStep: r.failed_step, markedAt: r.marked_at, releasedAt: r.released_at, containers };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    // run-group-starter: a bounded wait inside the erasure's own run; it sends nothing and reports no spend.
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/** Resolves once `done()` holds, or after `boundMs`, polling. Also the chat delete's wait for its runs (`DELETE /api/threads/:id`). */
export async function waitUntil(done: () => boolean, boundMs: number): Promise<void> {
  const until = Date.now() + boundMs;
  while (!done() && Date.now() < until) await delay(Math.min(POLL_MS, Math.max(0, until - Date.now())));
}

// owner text: an erasure that kept subjects the store's chats wrote into, to be checked by hand.
export function storeErasureHandStepText(kept: number, provisioned: boolean = isProvisionedInstance()): string {
  const head = `The automatic part of the erasure is finished, but it is not complete: ${String(kept)} ${kept === 1 ? 'subject was' : 'subjects were'} kept because other data still uses ${kept === 1 ? 'it' : 'them'}, and ${kept === 1 ? 'it' : 'each'} may still carry names, aliases or details from the store.`;
  const managed = kept === 1
    ? 'Within 30 days, ask lynox support to remove the store\'s names, aliases and details from it, giving the id listed here.'
    : 'Within 30 days, ask lynox support to remove the store\'s names, aliases and details from each, giving the ids listed here.';
  const selfHosted = 'lynox cannot remove these from inside the app yet. Within 30 days, stop lynox and make a backup of its data first. '
    + `Then, in your instance's engine.db, remove the store's names, aliases and details from ${kept === 1 ? 'the subject with the id' : 'each subject with an id'} listed here: `
    + 'in the subjects table and in its detail tables, such as people and organizations. Encrypted detail columns can only be cleared there, not read.';
  return `${head} ${provisioned ? managed : selfHosted}`;
}

/**
 * The first part of every erasure sweep: a cleanup pass over the profile directory, then, once it is
 * empty, the runs that ended failed at the `files` step go on ({@link ContainmentErasure.resumeHeldAtFiles}).
 * Runs before the sweep resumes the open runs, so a run resumed here is not started twice. Never throws.
 */
export function sweepFlatFiles(store: Pick<ApiStore, 'flatFilesPass'> | null, erasure: Pick<ContainmentErasure, 'resumeHeldAtFiles'> | null): void {
  try {
    const files = store?.flatFilesPass();
    if (files !== undefined && files.listed && files.entries === 0) erasure?.resumeHeldAtFiles();
  } catch (err: unknown) {
    process.stderr.write(`[lynox] profile file cleanup failed: ${err instanceof Error ? err.name : 'error'}\n`);
  }
}

/** A stored time as the UTC day it falls on (`YYYY-MM-DD`); throws on a value that is no time. */
function utcDay(at: string): string {
  return new Date(at).toISOString().slice(0, 10);
}

/** Which runs are open, as 16 hex characters: equal for the same ids, different once one opens or ends. */
function openSetDigest(ids: readonly string[]): string {
  const h = createHash('sha256');
  for (const id of ids) h.update(`${String(id.length)}:${id};`);
  return h.digest('hex').slice(0, 16);
}

/**
 * Which connection a finished erasure was, as the control plane may keep it (`StoreErasureDone.conn`):
 * 16 hex characters of an HMAC keyed with the instance's admin secret, so a reader without the secret
 * cannot confirm a guessed connection id. Null without a secret (a self-hosted instance).
 */
export function storeErasureConnDigest(connectionId: string, adminSecret: string | null | undefined): string | null {
  if (adminSecret === undefined || adminSecret === null || adminSecret === '') return null;
  const key = createHmac('sha256', adminSecret).update(STORE_ERASURE_CONN_LABEL).digest();
  return createHmac('sha256', key).update(connectionId).digest('hex').slice(0, 16);
}

/**
 * Whether erasures of store connections wait on the profile files from before engine.db, for the
 * control plane (`GET /api/admin/store-erasure/files`). One read transaction over both tables, so the
 * counts and days agree with each other:
 * - held: an unreleased run that ended failed at the `files` step, or whose `flat-files` entry is
 *   pending; `runs` counts them and `since` is the earliest one's mark day;
 * - open: every unreleased run, at any step, failed or running; `open_set` digests their ids in
 *   order, so a run replaced on the same day shows without naming a run or a time;
 * - `left_count`/`left_code` from the import's state row only (the last recorded pass), never from a
 *   pass this process keeps in memory; `0` and null without that row;
 * - done: the newest finished runs, their id, the connection's keyed digest and the day, so the
 *   control plane keeps a record of them outside this database (a restore replaces it).
 * Throws when either table cannot be read: the route answers 503, never zeros.
 */
export function storeErasureFilesStatus(db: Database.Database, adminSecret?: string | null): StoreErasureFilesStatus {
  return db.transaction((): StoreErasureFilesStatus => {
    const held = db.prepare(
      `SELECT COUNT(*) AS n, MIN(marked_at) AS since FROM containment_erasures
       WHERE released_at IS NULL
         AND (failed_step = 'files' OR (json_valid(sinks_json) AND json_extract(sinks_json, '$."flat-files".state') = 'pending'))`,
    ).get() as { n: number; since: string | null };
    const open = db.prepare('SELECT COUNT(*) AS n, MIN(marked_at) AS since FROM containment_erasures WHERE released_at IS NULL')
      .get() as { n: number; since: string | null };
    const openIds = (db.prepare('SELECT id FROM containment_erasures WHERE released_at IS NULL ORDER BY id')
      .all() as Array<{ id: string }>).map((r) => r.id);
    const left = db.prepare('SELECT left_count, left_code FROM api_flat_import WHERE id = 1')
      .get() as { left_count: number; left_code: string | null } | undefined;
    const leftCount = left !== undefined && Number.isSafeInteger(left.left_count) && left.left_count >= 0 ? left.left_count : 0;
    const leftCode = left === undefined || left.left_code === null ? null : isStoreErasureLeftCode(left.left_code) ? left.left_code : 'error';
    const doneRows = db.prepare(
      "SELECT id, connection_id, done_at FROM containment_erasures WHERE state = 'done' AND julianday(done_at) IS NOT NULL ORDER BY done_at DESC, id LIMIT ?",
    ).all(STORE_ERASURE_DONE_MAX) as Array<{ id: string; connection_id: string; done_at: string }>;
    // A finish time that is no time leaves that one entry out, before the limit so it takes no place:
    // a done row is never deleted, so a throw here would keep the whole answer at 503 for good.
    const done: StoreErasureDone[] = doneRows.flatMap((r) => {
      const t = Date.parse(r.done_at);
      return Number.isNaN(t) ? [] : [{ id: r.id, conn: storeErasureConnDigest(r.connection_id, adminSecret), day: new Date(t).toISOString().slice(0, 10) }];
    });
    return {
      held: held.n > 0,
      since: held.n > 0 && held.since !== null ? utcDay(held.since) : null,
      runs: held.n,
      open_runs: open.n,
      open_since: open.n > 0 && open.since !== null ? utcDay(open.since) : null,
      open_set: openIds.length > 0 ? openSetDigest(openIds) : null,
      left_count: leftCount,
      left_code: leftCode,
      done,
    };
  })();
}

// owner text: a store connection's removal that waits on profile files from before engine.db.
export function storeErasureFilesText(count: number, provisioned: boolean = isProvisionedInstance()): string {
  const entries = count === 1 ? 'one entry' : `${String(count)} entries`;
  const head = `The removal of this store connection is not finished: the API profile directory (apis/) holds ${entries} from before the move to engine.db that lynox cannot tell apart from this connection's profile. `
    + 'Until it is finished, no backup can be restored and no migration imported on this instance. '
    + 'It goes on by itself once the directory is empty. lynox removes on its own each file that is a copy of a stored or a removed connection. The others stay until you discard them on the API connections page.';
  return provisioned
    ? `${head} lynox is told that the removal waits on these files, and checks within 30 days what in them belongs to this connection.`
    : `${head} Nobody else is told on a self-hosted instance: check the entries, then discard them.`;
}

// owner text: a migration import while a store connection is being erased.
export function storeErasureImportRefusal(provisioned: boolean = isProvisionedInstance(), failed = false): string {
  if (failed) return `${STORE_ERASURE_FAILED_HEAD}, and an import would replace that erasure's record. Nothing was imported or changed. ${STORE_ERASURE_RETRY_ASK} Once the erasure is through, import again.`;
  const head = 'lynox is erasing the data of a store connection on this instance, and an import would replace that erasure\'s record. Nothing was imported or changed. Import again once the erasure has finished.';
  return provisioned ? `${head} If it does not finish, ask lynox support.` : head;
}

/**
 * Whether the owner can reach the retry of a failed erasure from the app. Until that way existed the
 * erasure's view named neither the day its last local backup goes nor the retry: a sentence must not
 * send the owner down a way they cannot see. The way is the chat: `api_setup` `retry_erasure`, the
 * owner's only, as the start of the erasure is.
 */
export const ERASURE_RETRY_REACHABLE: boolean = true;

// owner text: how the texts for an erasure that failed and keeps its mark begin.
const STORE_ERASURE_FAILED_HEAD = "A store connection's erasure on this instance failed and has stopped";
// owner text: the way on from an erasure that failed, the same on every instance.
const STORE_ERASURE_RETRY_ASK = 'Ask lynox in the chat to start it again.';

// owner text: the last local backup goes at its age limit while a store connection's erasure stays failed.
export function lastBackupGoesText(goesAt: Date): string {
  return `On ${goesAt.toISOString().slice(0, 10)}, lynox deletes this instance's last local backup. lynox makes no new one until the erasure of the store data is through, or the backup would carry that data on. The erasure failed and has stopped. Ask lynox in the chat to start it again. Once it is through, lynox makes backups again.`;
}

/**
 * What the erasure's view adds for its owner about the last local backup: only on an instance the
 * hosting provisioned, whose backups are bound; only for an erasure that ended failed and keeps its
 * mark, which holds the fresh backup back until the owner starts it again (one whose settings could
 * not be read is released at once and holds nothing back); only while that backup has not gone yet;
 * and only once the retry is reachable ({@link ERASURE_RETRY_REACHABLE}). `goesAt` is asked last:
 * it reads the backups.
 */
export function lastBackupNotice(
  view: Pick<ContainmentErasureView, 'state' | 'failedStep'>,
  goesAt: () => Date | null,
  provisioned: boolean,
  now: Date,
  reachable: boolean = ERASURE_RETRY_REACHABLE,
): { readonly lastBackupGoesAt: string; readonly lastBackupNote: string } | null {
  if (!reachable || !provisioned || view.state !== 'failed' || view.failedStep === 'profile_unreadable') return null;
  const at = goesAt();
  if (at === null || at <= now) return null;
  return { lastBackupGoesAt: at.toISOString(), lastBackupNote: lastBackupGoesText(at) };
}

// owner text: a backup refused while a store connection's data is being erased.
export function storeErasureBackupRefusal(provisioned: boolean = isProvisionedInstance(), failed = false): string {
  if (failed) return `${STORE_ERASURE_FAILED_HEAD}, and a backup would carry that data on. No backup was made. ${STORE_ERASURE_RETRY_ASK} Once the erasure is through, lynox makes backups again.`;
  const head = 'lynox is erasing the data of a store connection on this instance, and a backup would carry that data on past the erasure. No backup was made. lynox makes backups again once the erasure has finished.';
  return provisioned ? `${head} If it does not finish, ask lynox support.` : head;
}

// owner text: a backup restore refused while a store connection's data is being erased.
export function storeErasureRestoreRefusal(provisioned: boolean = isProvisionedInstance(), failed = false): string {
  if (failed) return `${STORE_ERASURE_FAILED_HEAD}, and a restore would replace that erasure's record. Nothing was restored or changed. ${STORE_ERASURE_RETRY_ASK} Once the erasure is through, restore again.`;
  const head = 'lynox is erasing the data of a store connection on this instance, and a restore would replace that erasure\'s record. Nothing was restored or changed. Restore again once the erasure has finished.';
  return provisioned ? `${head} If it does not finish, ask lynox support.` : head;
}

/**
 * Whether the engine.db file at `path` holds an open erasure mark. Read-only, for the migration
 * import before it replaces the file. A file that is not there, or predates the table, holds none;
 * a file that exists but cannot be read counts as holding one.
 */
export function erasureOpenInFile(path: string): boolean {
  return erasureMarkInFile(path) !== 'none';
}

/**
 * What a backup compares before and after its copy: null while a mark is open or the file cannot be
 * read, else how many erasures the file has recorded and the last one's row. An erasure that was
 * marked and released while the copy was made changes it.
 */
export function erasureStampInFile(path: string): string | null {
  if (!existsSync(path)) return 'none';
  let db: Database.Database | null = null;
  try {
    db = new BetterSqlite3(path, { readonly: true, fileMustExist: true });
    const row = db.prepare('SELECT COUNT(*) AS n, MAX(rowid) AS last, SUM(released_at IS NULL) AS open FROM containment_erasures').get() as { n: number; last: number | null; open: number | null };
    return (row.open ?? 0) > 0 ? null : `${String(row.n)}:${String(row.last)}`;
  } catch (err) {
    return err instanceof Error && err.message === 'no such table: containment_erasures' ? 'none' : null;
  } finally {
    try { db?.close(); } catch { /* read-only handle */ }
  }
}

/**
 * Whether the engine.db file at `path` holds a mark whose erasure ended failed: the owner has to start
 * it again, and a refusal says so instead of telling them to wait. Read-only; a file that is not
 * there or cannot be read answers false, and the refusal keeps the text for an erasure under way.
 */
export function erasureFailedInFile(path: string): boolean {
  if (!existsSync(path)) return false;
  let db: Database.Database | null = null;
  try {
    db = new BetterSqlite3(path, { readonly: true, fileMustExist: true });
    return db.prepare("SELECT 1 FROM containment_erasures WHERE released_at IS NULL AND state = 'failed' LIMIT 1").get() !== undefined;
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch { /* read-only handle */ }
  }
}

/** The same with an open mark and an unreadable file told apart, for a caller that names the cause. */
export function erasureMarkInFile(path: string): 'open' | 'none' | 'unreadable' {
  if (!existsSync(path)) return 'none';
  let db: Database.Database | null = null;
  try {
    db = new BetterSqlite3(path, { readonly: true, fileMustExist: true });
    return db.prepare('SELECT 1 FROM containment_erasures WHERE released_at IS NULL LIMIT 1').get() !== undefined ? 'open' : 'none';
  } catch (err) {
    return err instanceof Error && err.message === 'no such table: containment_erasures' ? 'none' : 'unreadable';
  } finally {
    try { db?.close(); } catch { /* read-only handle */ }
  }
}

/** A recorded coverage, or `undefined` when it is missing or not a map of string lists. */
function coverageFrom(v: unknown): SinkCoverage | undefined {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, readonly string[]> = {};
  for (const k of ['threads', 'bulkRuns', 'runs', 'pipelines', 'workflows'] as const) {
    const list = (v as Record<string, unknown>)[k];
    if (list === undefined) continue;
    if (!Array.isArray(list) || !list.every((x) => typeof x === 'string')) return undefined;
    out[k] = list as string[];
  }
  return out;
}
