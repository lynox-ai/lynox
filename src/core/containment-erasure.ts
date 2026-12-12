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
import type { ContainedSinkIds, ContainedSinkRegistry } from './contained-sinks.js';
import type { ContainedSinkOutcome, SinkCoverage } from './thread-erasure.js';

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
 * and the run stops with its mark set. What follows (5: remove the profile and purge its tokens,
 * 6: release) is not built yet: the run stops at `history_done` with its mark set.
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
  /** history.db, where the chats and their runs are. */
  readonly historyDb?: (() => Database.Database | null) | undefined;
  /** The sinks the contents go through; `null` leaves the run at `enumerated`. */
  readonly sinks?: (() => ContainedSinkRegistry | null) | undefined;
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
  /** After a stage of the deletion recorded its sinks (a crash between stages throws here). */
  afterStage?: ((id: string, stage: 'own' | 'history' | 'engine') => void) | undefined;
}

/** One sink's state in `sinks_json`. Only `done` counts as erased. */
export interface ErasureSinkState {
  readonly state: 'pending' | 'done';
  readonly count: number;
  /** The ids, by list, a `done` sink ran over; it runs again over ids it has not seen. */
  readonly covered?: SinkCoverage | undefined;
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
    if (phaseNo(row.phase) < phaseNo('enumerated')) await this.enumerate(id, row);
    await this.erase(id);
  }

  /** Steps (2) and (3). */
  private async enumerate(id: string, row: ContainmentErasureRow): Promise<void> {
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
  private async erase(id: string): Promise<void> {
    const row = this.read(id);
    const registry = this.deps.sinks?.() ?? null;
    const historyDb = this.deps.historyDb?.() ?? null;
    if (row === undefined || registry === null || historyDb === null) return;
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
      return;
    }
    const sinks = this.readSinks(id);
    const covered: Record<string, SinkCoverage> = {};
    for (const [name, st] of Object.entries(sinks)) if (st.state === 'done' && st.covered !== undefined) covered[name] = st.covered;
    const allCovered = registry.all().every((s) => covers(s, covered[s.name], first));
    if (allCovered && phaseNo(row.phase) >= phaseNo('history_done')) return;
    const record = (outcomes: readonly ContainedSinkOutcome[]): void => {
      const now = this.readSinks(id);
      for (const o of outcomes) now[o.name] = { state: o.state === 'done' ? 'done' : 'pending', count: o.count, ...(o.state === 'done' ? { covered: o.covered } : {}) };
      this.deps.db.prepare('UPDATE containment_erasures SET sinks_json = ? WHERE id = ?').run(JSON.stringify(now), id);
    };
    const phaseOf = { own: 'own_done', engine: 'engine_done', history: 'history_done' } as const;
    const result = await eraseThreads(registry, { history: historyDb, engine: this.deps.db }, {
      kind: row.kind, connectionId: row.connectionId, containerIds: derive,
    }, {
      covered,
      onStage: (stage, outcomes) => {
        record(outcomes);
        this.advance(id, phaseOf[stage]);
        this.seams.afterStage?.(id, stage);
      },
    });
    record(result.sinks);
    if (!result.ok) {
      process.stderr.write(`[lynox] containment erasure ${id}: the ${result.stage} step stopped; the mark stays and the next attempt resumes it\n`);
      return;
    }
    const pending = result.sinks.filter((o) => o.state === 'failed').map((o) => o.name);
    if (pending.length > 0) process.stderr.write(`[lynox] containment erasure ${id}: ${pending.join(', ')} still pending; the mark stays\n`);
    // The profile's removal, the vault and the release are not built yet: the mark stays.
  }

  /** The record's sink states. A list that cannot be read reads as nothing done. */
  readSinks(id: string): Record<string, ErasureSinkState> {
    const r = this.deps.db.prepare('SELECT sinks_json FROM containment_erasures WHERE id = ?').get(id) as { sinks_json: string } | undefined;
    const out: Record<string, ErasureSinkState> = {};
    try {
      const parsed = JSON.parse(r?.sinks_json ?? '{}') as Record<string, { state?: unknown; count?: unknown; covered?: unknown }>;
      for (const [k, v] of Object.entries(parsed)) {
        const covered = coverageFrom(v.covered);
        out[k] = { state: v.state === 'done' ? 'done' : 'pending', count: typeof v.count === 'number' ? v.count : 0, ...(covered !== undefined ? { covered } : {}) };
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
