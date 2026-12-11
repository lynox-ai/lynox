import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import BetterSqlite3 from 'better-sqlite3';
import type Database from 'better-sqlite3';
import type { ApiStore } from './api-store.js';
import type { Containment } from './containment.js';
import type { ContainmentMirror } from './history-markers.js';
import { ERASURE_DEADLINE_MS } from './connection-erasure.js';
import { presetStoreHost } from './oauth-presets.js';
import { runOutsideGroup } from './run-group.js';
import { isProvisionedInstance } from './wire-capture.js';
import type { PromptClosedReason } from './prompt-store.js';
import type { SecretStoreLike } from '../types/index.js';

/**
 * The erasure of what one store connection's containers hold, when the owner removes the
 * connection: engine.db's `containment_erasures` (v92), one row per run. This module is its only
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
 * connection. (3) The containers read again; they equal what (1) froze. What follows (4: delete
 * the contents, 5: remove the profile and purge its tokens, 6: release) is not built yet, and the
 * run stops at `enumerated` with its mark set.
 *
 * ONE RUNNER PER ROW. `begin`, the boot's resume, the sweep and a retry all go through
 * {@link ContainmentErasure.runOnce}, which hands back the run already going. Every phase write
 * only moves forward (`phase_no`).
 */

/** The phases of a run, in order; `phase_no` is the index. */
export const CONTAINMENT_ERASURE_PHASES = [
  'marked', 'aborting', 'enumerated', 'history_done', 'engine_done', 'own_done',
  'profile_removed', 'vault_purged', 'released', 'done',
] as const;
export type ContainmentErasurePhase = typeof CONTAINMENT_ERASURE_PHASES[number];

/** The position of a phase, as `phase_no` stores it. */
export function phaseNo(phase: ContainmentErasurePhase): number {
  return CONTAINMENT_ERASURE_PHASES.indexOf(phase);
}

/** How long the run waits on each thing it stops (a chat turn, a refresh, a connect). Proposed, not measured. */
export const ERASURE_WAIT_BOUND_MS = 60_000;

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

/** What the run stops: the engine's chat turns, and the server's own hold on a thread. */
export interface ErasureRunStopper {
  abortThreads(threadIds: readonly string[], reason: PromptClosedReason): string[];
  isActive(runId: string): boolean;
}

export interface ContainmentErasureDeps {
  readonly db: Database.Database;
  readonly mirror: ContainmentMirror | null;
  readonly apiStore: () => Pick<ApiStore, 'storedProfile' | 'deleteRefusal' | 'unreadableSourceOf'> | null;
  readonly containment: () => Pick<Containment, 'namesConnection'> | null;
  readonly secretStore: () => SecretStoreLike | null;
  readonly runs?: (() => ErasureRunStopper | null) | undefined;
  /** {@link ERASURE_WAIT_BOUND_MS} unless a test shortens it. */
  readonly waitBoundMs?: number | undefined;
  readonly now?: (() => Date) | undefined;
}

/** Points a test can step in at. Never set in production. */
export interface ContainmentErasureSeams {
  /** Between the preconditions and the mark, inside the block that does not yield. */
  betweenPreAndMark?: (() => void) | undefined;
  /** After the mark is committed and before the containers are read again. */
  afterMark?: ((id: string) => void | Promise<void>) | undefined;
  /** After each phase write, with the phase the row holds now. */
  onPhase?: ((id: string, phase: ContainmentErasurePhase) => void) | undefined;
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
    if (!containmentErasureEnabled()) return { kind: 'off' };
    const open = this.openRowId(kind, connectionId);
    if (open !== null) return { kind: 'existing', id: open };
    const unreadableRecord = this.unreadableRecordId(kind, connectionId);
    if (unreadableRecord !== null) return { kind: 'existing', id: unreadableRecord };
    const apiStore = this.deps.apiStore();
    if (!isStoreProfileId(apiStore, this.deps.containment(), connectionId)) return { kind: 'not_store' };
    const profile = apiStore?.storedProfile(connectionId);
    if (profile === undefined && apiStore !== null && apiStore.unreadableSourceOf(connectionId) !== null) {
      // The profile under this id could not be read: whose tokens it names, and what its delete
      // would purge, cannot be told. Nothing is marked or erased; the record says so.
      return { kind: 'unreadable', id: this.writeUnreadableRecord(kind, connectionId) };
    }
    const refusal = profile === undefined || apiStore === null ? null : apiStore.deleteRefusal(profile, this.deps.secretStore(), 'owner');
    if (refusal !== null) return { kind: 'refused', text: refusal };
    this.seams.betweenPreAndMark?.();
    // E6:mark
    const id = this.mark(kind, connectionId);
    void this.runOnce(id);
    return { kind: 'started', id };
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

  /** Resume every running row (the boot and the sweep). Rows already going are not started twice. */
  resumeOpen(): Promise<void> {
    const ids = (this.deps.db.prepare("SELECT id FROM containment_erasures WHERE state = 'running' ORDER BY marked_at").all() as Array<{ id: string }>).map((r) => r.id);
    return Promise.all(ids.map((id) => this.runOnce(id))).then(() => undefined);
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
    const engine = this.deps.db.prepare(
      'SELECT container_kind, container_id FROM contained WHERE kind = ? AND connection_id = ?',
    ).all(kind, connectionId) as Array<{ container_kind: string; container_id: string }>;
    const threads = new Set(engine.filter((r) => r.container_kind === 'thread').map((r) => r.container_id));
    for (const t of this.deps.mirror?.threadsFor(kind, connectionId) ?? []) threads.add(t);
    const bulkRuns = new Set(engine.filter((r) => r.container_kind === 'bulk_run').map((r) => r.container_id));
    return { threads: [...threads].sort(), bulkRuns: [...bulkRuns].sort() };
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
    if (phaseNo(row.phase) >= phaseNo('enumerated')) return;
    await this.seams.afterMark?.(id);
    // (2) Stop what runs in the containers, and the connection's own refresh and connect.
    this.advance(id, 'aborting');
    await this.abortRunning(row);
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
    // The deletion, the profile's removal and the release are not built yet: the mark stays.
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

/** Resolves once `done()` holds, or after `boundMs`, polling. */
async function waitUntil(done: () => boolean, boundMs: number): Promise<void> {
  const until = Date.now() + boundMs;
  while (!done() && Date.now() < until) await delay(Math.min(POLL_MS, Math.max(0, until - Date.now())));
}

// owner text: a migration import while a store connection is being erased.
export function storeErasureImportRefusal(provisioned: boolean = isProvisionedInstance()): string {
  const head = 'lynox is erasing the data of a store connection on this instance, and an import would replace that erasure\'s record. Nothing was imported or changed. Import again once the erasure has finished.';
  return provisioned ? `${head} If it does not finish, ask lynox support.` : head;
}

// owner text: a backup restore refused while a store connection's data is being erased.
export function storeErasureRestoreRefusal(provisioned: boolean = isProvisionedInstance()): string {
  const head = 'lynox is erasing the data of a store connection on this instance, and a restore would replace that erasure\'s record. Nothing was restored or changed. Restore again once the erasure has finished.';
  return provisioned ? `${head} If it does not finish, ask lynox support.` : head;
}

/**
 * Whether the engine.db file at `path` holds an open erasure mark. Read-only, for the migration
 * import before it replaces the file. A file that is not there, or predates the table, holds none;
 * a file that exists but cannot be read counts as holding one.
 */
export function erasureOpenInFile(path: string): boolean {
  if (!existsSync(path)) return false;
  let db: Database.Database | null = null;
  try {
    db = new BetterSqlite3(path, { readonly: true, fileMustExist: true });
    return db.prepare('SELECT 1 FROM containment_erasures WHERE released_at IS NULL LIMIT 1').get() !== undefined;
  } catch (err) {
    return !(err instanceof Error && err.message === 'no such table: containment_erasures');
  } finally {
    try { db?.close(); } catch { /* read-only handle */ }
  }
}
