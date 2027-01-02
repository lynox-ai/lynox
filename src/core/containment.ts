import type Database from 'better-sqlite3';
import type { IAgent } from '../types/index.js';
import { chatThreadOf } from '../tools/builtin/private-thread.js';
import { isProvisionedInstance } from './wire-capture.js';
import { isFeatureEnabled } from './features.js';
import { hasControlPlaneInstanceId } from '../integrations/google/broker-mode.js';
import type { ThreadStore } from './thread-store.js';
import type { ContainmentMirror } from './history-markers.js';
import { isShopifyAdminHost, normalizeHostForMatch } from './shopify-host.js';
import { FOLLOW_UP_TOOL_NAME } from './follow-up-fallback.js';
import { containedMarkerClause, planWayFor } from './bulk-plan-model-lock.js';
import { errorText, errorTextReduced } from './error-egress.js';
import { effectiveWriteMethod, graphqlWrite, isGraphqlEndpoint, urlQueryStrings, writeMethodsNamed, type BodyReadings } from './outbound-write.js';

/**
 * Containment: the record of which containers a store connection's credential was attached
 * for, in engine.db's `contained` table (v40).
 *
 * A container is a chat thread or a bulk run. It becomes contained for a connection when the
 * credential funnel (`tools/builtin/http.ts`) mints the request pass for that connection on its
 * behalf, after every refusal and before the pass exists; a refused request contains nothing,
 * and no request leaves without its row. A bulk run planned in a contained thread, and an undo
 * of a contained run, are contained in the transaction that inserts the run. A chat that reads
 * what a contained chat produced — a workflow run that chat started, through a diagnosis, the
 * chat context of a run, or a retry — is contained for the same connections before it reads
 * ({@link containThreadFrom}).
 *
 * Containment is never undone for the life of the container: this module has no way to delete
 * or change a row, and the table refuses every UPDATE. Only the owner's erasure empties it.
 *
 * ⚠ Polarity is the reverse of private mode's (`private-thread.ts`): there, a missing row means
 * "not private". Here every read that cannot answer — no store, a store that throws, a key that
 * names no container — answers "contained", because the cost of a wrong "no" is data leaving
 * the container.
 */

/** The container a request is attached for. A thread for an agent's request, a run for a bulk run's. */
export type StoreContainer =
  | { readonly threadId: string | undefined }
  | { readonly bulkRunId: string };

/** The connection a container is contained for. `kind` is the connection's kind (`api` for an API profile). */
export interface ContainedConnection {
  readonly kind: string;
  readonly connectionId: string;
}

/**
 * The host of a container's store connection that this engine does not know: the container was
 * contained before hosts were recorded, it was read from history.db's copy alone, or the copy could
 * not tell whether it was. No real host is spelled so: every recorded host is a URL's hostname or a
 * canonical host, and `?` ends the host in a URL.
 *
 * A container with this host for any connection writes to no store and feeds no bulk run; a chat
 * with it alone still reads its store at every host until its first attach or copy writes a real
 * host beside it, and from then on only at that host ({@link connectionStateOf}).
 */
export const STORE_HOST_UNKNOWN = '?';

/**
 * The host the erasure leaves behind for a store connection it erased ({@link Containment.scrubStoreHost}):
 * the shop's address is gone, and the connection is closed for good in every container that held it.
 * No real host is spelled so, as with {@link STORE_HOST_UNKNOWN}. Unlike that host it never reads as
 * held, for a chat or a run, whatever other host rows the container gets later: a chat that held it
 * cannot be attached for the connection again (`other_host`), writes nothing stamped and feeds no run.
 * Written only while the connection's erasure mark is open (engine.db's trigger, v99): the erasure
 * writes it before it releases the mark, and does not release it until the write is done.
 */
export const STORE_HOST_ERASED = '!';

/** Whether a recorded host is one of the two that are not a store's address. */
function notAStoreHost(host: string): boolean {
  return host === STORE_HOST_UNKNOWN || host === STORE_HOST_ERASED;
}

/**
 * What a container's host rows for one connection say, as the only input of {@link
 * Containment.attachRefusal} and {@link Containment.holds}, and of what {@link Containment.contain}
 * writes (a chat at `none` or `unknown` is `bound` after it):
 * - `erased`: closed with {@link STORE_HOST_ERASED} ({@link Containment.scrubStoreHost}), whatever else is there;
 * - `conflict`: two real hosts, which a copy across a moved connection leaves (two hosts for one id
 *   are two connections, so it holds neither);
 * - `bound`: exactly one real host; `unknown` says whether {@link STORE_HOST_UNKNOWN} stands beside it;
 * - `unknown`: only {@link STORE_HOST_UNKNOWN};
 * - `none`: no host row.
 */
export type ConnectionState =
  | { readonly kind: 'erased' }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'bound'; readonly host: string; readonly unknown: boolean }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'none' };

export function connectionStateOf(hosts: ReadonlySet<string>): ConnectionState {
  if (hosts.has(STORE_HOST_ERASED)) return { kind: 'erased' };
  const real = [...hosts].filter((h) => !notAStoreHost(h));
  if (real.length > 1) return { kind: 'conflict' };
  if (real.length === 1) return { kind: 'bound', host: real[0]!, unknown: hosts.has(STORE_HOST_UNKNOWN) };
  return hosts.has(STORE_HOST_UNKNOWN) ? { kind: 'unknown' } : { kind: 'none' };
}

/**
 * A connection with the store host the credential funnel checked (`presetStoreHost`) when it
 * contained the container: one store connection, in the sense of the rule that a contained bulk run
 * writes only to the store of its one connection. Two hosts for the same connection id are two
 * connections.
 */
export interface StoreConnection extends ContainedConnection {
  readonly host: string;
}

/** Why a store connection is not attached for a container (see {@link Containment.attachRefusal}). */
export type StoreAttachHostRefusal =
  /** The container holds the connection at another store host: the profile was connected to another store since. */
  | 'other_host'
  /** A bulk run already holds another connection; a run holds one at most. */
  | 'second_connection';

/** Thrown by {@link Containment.contain} for a pair {@link Containment.attachRefusal} refuses. */
export class StoreAttachHostError extends Error {
  constructor(readonly refusal: StoreAttachHostRefusal) {
    super(refusal === 'other_host'
      ? 'the container holds this connection at another store host'
      : 'the bulk run already holds another store connection');
  }
}

/**
 * What a table or a report written in a contained chat carries: the store connections, with their
 * hosts, that the writing chat was contained for. Sorted and without duplicates, so two stamps
 * compare equal by their elements; never empty, since data without a stamp is clean data.
 * No element carries {@link STORE_HOST_UNKNOWN} or {@link STORE_HOST_ERASED}: a chat with either
 * host writes nothing stamped.
 */
export type Stamp = readonly StoreConnection[];

/**
 * Who reads stamped data: a chat (its thread is contained by what it reads), the owner through the
 * owner's own routes, or a run without a chat (a task, a workflow step without one, a helper),
 * which is refused stamped data since nothing would hold what it read.
 */
export type StampAccess =
  | { readonly kind: 'chat'; readonly threadId: string }
  | { readonly kind: 'owner' }
  | { readonly kind: 'headless' };

/** {@link Containment.writerStamp} of a chat that may not write stamped data: one of its connections has the unknown or the erased host. */
export const STAMP_HOST_UNKNOWN = 'host_unknown';

function compareConnections(a: StoreConnection, b: StoreConnection): number {
  if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
  if (a.connectionId !== b.connectionId) return a.connectionId < b.connectionId ? -1 : 1;
  if (a.host !== b.host) return a.host < b.host ? -1 : 1;
  return 0;
}

/**
 * The stamp of a set of store connections: deduplicated, sorted, each element a plain
 * `{ kind, connectionId, host }`. Throws for an empty set, for an element with an empty field, and
 * for {@link STORE_HOST_UNKNOWN} and {@link STORE_HOST_ERASED}: none of these is a stamp.
 */
export function normalizeStamp(connections: readonly StoreConnection[]): Stamp {
  const seen = new Map<string, StoreConnection>();
  for (const c of connections) {
    if (c.kind === '' || c.connectionId === '' || c.host === '') throw new Error('a stamp element needs a kind, a connection id and a host');
    if (notAStoreHost(c.host)) throw new Error('a stamp carries no unknown or erased store host');
    seen.set(`${c.kind}\0${c.connectionId}\0${c.host}`, { kind: c.kind, connectionId: c.connectionId, host: c.host });
  }
  if (seen.size === 0) throw new Error('a stamp is never empty');
  return Object.freeze([...seen.values()].sort(compareConnections));
}

/**
 * A stored stamp read back: the stamp, or `unreadable` for anything that is not one (not an
 * array, an empty one, an element that is not three non-empty strings, the unknown or the erased host).
 * Stored data that reads `unreadable` is treated as stamped by a stamp nobody holds.
 */
export function readStamp(value: unknown): Stamp | 'unreadable' {
  if (!Array.isArray(value) || value.length === 0) return 'unreadable';
  const out: StoreConnection[] = [];
  for (const v of value as unknown[]) {
    if (typeof v !== 'object' || v === null) return 'unreadable';
    const { kind, connectionId, host } = v as Record<string, unknown>;
    if (typeof kind !== 'string' || typeof connectionId !== 'string' || typeof host !== 'string') return 'unreadable';
    if (kind === '' || connectionId === '' || host === '' || notAStoreHost(host)) return 'unreadable';
    out.push({ kind, connectionId, host });
  }
  return normalizeStamp(out);
}

/**
 * What {@link Containment.scrubStoreHost} needs of the engine's chat runs: which run in a thread is
 * live, and the abort the erasure itself uses (`RunExecutor`).
 */
export interface ScrubRunStopper {
  activeIn(threadIds: readonly string[]): string[];
  abortThreads(threadIds: readonly string[], reason: 'run_stopped'): string[];
  isActive(runId: string): boolean;
}

/** The answer of {@link Containment.scrubStoreHost}. */
export type ScrubStoreHostResult =
  /** `containers` containers now hold the connection at {@link STORE_HOST_ERASED} alone. */
  | { readonly scrubbed: true; readonly containers: number }
  /** A chat run in a container is live, and `force` was not given: nothing was written. */
  | { readonly scrubbed: false; readonly reason: 'agent_running' };

/** How long {@link Containment.scrubStoreHost} with `force` waits for aborted runs to end. */
export const SCRUB_WAIT_BOUND_MS = 10_000;

/**
 * The thread an agent's requests are contained under: its own, or for a `spawn_agent` child or
 * a workflow step — which have no `currentThreadId` — the chat it runs for. The same thread the
 * memory tools check for private mode.
 */
export function containerThreadOf(agent: Pick<IAgent, 'currentThreadId' | 'originThreadId'>): string | undefined {
  return chatThreadOf(agent);
}

/** The container of an agent's own request: its thread ({@link containerThreadOf}), which may be absent. */
export function containerOf(agent: Pick<IAgent, 'currentThreadId' | 'originThreadId'>): StoreContainer {
  return { threadId: containerThreadOf(agent) };
}

/**
 * The record lives twice for threads: engine.db's `contained` and history.db's copy
 * (`ContainmentMirror`, cut S3-E), so that a thread stays contained when engine.db is set aside
 * on corruption or comes back older than history.db. Every read is the union of the two; every
 * write of a thread row writes both. Bulk runs live in engine.db and are recorded only there.
 *
 * Without engine.db (`db` null) nothing can be contained: `contain` and `containFromThread`
 * throw. Reads then answer from the copy, and on a provisioned instance "contained" for any
 * thread or run, as {@link threadIsContained} did before the copy existed.
 */
export class Containment {
  constructor(
    private readonly db: Database.Database | null,
    private readonly mirror: ContainmentMirror | null,
    private readonly runs: (() => ScrubRunStopper | null) | null = null,
  ) {}

  /**
   * Whether the thread or the bulk run (either is enough) is contained for any connection.
   * Synchronous and fail-closed: a key that names neither, or a read that throws, is `true`.
   */
  isContained(key: { threadId?: string | undefined; bulkRunId?: string | undefined }): boolean {
    const threadId = key.threadId !== undefined && key.threadId !== '' ? key.threadId : undefined;
    const bulkRunId = key.bulkRunId !== undefined && key.bulkRunId !== '' ? key.bulkRunId : undefined;
    if (threadId === undefined && bulkRunId === undefined) return true;
    try {
      if (threadId !== undefined && this.mirror !== null && this.mirror.has(threadId)) return true;
      if (this.db === null) return isProvisionedInstance();
      const has = this.db.prepare('SELECT 1 FROM contained WHERE container_kind = ? AND container_id = ? LIMIT 1');
      if (threadId !== undefined && has.get('thread', threadId) !== undefined) return true;
      if (bulkRunId !== undefined && has.get('bulk_run', bulkRunId) !== undefined) return true;
      return false;
    } catch {
      return true;
    }
  }

  /**
   * The threads among `threadIds` that are contained, in one read. Fail-closed like
   * {@link isContained}: an empty id, or a read that throws, counts as contained.
   */
  containedThreadIds(threadIds: readonly string[]): Set<string> {
    const { contained, unknown } = this.threadStates(threadIds);
    for (const id of unknown) contained.add(id);
    return contained;
  }

  /**
   * {@link containedThreadIds} split by why: `contained` the threads a row records (or an empty
   * id), `unknown` those counted contained only because the record could not be read — a read
   * that throws, or no engine.db on a provisioned instance. Enforcement takes both; only what
   * the owner is told differs.
   */
  threadStates(threadIds: readonly string[]): { contained: Set<string>; unknown: Set<string> } {
    const named = threadIds.filter((id) => id !== '');
    const contained = new Set<string>(threadIds.filter((id) => id === ''));
    const unknownRest = (): Set<string> => new Set(named.filter((id) => !contained.has(id)));
    if (named.length === 0) return { contained, unknown: new Set() };
    // A history copy that cannot be read is a record that cannot be read: what engine.db does
    // not record is unknown then. Read on, so a thread engine.db records stays known.
    let mirrorFailed = false;
    try {
      if (this.mirror !== null) for (const id of this.mirror.threadIds(named)) contained.add(id);
    } catch {
      mirrorFailed = true;
    }
    try {
      if (this.db === null) return { contained, unknown: mirrorFailed || isProvisionedInstance() ? unknownRest() : new Set() };
      const rows = this.db
        .prepare(`SELECT DISTINCT container_id AS id FROM contained WHERE container_kind = 'thread' AND container_id IN (${named.map(() => '?').join(',')})`)
        .all(...named) as Array<{ id: string }>;
      for (const row of rows) contained.add(row.id);
      return { contained, unknown: mirrorFailed ? unknownRest() : new Set() };
    } catch {
      return { contained, unknown: unknownRest() };
    }
  }

  /**
   * Whether the connection, at `host`, may not be attached for the container, read before anything
   * is written, by {@link connectionStateOf} alone: `erased` and `conflict` refuse at every host;
   * `bound` refuses every host but its own, the unknown host beside it included; `unknown` refuses
   * a run, while a chat may attach anywhere once (one of before hosts were recorded), and
   * {@link contain} then binds it to that host; `none` refuses nothing. A
   * bulk run is refused a second connection too. Null when it may. Throws when the record cannot
   * be read.
   */
  attachRefusal(container: { kind: 'thread' | 'bulk_run'; id: string }, connection: ContainedConnection, host: string): StoreAttachHostRefusal | null {
    const db = this.engine();
    const state = connectionStateOf(hostsOf(db, container.kind, container.id, connection));
    switch (state.kind) {
      case 'erased':
      case 'conflict':
        return 'other_host';
      case 'bound':
        if (state.host !== host) return 'other_host';
        break;
      case 'unknown':
        if (container.kind !== 'thread') return 'other_host';
        break;
      case 'none':
        break;
      default: {
        const unhandled: never = state;
        throw new Error(`unhandled host state ${JSON.stringify(unhandled)}`);
      }
    }
    if (container.kind === 'bulk_run') {
      const other = db.prepare(
        "SELECT 1 FROM contained WHERE container_kind = 'bulk_run' AND container_id = ? AND NOT (kind = ? AND connection_id = ?) LIMIT 1",
      ).get(container.id, connection.kind, connection.connectionId);
      if (other !== undefined) return 'second_connection';
    }
    return null;
  }

  /**
   * Record the container as contained for the connection at the store host the funnel checked,
   * in one engine.db transaction with the host's row. A second call for the same pair keeps the
   * first rows and their `first_at`. Throws when a row cannot be written, and for a pair
   * {@link attachRefusal} refuses: the caller then refuses the request it was about to send.
   *
   * A chat gets `host` alone only when this call is the first record of the pair anywhere: its row
   * is new in engine.db, and history.db's copy can be read and does not hold the pair. Otherwise the
   * chat read the store before, at a host not recorded, and gets {@link STORE_HOST_UNKNOWN} beside
   * `host`: a row left without a host (an engine of before hosts were recorded), an engine.db set
   * aside and started again, a copy that cannot be read. A chat at the unknown host alone gets
   * `host` beside it. Either way the chat is bound to `host` from its first attach on, as a copy
   * binds it ({@link connectionStateOf}). A run's host is always the one checked: a run is
   * recorded in engine.db only, and one whose row is there without a host keeps none, so it is
   * not held.
   */
  contain(container: { kind: 'thread' | 'bulk_run'; id: string }, connection: ContainedConnection, host: string): void {
    if (container.id === '') throw new Error('a container needs an id');
    if (host === '') throw new Error('a store connection needs a host');
    const db = this.engine();
    let copyKnew: boolean | null = null;
    if (container.kind === 'thread' && this.mirror !== null) {
      try {
        copyKnew = this.mirror.connections(container.id).some((c) => sameConnection(c, connection));
      } catch {
        copyKnew = null;
      }
    }
    db.transaction(() => {
      const refusal = this.attachRefusal(container, connection, host);
      if (refusal !== null) throw new StoreAttachHostError(refusal);
      const state = connectionStateOf(hostsOf(db, container.kind, container.id, connection));
      const created = insertContained(db, container.kind, container.id, connection, null);
      if (container.kind === 'bulk_run') {
        if (state.kind === 'none' && created) insertHost(db, container.kind, container.id, connection, host);
        return;
      }
      if (state.kind === 'bound') return;
      if (state.kind === 'none' && !(created && copyKnew === false)) insertHost(db, container.kind, container.id, connection, STORE_HOST_UNKNOWN);
      insertHost(db, container.kind, container.id, connection, host);
    })();
    if (container.kind === 'thread') this.mirror?.write(container.id, connection);
  }

  /**
   * Whether the pair is recorded in every place {@link contain} writes it, at `host`: the funnel
   * reads this back before it mints a pass, since `INSERT OR IGNORE` swallows a refused row as
   * well. Decided by {@link connectionStateOf} alone: `bound` holds at its own host (a run only
   * without the unknown host beside it); `unknown` holds a chat at every host, a chat of before
   * hosts were recorded that has not attached since ({@link contain} binds it), and never a run;
   * `erased`, `conflict` and `none` hold nothing.
   */
  holds(container: { kind: 'thread' | 'bulk_run'; id: string }, connection: ContainedConnection, host: string): boolean {
    const db = this.engine();
    const inEngine = db.prepare(
      'SELECT 1 FROM contained WHERE container_kind = ? AND container_id = ? AND kind = ? AND connection_id = ?',
    ).get(container.kind, container.id, connection.kind, connection.connectionId) !== undefined;
    if (!inEngine) return false;
    const state = connectionStateOf(hostsOf(db, container.kind, container.id, connection));
    let atHost: boolean;
    switch (state.kind) {
      case 'bound':
        atHost = state.host === host && (container.kind === 'thread' || !state.unknown);
        break;
      case 'unknown':
        atHost = container.kind === 'thread';
        break;
      case 'erased':
      case 'conflict':
      case 'none':
        atHost = false;
        break;
    }
    if (!atHost || container.kind !== 'thread' || this.mirror === null) return atHost;
    return this.mirror.connections(container.id).some((c) => sameConnection(c, connection));
  }

  /**
   * Contain a thread for every connection another thread is contained for, and answer how many
   * that were. A second call keeps the rows already there. Throws when the rows cannot be read
   * or written. Copies rows only; the reading thread's private flag is
   * {@link containThreadFrom}'s, which every reader goes through.
   */
  containFromThread(sourceThreadId: string, threadId: string): number {
    if (sourceThreadId === '' || threadId === '') throw new Error('a container needs an id');
    const db = this.engine();
    const connections = threadStoreConnections(db, this.mirror, sourceThreadId);
    // The reader's connections as they stand: one it holds without a host row, or in history.db's
    // copy alone, reads as the unknown host (or the erased one, when it was closed with that host or its host
    // rows cannot be read). A real host copied beside it would end that reading, so the unknown host
    // is written for it first, as `contain` does; beside a real erased host it changes nothing.
    const unknownBefore = new Set(threadStoreConnections(db, this.mirror, threadId)
      .filter((c) => notAStoreHost(c.host)).map(connectionKey));
    db.transaction(() => {
      for (const c of connections) {
        insertContained(db, 'thread', threadId, c, c.host);
        if (unknownBefore.has(connectionKey(c))) insertHost(db, 'thread', threadId, c, STORE_HOST_UNKNOWN);
      }
    })();
    const once = new Map<string, ContainedConnection>();
    for (const c of connections) once.set(connectionKey(c), c);
    for (const c of once.values()) this.mirror?.write(threadId, c);
    return once.size;
  }

  /**
   * The store connections a chat is contained for, from both records, whatever their hosts.
   * Throws when the record cannot be read.
   */
  threadConnections(threadId: string): ContainedConnection[] {
    if (threadId === '') throw new Error('a container needs an id');
    return threadStoreConnections(this.engine(), this.mirror, threadId).map((c) => ({ kind: c.kind, connectionId: c.connectionId }));
  }

  /**
   * The chats contained for `connection` (for any connection when null), from both records,
   * deleted chats included: the chats a store connection's erasure takes. Throws when either
   * record cannot be read, or without engine.db.
   */
  containedThreadsFor(connection: ContainedConnection | null): string[] {
    const db = this.engine();
    const out = new Set<string>();
    if (this.mirror !== null) {
      const fromCopy = connection === null
        ? this.mirror.allRows().map((r) => r.threadId)
        : this.mirror.threadsFor(connection.kind, connection.connectionId);
      for (const t of fromCopy) out.add(t);
    }
    const rows = (connection === null
      ? db.prepare("SELECT DISTINCT container_id AS id FROM contained WHERE container_kind = 'thread'").all()
      : db.prepare("SELECT DISTINCT container_id AS id FROM contained WHERE container_kind = 'thread' AND kind = ? AND connection_id = ?")
        .all(connection.kind, connection.connectionId)) as Array<{ id: string }>;
    for (const r of rows) out.add(r.id);
    return [...out].sort();
  }

  /**
   * The stamp a chat gives what it writes: every store connection it is contained for, with its
   * hosts, from both records. `clean` when it is contained for none; {@link STAMP_HOST_UNKNOWN}
   * when any connection has the unknown or the erased host, and then it writes nothing stamped. Throws when the
   * record cannot be read, or without engine.db: a writer whose stamp is not known writes nothing.
   */
  writerStamp(threadId: string): Stamp | 'clean' | typeof STAMP_HOST_UNKNOWN {
    if (threadId === '') throw new Error('a container needs an id');
    const connections = threadStoreConnections(this.engine(), this.mirror, threadId);
    if (connections.length === 0) return 'clean';
    if (connections.some((c) => notAStoreHost(c.host))) return STAMP_HOST_UNKNOWN;
    return normalizeStamp(connections);
  }

  /**
   * Contain a chat for every connection of a stamp it is about to read, each with the stamp's
   * host, in one engine.db transaction; the `contained` rows go to history.db's copy too, the host
   * rows do not. A connection the reader holds without a host row, or in the copy alone, gets the
   * unknown host as well, before the stamp's host lands beside it (as {@link containFromThread});
   * so does one that reads as the erased host.
   * Throws for an empty stamp and when a row cannot be written; the caller then shows nothing.
   */
  containFromStamp(threadId: string, stamp: Stamp): void {
    if (threadId === '') throw new Error('a container needs an id');
    const connections = normalizeStamp(stamp);
    const db = this.engine();
    const unknownBefore = new Set(threadStoreConnections(db, this.mirror, threadId)
      .filter((c) => notAStoreHost(c.host)).map(connectionKey));
    db.transaction(() => {
      for (const c of connections) {
        insertContained(db, 'thread', threadId, c, c.host);
        if (unknownBefore.has(connectionKey(c))) insertHost(db, 'thread', threadId, c, STORE_HOST_UNKNOWN);
      }
    })();
    const once = new Map<string, ContainedConnection>();
    for (const c of connections) once.set(connectionKey(c), c);
    for (const c of once.values()) this.mirror?.write(threadId, c);
  }

  /**
   * Whether the chat holds every element of the stamp in every place {@link containFromStamp}
   * writes it: the `contained` row in engine.db and the copy, and the element's host row. Read
   * back after the write, since `INSERT OR IGNORE` swallows a refused row.
   */
  holdsStamp(threadId: string, stamp: Stamp): boolean {
    const db = this.engine();
    for (const c of stamp) {
      const inEngine = db.prepare(
        "SELECT 1 FROM contained WHERE container_kind = 'thread' AND container_id = ? AND kind = ? AND connection_id = ?",
      ).get(threadId, c.kind, c.connectionId) !== undefined;
      if (!inEngine || !hostsOf(db, 'thread', threadId, c).has(c.host)) return false;
      if (this.mirror !== null && !this.mirror.connections(threadId).some((m) => sameConnection(m, c))) return false;
    }
    return true;
  }

  /**
   * The erasure's step for a store connection once its sinks are done, before the profile goes and
   * the mark is released (`ContainmentErasure`, which calls it on every attempt that reaches it,
   * with `force`): every container that holds it — in engine.db,
   * at any host or none, and every chat history.db's copy holds it for — keeps it at
   * {@link STORE_HOST_ERASED} alone, so the shop's address does not outlive the shop's data and the
   * connection can never be attached for those containers again. In one engine.db transaction per
   * call: the erased host's row is written and every other host row of the connection is deleted,
   * the unknown host's included. The `contained` rows and history.db's copy stay, as the erasure
   * leaves them.
   *
   * Only while the connection's erasure mark is open (else it throws), and only once no chat run in
   * a thread that holds the connection is live: without `force` such a run answers `agent_running`
   * and nothing is written; with `force` those runs are aborted first and waited for
   * ({@link SCRUB_WAIT_BOUND_MS}), and one still live after that throws. Without the engine's run
   * stopper it cannot tell, so it answers `agent_running` (and throws with `force`), unless
   * `closeUnwatched` asks it to write the erased host all the same (the erasure does).
   *
   * The erased host closes the connection whatever still runs: a workflow step or a spawned agent
   * the run stopper does not see cannot be attached again, since the erased host never reads as
   * held. With the run stopper present and no chat run live in a thread that holds the connection,
   * a second call writes nothing and answers 0. The run check covers threads already closed at the erased host too: while
   * a chat runs in one, a second call answers `agent_running`, and with `force` it aborts that run.
   */
  async scrubStoreHost(connection: ContainedConnection, opts: { readonly force?: boolean; readonly waitBoundMs?: number; readonly closeUnwatched?: boolean } = {}): Promise<ScrubStoreHostResult> {
    if (connection.kind === '' || connection.connectionId === '') throw new Error('a store connection needs a kind and an id');
    const db = this.engine();
    if (!this.markOpen(db, connection)) throw new Error('the store host is scrubbed only while the connection is being erased');
    const threads = new Set((db.prepare(
      "SELECT DISTINCT container_id AS id FROM contained WHERE container_kind = 'thread' AND kind = ? AND connection_id = ?",
    ).all(connection.kind, connection.connectionId) as { id: string }[]).map((r) => r.id));
    // A chat held by history.db's copy alone (engine.db set aside) is closed as well: its host row
    // waits there for the `contained` row the boot restores.
    const copyOnly = this.mirror === null ? [] : this.mirror.threadsFor(connection.kind, connection.connectionId).filter((id) => !threads.has(id));
    const threadIds = [...threads, ...copyOnly];
    const runs = this.runs?.() ?? null;
    // `closeUnwatched` (the erasure): without a run stopper no live chat run can be told or stopped,
    // and the erased host is written all the same, since it closes the connection whatever still runs.
    if (runs === null && threadIds.length > 0 && opts.closeUnwatched !== true) {
      if (opts.force === true) throw new Error('no run stopper to tell whether a chat run that holds the connection is live');
      return { scrubbed: false, reason: 'agent_running' };
    }
    if (runs !== null && threadIds.length > 0 && runs.activeIn(threadIds).length > 0) {
      if (opts.force !== true) return { scrubbed: false, reason: 'agent_running' };
      const aborted = runs.abortThreads(threadIds, 'run_stopped');
      await waitFor(() => aborted.every((runId) => !runs.isActive(runId)), opts.waitBoundMs ?? SCRUB_WAIT_BOUND_MS);
      if (runs.activeIn(threadIds).length > 0) throw new Error('a chat run that holds the connection is still live');
    }
    let containers = 0;
    db.transaction(() => {
      if (!this.markOpen(db, connection)) throw new Error('the store host is scrubbed only while the connection is being erased');
      const open = db.prepare(
        `SELECT container_kind AS kind, container_id AS id FROM contained WHERE kind = ? AND connection_id = ?
         UNION SELECT container_kind, container_id FROM contained_store_host WHERE kind = ? AND connection_id = ?`,
      ).all(connection.kind, connection.connectionId, connection.kind, connection.connectionId) as { kind: 'thread' | 'bulk_run'; id: string }[];
      const all = [...open, ...copyOnly.map((id) => ({ kind: 'thread' as const, id }))];
      const closed = db.prepare(
        'SELECT 1 FROM contained_store_host WHERE container_kind = ? AND container_id = ? AND kind = ? AND connection_id = ? AND host = ?',
      );
      const others = db.prepare(
        'SELECT 1 FROM contained_store_host WHERE container_kind = ? AND container_id = ? AND kind = ? AND connection_id = ? AND host <> ? LIMIT 1',
      );
      const drop = db.prepare(
        'DELETE FROM contained_store_host WHERE container_kind = ? AND container_id = ? AND kind = ? AND connection_id = ? AND host <> ?',
      );
      const seen = new Set<string>();
      for (const c of all) {
        const key = `${c.kind}\0${c.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const had = closed.get(c.kind, c.id, connection.kind, connection.connectionId, STORE_HOST_ERASED) !== undefined;
        const rest = others.get(c.kind, c.id, connection.kind, connection.connectionId, STORE_HOST_ERASED) !== undefined;
        if (had && !rest) continue;
        insertHost(db, c.kind, c.id, connection, STORE_HOST_ERASED);
        drop.run(c.kind, c.id, connection.kind, connection.connectionId, STORE_HOST_ERASED);
        containers += 1;
      }
    })();
    return { scrubbed: true, containers };
  }

  private markOpen(db: Database.Database, connection: ContainedConnection): boolean {
    return db.prepare(
      'SELECT 1 FROM containment_erasures WHERE kind = ? AND connection_id = ? AND released_at IS NULL LIMIT 1',
    ).get(connection.kind, connection.connectionId) !== undefined;
  }

  /**
   * Whether the connection is being erased: an open mark of `containment-erasure.ts` names it.
   * While it stands, nothing new is contained for the connection (engine.db's trigger refuses the
   * row), and no token for it is fetched, refreshed or stored. Fail-closed: a read that throws
   * answers `true`. Without engine.db there is no mark to read and nothing can be contained, so
   * `false`.
   */
  erasing(connection: ContainedConnection): boolean {
    if (this.db === null) return false;
    try {
      return this.db.prepare(
        'SELECT 1 FROM containment_erasures WHERE kind = ? AND connection_id = ? AND released_at IS NULL LIMIT 1',
      ).get(connection.kind, connection.connectionId) !== undefined;
    } catch {
      return true;
    }
  }

  /**
   * Whether any container, in either record, is contained for the connection: a thread the user
   * deleted still counts, since its row stays. Fail-closed: a read that throws answers `true`.
   */
  namesConnection(connection: ContainedConnection): boolean {
    try {
      if (this.mirror !== null && this.mirror.threadsFor(connection.kind, connection.connectionId).length > 0) return true;
      if (this.db === null) return false;
      return this.db.prepare('SELECT 1 FROM contained WHERE kind = ? AND connection_id = ? LIMIT 1')
        .get(connection.kind, connection.connectionId) !== undefined;
    } catch {
      return true;
    }
  }

  /**
   * Whether this store can contain anything: engine.db is open. Without it the reads answer from
   * history.db's copy, and a reader that stood in for "no record at all" asks this.
   */
  get canContain(): boolean {
    return this.db !== null;
  }

  private engine(): Database.Database {
    if (this.db === null) throw new Error('no containment store');
    return this.db;
  }
}

function connectionKey(c: ContainedConnection): string {
  return `${c.kind}\0${c.connectionId}`;
}

function sameConnection(a: ContainedConnection, b: ContainedConnection): boolean {
  return a.kind === b.kind && a.connectionId === b.connectionId;
}

/** The hosts engine.db records for the container and the connection. Throws when it cannot read. */
function hostsOf(db: Database.Database, kind: 'thread' | 'bulk_run', id: string, c: ContainedConnection): Set<string> {
  const rows = db.prepare(
    'SELECT host FROM contained_store_host WHERE container_kind = ? AND container_id = ? AND kind = ? AND connection_id = ?',
  ).all(kind, id, c.kind, c.connectionId) as { host: string }[];
  return new Set(rows.map((r) => r.host));
}

/**
 * The connections a container is contained for, each with every host engine.db records for it
 * (one entry per host). A connection without a host row, and for a thread one held by history.db's
 * copy alone, comes with {@link STORE_HOST_UNKNOWN}; one held by the copy alone whose host rows name
 * {@link STORE_HOST_ERASED} (closed with it before engine.db had its `contained` row back)
 * comes with that host instead, so a copy carries the closure on, and so does one whose host rows
 * cannot be read. Throws when either record cannot be read otherwise.
 */
function storeConnectionsOf(db: Database.Database, mirror: ContainmentMirror | null, kind: 'thread' | 'bulk_run', id: string): StoreConnection[] {
  const rows = db.prepare(
    `SELECT c.kind AS kind, c.connection_id AS connection_id, h.host AS host
       FROM contained c
       LEFT JOIN contained_store_host h
         ON h.container_kind = c.container_kind AND h.container_id = c.container_id
        AND h.kind = c.kind AND h.connection_id = c.connection_id
      WHERE c.container_kind = ? AND c.container_id = ?`,
  ).all(kind, id) as { kind: string; connection_id: string; host: string | null }[];
  const out: StoreConnection[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    out.push({ kind: r.kind, connectionId: r.connection_id, host: r.host ?? STORE_HOST_UNKNOWN });
    seen.add(`${r.kind}\0${r.connection_id}`);
  }
  if (kind === 'thread') {
    for (const c of mirror?.connections(id) ?? []) {
      if (seen.has(connectionKey(c))) continue;
      let erased: boolean;
      try {
        erased = hostsOf(db, 'thread', id, c).has(STORE_HOST_ERASED);
      } catch {
        // Fail closed: a closure that cannot be ruled out is carried on as one.
        erased = true;
      }
      out.push({ ...c, host: erased ? STORE_HOST_ERASED : STORE_HOST_UNKNOWN });
    }
  }
  return out;
}

/** {@link storeConnectionsOf} for a thread, from both records. */
function threadStoreConnections(db: Database.Database, mirror: ContainmentMirror | null, threadId: string): StoreConnection[] {
  return storeConnectionsOf(db, mirror, 'thread', threadId);
}

/** Answers whether the `contained` row is new. Writes the host's row too when `host` is given. */
function insertContained(db: Database.Database, kind: 'thread' | 'bulk_run', id: string, c: ContainedConnection, host: string | null): boolean {
  const created = db.prepare(
    `INSERT OR IGNORE INTO contained (container_kind, container_id, kind, connection_id, first_at)
     VALUES (?, ?, ?, ?, datetime('now'))`,
  ).run(kind, id, c.kind, c.connectionId).changes === 1;
  if (host !== null) insertHost(db, kind, id, c, host);
  return created;
}

function insertHost(db: Database.Database, kind: 'thread' | 'bulk_run', id: string, c: ContainedConnection, host: string): void {
  db.prepare(
    `INSERT OR IGNORE INTO contained_store_host (container_kind, container_id, kind, connection_id, host, first_at)
     VALUES (?, ?, ?, ?, ?, datetime('now'))`,
  ).run(kind, id, c.kind, c.connectionId, host);
}

/** Resolves once `done()` holds, or after `boundMs`, polling. */
async function waitFor(done: () => boolean, boundMs: number): Promise<void> {
  const until = Date.now() + boundMs;
  while (!done() && Date.now() < until) {
    await new Promise<void>((resolve) => {
      // run-group-starter: a bounded wait inside the erasure's own scrub; it sends nothing and reports no spend.
      const t = setTimeout(resolve, Math.min(50, Math.max(0, until - Date.now())));
      t.unref?.();
    });
  }
}

/**
 * Contain a new bulk run for every connection its planning thread is contained for, with the
 * thread's hosts. Called inside the transaction that inserts the run, before the insert, so the
 * two land together or not at all. A read that throws aborts that transaction: no run is planned
 * whose containment could not be established.
 */
export function containRunFromThread(db: Database.Database, mirror: ContainmentMirror | null, threadId: string | undefined, runId: string): void {
  if (threadId === undefined || threadId === '') return;
  // Both records: a thread whose engine.db row was lost is contained by history.db's copy alone,
  // and its connection comes with the unknown host then, or the erased one (`storeConnectionsOf`).
  for (const c of threadStoreConnections(db, mirror, threadId)) insertContained(db, 'bulk_run', runId, c, c.host);
}

/**
 * Contain an undo run for every connection its source run is contained for, with the source's
 * hosts: an undo has exactly the hosts of the run it undoes. Same transaction rule as
 * {@link containRunFromThread}. Runs are recorded in engine.db only.
 */
export function containRunFromRun(db: Database.Database, sourceRunId: string, runId: string): void {
  for (const c of storeConnectionsOf(db, null, 'bulk_run', sourceRunId)) insertContained(db, 'bulk_run', runId, c, c.host);
}

/**
 * Contain a new bulk run for every connection of the stamps on what it reads: its source
 * collection, its target collection and the artifact its rule comes from, each with the host its
 * stamp holds. The caller reads those stamps after the rows and the rule, and refuses the plan when
 * one cannot be read; an empty set (all clean) contains nothing. Same transaction rule as
 * {@link containRunFromThread}: the run is contained by its planning thread and by its sources
 * together, and the target lock judges the whole set.
 */
export function containRunFromSource(db: Database.Database, runId: string, stamp: Stamp): void {
  for (const c of stamp) insertContained(db, 'bulk_run', runId, c, c.host);
}

/** Why a contained bulk run may not write: see {@link runTargetLock}. */
export type ContainedTargetCause =
  /** Contained for more than one connection (two connections, or one at two hosts). */
  | 'connections'
  /** Its one connection's host is not known ({@link STORE_HOST_UNKNOWN}) or it was closed with {@link STORE_HOST_ERASED}. */
  | 'unknown_host'
  /** Its target is not `http:` at its one connection's host. */
  | 'target'
  /** Its one connection is being erased: the erasure deletes the connection's runs before it releases its mark, so nothing is sent for it meanwhile. */
  | 'erasing'
  /** Its record could not be read. */
  | 'unreadable';

/**
 * What a bulk run may write to, by its containment: `clean` (not contained, no lock), `held` (it
 * writes only to `host`, the host of its one connection, which its target names), or `refused`.
 * A contained run writes only to the store of its one connection: never to the workspace, a data
 * store, another host or any target system added later. Fail-closed: a read that throws is
 * `refused`.
 */
export type RunTargetLock =
  | { readonly kind: 'clean' }
  | { readonly kind: 'held'; readonly host: string }
  | { readonly kind: 'refused'; readonly cause: ContainedTargetCause };

export function runTargetLock(db: Database.Database, runId: string, targetSystem: string): RunTargetLock {
  let connections: StoreConnection[];
  try {
    connections = storeConnectionsOf(db, null, 'bulk_run', runId);
  } catch {
    return { kind: 'refused', cause: 'unreadable' };
  }
  if (connections.length === 0) return { kind: 'clean' };
  if (connections.length > 1) return { kind: 'refused', cause: 'connections' };
  const connection = connections[0]!;
  const host = connection.host;
  if (notAStoreHost(host)) return { kind: 'refused', cause: 'unknown_host' };
  // An open erasure has not closed the connection here yet. A host recorded for a run without
  // proof (engine.db v104 writes nothing while the mark is open) must not hold it meanwhile, and a
  // target outside the store funnel would not meet the erasure's own refusal.
  try {
    const erasing = db.prepare(
      'SELECT 1 FROM containment_erasures WHERE kind = ? AND connection_id = ? AND released_at IS NULL LIMIT 1',
    ).get(connection.kind, connection.connectionId) !== undefined;
    if (erasing) return { kind: 'refused', cause: 'erasing' };
  } catch {
    return { kind: 'refused', cause: 'unreadable' };
  }
  const target = targetSystem.startsWith('http:') ? targetSystem.slice('http:'.length) : null;
  if (target === null || normalizeHostForMatch(target) !== normalizeHostForMatch(host)) return { kind: 'refused', cause: 'target' };
  return { kind: 'held', host };
}

/**
 * What `bulk_plan` answers for a plan the target lock refuses ({@link assertRunTarget}): nothing was
 * recorded. Model text; it names no cause, which goes to the log.
 */
export const CONTAINED_TARGET_PLAN_REFUSAL =
  'Not planned: this plan holds data a store chat read, and such a run writes only to the store that data came from, through one store connection. '
  + 'Its target or its connections do not allow that, so nothing was recorded. '
  + 'Tell the user in one sentence that a run from this data can only write to that one store, and that data read from two stores, or in a store chat from before this rule, feeds no run.';

/** Thrown inside the transaction that records a bulk run whose containment {@link runTargetLock} refuses. */
export class ContainedRunTargetError extends Error {
  constructor(readonly targetCause: ContainedTargetCause) {
    super(`a contained bulk run writes only to the store of its one connection (${targetCause})`);
  }
}

/**
 * The planning's half of the target lock: called in the transaction that records a run, after its
 * containment rows and before its own row, so a run the lock refuses leaves nothing behind. Covers
 * every planned form, and a planning chat contained by a request that ran while the plan was made.
 */
export function assertRunTarget(db: Database.Database, runId: string, targetSystem: string): void {
  const lock = runTargetLock(db, runId, targetSystem);
  if (lock.kind === 'refused') throw new ContainedRunTargetError(lock.cause);
}

/**
 * The boot's step before history.db's copy is brought up to date: every thread pair the copy holds
 * and engine.db does not (engine.db was set aside and started again, or came back older) is written
 * back to engine.db with {@link STORE_HOST_UNKNOWN}, so a host recorded later never stands alone for
 * a chat that read the store before. Idempotent. Never throws: a copy that cannot be read or a pair
 * that cannot be written is logged; such a pair still reads as unknown, or as erased (`storeConnectionsOf`), and
 * {@link Containment.contain} records it unknown.
 */
export function restoreUnknownHosts(mirror: ContainmentMirror | null, engineDb: Database.Database | null): number {
  if (mirror === null || engineDb === null) return 0;
  let written = 0;
  try {
    const missing = engineDb.prepare(
      "SELECT 1 FROM contained WHERE container_kind = 'thread' AND container_id = ? AND kind = ? AND connection_id = ?",
    );
    for (const row of mirror.allRows()) {
      if (missing.get(row.threadId, row.kind, row.connectionId) !== undefined) continue;
      try {
        engineDb.transaction(() => {
          insertContained(engineDb, 'thread', row.threadId, row, STORE_HOST_UNKNOWN);
        })();
        written += 1;
      } catch (err) {
        process.stderr.write(`[lynox] containment: a chat held only by history.db's copy could not be restored (${errorText(err, errorTextReduced(null, {}))})\n`);
      }
    }
  } catch (err) {
    process.stderr.write(`[lynox] containment: history.db's copy could not be read at boot (${errorText(err, errorTextReduced(null, {}))})\n`);
  }
  return written;
}

/**
 * Whether the agent's chat is contained, read from the store, never from an in-memory flag: a
 * `spawn_agent` child's request contains the chat it was spawned from, and the chat's own agent
 * holds no flag for that.
 *
 * An agent with no chat thread is not contained by a thread: the funnel refuses to attach a
 * store connection without a container, so such an agent never contained one.
 *
 * Without a store the answer depends on the instance: on a provisioned instance — the only
 * kind where the funnel can attach a store connection — the containment of this chat cannot be
 * read, so it counts as contained. Elsewhere no store request was ever sent, so nothing is
 * contained.
 */
export function chatIsContained(agent: Pick<IAgent, 'currentThreadId' | 'originThreadId' | 'toolContext'>): boolean {
  const threadId = containerThreadOf(agent);
  if (threadId === undefined || threadId === '') return false;
  return threadIsContained(agent.toolContext?.containment ?? null, threadId);
}

/** Whether a thread is contained, with the no-store rule of {@link chatIsContained}. */
export function threadIsContained(store: Containment | null, threadId: string): boolean {
  // The wider of the two markers: a provisioned instance whose control-plane env is incomplete
  // this boot may still have attached in an earlier one.
  if (store === null) return isProvisionedInstance();
  return store.isContained({ threadId });
}

/**
 * Whether the chat holds a store connection other than `own`, the ones the asking call contained
 * it for itself (a store request attaches its connection, and with it contains its chat, before it
 * is sent). Read from the record; contained when the record cannot be read. Without `own` it is
 * {@link chatIsContained}. A connection in `own` that something else contained the chat for as
 * well cannot be told apart, and counts as the call's own.
 */
export function chatContainedBeyond(agent: Pick<IAgent, 'currentThreadId' | 'originThreadId' | 'toolContext'>, own: readonly ContainedConnection[]): boolean {
  if (own.length === 0) return chatIsContained(agent);
  const threadId = containerThreadOf(agent);
  if (threadId === undefined || threadId === '') return false;
  const store = agent.toolContext?.containment ?? null;
  if (store === null) return threadIsContained(null, threadId);
  try {
    return store.threadConnections(threadId).some((c) => !own.some((o) => sameConnection(o, c)));
  } catch {
    return true;
  }
}

/** The contained threads among `threadIds`, with the no-store rule of {@link threadIsContained}. */
export function containedThreads(store: Containment | null, threadIds: readonly string[]): Set<string> {
  if (store === null) return isProvisionedInstance() ? new Set(threadIds) : new Set();
  return store.containedThreadIds(threadIds);
}

/**
 * {@link containedThreads} split by why ({@link Containment.threadStates}): without a store on a
 * provisioned instance every thread is `unknown`, not `contained`. The routes that show the
 * owner a chat's state read this; enforcement reads {@link containedThreads}.
 */
export function containedThreadStates(store: Containment | null, threadIds: readonly string[]): { contained: Set<string>; unknown: Set<string> } {
  if (store === null) return { contained: new Set(), unknown: isProvisionedInstance() ? new Set(threadIds) : new Set() };
  return store.threadStates(threadIds);
}

/**
 * The answer a memory-writing tool gives in a contained chat, or `null`. What this chat read
 * through a store connection must not leave it, and memory outlives the chat.
 */
export function containedRefusal(agent: Pick<IAgent, 'currentThreadId' | 'originThreadId' | 'toolContext'>): string | null {
  if (!chatIsContained(agent)) return null;
  // "or": the same answer is given when the record cannot be read, and then it is not known.
  return 'Not stored: this chat has read data through a store connection, or this engine cannot read whether it has, and what it holds is not kept in memory. '
    + 'Work that should be remembered belongs in a new chat that does not read the store.';
}

/**
 * Contain the thread that reads what a contained thread produced — a workflow run that chat
 * started — before anything of it is shown or run there: the reading thread gets every
 * connection of the source, and its own `skip_extraction` set and read back, as the credential
 * funnel does.
 *
 * Throws when that cannot be established: no store, no thread store, no reading thread, a
 * source with no row to copy (its containment was only a read that could not answer), or a
 * flag that does not hold. The caller then shows nothing.
 */
export function containThreadFrom(
  stores: {
    readonly containment: Containment | null;
    readonly threadStore: Pick<ThreadStore, 'getThread' | 'updateThread'> | null;
  },
  sourceThreadId: string,
  readerThreadId: string | undefined,
): void {
  if (readerThreadId === undefined || readerThreadId === '') throw new Error('the reader has no thread to contain');
  const { containment, threadStore } = stores;
  if (!containment) throw new Error('no containment store');
  if (!threadStore) throw new Error('no thread store');
  if (containment.containFromThread(sourceThreadId, readerThreadId) === 0) {
    throw new Error('the source has no containment row to copy');
  }
  // Read back, not trusted: an UPDATE of a thread row that does not exist changes nothing and
  // throws nothing.
  if (threadStore.getThread(readerThreadId)?.skip_extraction !== 1) threadStore.updateThread(readerThreadId, { skip_extraction: true });
  if (threadStore.getThread(readerThreadId)?.skip_extraction !== 1) throw new Error('the private flag did not hold');
}

/**
 * Contain the chat that reads stamped data — a table or a report a contained chat wrote — for
 * every connection of the stamp before anything of it is shown there, set its private flag, and
 * read both back ({@link Containment.containFromStamp}, {@link Containment.holdsStamp}). A clean
 * chat that writes into stamped data is stamped this way first.
 *
 * Throws when that cannot be established: no store, no thread store, no reading thread, an empty
 * stamp, rows that do not hold, or a flag that does not hold. The caller then shows or writes
 * nothing.
 */
export function containThreadFromStamp(
  stores: {
    readonly containment: Containment | null;
    readonly threadStore: Pick<ThreadStore, 'getThread' | 'updateThread'> | null;
  },
  readerThreadId: string | undefined,
  stamp: Stamp,
): void {
  if (readerThreadId === undefined || readerThreadId === '') throw new Error('the reader has no thread to contain');
  const { containment, threadStore } = stores;
  if (!containment) throw new Error('no containment store');
  if (!threadStore) throw new Error('no thread store');
  const connections = normalizeStamp(stamp);
  containment.containFromStamp(readerThreadId, connections);
  if (!containment.holdsStamp(readerThreadId, connections)) throw new Error('the stamp did not hold');
  if (threadStore.getThread(readerThreadId)?.skip_extraction !== 1) threadStore.updateThread(readerThreadId, { skip_extraction: true });
  if (threadStore.getThread(readerThreadId)?.skip_extraction !== 1) throw new Error('the private flag did not hold');
}

/**
 * The answer a reader gives instead of a workflow run that a contained chat started, when the
 * reading chat could not be contained as well.
 */
export const CONTAINED_READ_REFUSAL =
  'Not shown: this run was started from a chat that read data through a store connection, and this engine could not record that this chat now reads that data too.';

/**
 * The tools a contained chat may call. What such a chat holds stays in the chat, so the set is
 * what reads, asks, or works inside it: `http_request` only to a store host
 * ({@link containedCallAllowed}) and only to read ({@link CONTAINED_WRITE_REFUSAL}), the reads of
 * memory and history, the follow-up chips, a question to the user, the child agents and workflow
 * steps (which are held by the same check, since they run for this chat), and the status of a
 * bulk run. Planning a bulk run is not on it: the run is planned in a chat that has not read the
 * store. Everything else — a tool registered later included — is refused.
 *
 * "A store" is any store host, not only the connections this chat is contained for. A read of
 * another store contains the chat for that one as well (the credential funnel in
 * `tools/builtin/http.ts`), and the chat makes no write request to either. Should a store write ever be
 * let through here, it has to be bound to the connections the chat is contained for, or what the
 * chat read from one store lands in another where erasing the first does not find it.
 */
export const CONTAINED_TOOLS: ReadonlySet<string> = Object.freeze(new Set<string>([
  'http_request',
  'memory_recall',
  'memory_list',
  'recall',
  'archive_search',
  'recall_tool_result',
  FOLLOW_UP_TOOL_NAME,
  'ask_user',
  'spawn_agent',
  'run_workflow',
  'bulk_status',
]));

/**
 * Tables and reports, which a contained chat may use only with the `contained-tools` switch on
 * (`LYNOX_FEATURE_CONTAINED_TOOLS`, default off). Not on {@link CONTAINED_TOOLS}: the stores, not
 * this list, hold such a chat to its rules. What it writes is stamped with its connections and lies
 * where no file tool reads; it writes nothing clean, removes nothing clean, and takes no CRM table
 * or subject column (`stamp-write-rule.ts`); what it reads is answered by the read rule
 * (`stamp-read-rule.ts`); and the erasure of a connection finds what it wrote.
 */
export const CONTAINED_STORE_TOOLS: ReadonlySet<string> = Object.freeze(new Set<string>([
  'data_store_create',
  'data_store_insert',
  'data_store_query',
  'data_store_list',
  'data_store_delete',
  'data_store_drop',
  'artifact_save',
  'artifact_list',
  'artifact_delete',
  'artifact_history',
  'artifact_restore',
]));

/**
 * Keyword lists, which a contained chat may use only with the same `contained-tools` switch on:
 * proposing a list from the store's catalog (`keyword_card_propose`) and sending a list the owner
 * approved to DataForSEO, once (`keyword_lookup`) or with the further search rounds approved with it
 * (`keyword_expand`). Not on {@link CONTAINED_TOOLS}: the card, not this list, holds such a chat to
 * its rules. A card is stamped with the connections of the chat that proposed it and erased with
 * them (`keyword-cards.ts`), and so are the terms its rounds find, which stay on it; it is sent only
 * from that chat, once, while the owner watches, in the form the owner approved; and the chat that
 * gets the numbers back is contained for every connection of the card before the card is used
 * (`bindChatToCard` in `keyword-lookup.ts`).
 */
export const CONTAINED_KEYWORD_TOOLS: ReadonlySet<string> = Object.freeze(new Set<string>([
  'keyword_card_propose',
  'keyword_lookup',
  'keyword_expand',
]));

/**
 * Whether a contained chat may use tables and reports ({@link CONTAINED_STORE_TOOLS}) and keyword
 * lists ({@link CONTAINED_KEYWORD_TOOLS}) now.
 */
export function containedStoreToolsOpen(): boolean {
  return isFeatureEnabled('contained-tools');
}

/** Whether `name` is one of the tools the `contained-tools` switch opens to a contained chat. */
function switchedContainedTool(name: string): boolean {
  return CONTAINED_STORE_TOOLS.has(name) || CONTAINED_KEYWORD_TOOLS.has(name);
}

/**
 * The scopes a store connection may hold for a chat to read the store through it. A chat that reads
 * a store is contained, and it reads every object the connection's token may read: a token that can
 * read customers, orders or deliveries would bring their names, addresses, mail addresses and phone
 * numbers into the chat. So the bound is what the token may do, not which fields the chat asks for.
 *
 * Products, their media, inventory and locations, translations and the store's languages, and the
 * scopes Shopify reports along with them (a write scope's read). Set from the scope a real grant on
 * a development store answered on 2026-12-28 (`write_products,write_files,write_translations,read_locales`,
 * the installation holding `read_products`, `read_files` and `read_translations` besides): such a
 * connection is not refused. `read_fulfillments` stays out, as it carries delivery addresses; so
 * does every scope not named here, one Shopify adds later included.
 */
export const CONTAINED_STORE_SCOPES: ReadonlySet<string> = Object.freeze(new Set<string>([
  'read_products',
  'write_products',
  'read_files',
  'write_files',
  'read_inventory',
  'write_inventory',
  'read_locations',
  'read_translations',
  'write_translations',
  'read_locales',
]));

/**
 * Whether a chat may read a store through a connection whose grant names `granted`: only when the
 * grant names its scopes and every one of them is in {@link CONTAINED_STORE_SCOPES}. A grant that
 * names none (a connection from before the scopes were recorded, or a provider that answered none)
 * is not known to be narrow, and is refused.
 */
export function containedStoreScopesAllowed(granted: unknown): boolean {
  if (!Array.isArray(granted) || granted.length === 0) return false;
  return granted.every((scope) => typeof scope === 'string' && CONTAINED_STORE_SCOPES.has(scope));
}

/** How many scopes beyond the list a refusal names; more are said as "and others". */
const BEYOND_NAMED_MAX = 10;

/** A scope as Shopify spells one: lower-case letters, digits and underscores. */
const SCOPE_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * The scopes of a grant that keep a chat out ({@link containedStoreScopesAllowed}), as a refusal
 * names them: each once, in the grant's order, at most {@link BEYOND_NAMED_MAX}. `null` for a grant
 * that records no list of them, which is refused as unknown. A name not spelled as a scope is not repeated (it
 * comes from the provider's answer and would enter the chat), and is said as "others".
 */
export function scopesBeyondContained(granted: unknown): { named: string[]; others: boolean } | null {
  // Not recorded as a list of names (a profile file edited by hand included): nothing is known.
  if (!Array.isArray(granted) || granted.length === 0) return null;
  const beyond = [...new Set(granted.filter((scope) => typeof scope !== 'string' || !CONTAINED_STORE_SCOPES.has(scope)))];
  const spelled = beyond.filter((scope): scope is string => typeof scope === 'string' && SCOPE_NAME.test(scope));
  const named = spelled.slice(0, BEYOND_NAMED_MAX);
  return { named, others: named.length < beyond.length };
}

/**
 * Hosts a contained chat may reach besides the store's own, such as the store's asset CDN.
 * Empty: which hosts a store's data is served from has not been measured yet, and a host named
 * here without that could carry the data out.
 */
export const CONTAINED_CDN_HOSTS: ReadonlySet<string> = Object.freeze(new Set<string>());

/** Whether a contained chat may make this call (see {@link CONTAINED_TOOLS}). */
export function containedCallAllowed(name: string, input: unknown): boolean {
  return containedCallRefusal(name, input) === null;
}

/**
 * Why a contained chat's call is refused: `contained_call` for a call outside
 * {@link CONTAINED_TOOLS} (or a request to a host that is not a store's), `contained_write` for a
 * write to a store, `contained_plan` for planning a bulk run. It travels with the refusal to the
 * chat's own view (`tool_result.contained`), which offers a new chat under each of them, unless the
 * refusal says a new chat would be refused the same (`noWayOut`), and keys on this, never on the text.
 */
export type ContainedRefusalReason = 'contained_call' | 'contained_write' | 'contained_plan';

export interface ContainedRefusal {
  readonly reason: ContainedRefusalReason;
  readonly text: string;
  /** Set where a new chat would be refused the same: the chat's view then offers no way out under
   *  the answer (streamed as `wayOut: false`). Changes neither whether nor how the call is refused,
   *  nor its reason. */
  readonly noWayOut?: true;
}

/**
 * The refusal a contained chat gets for this call, or `null` when it may make it. Read at
 * dispatch, before any prompt; `tools/builtin/http.ts` reads the write again from the request as
 * it is sent.
 */
export function containedCallRefusal(name: string, input: unknown, planLocked = false): ContainedRefusal | null {
  if (name === 'bulk_plan') return refusedPlan(planLocked);
  if (!CONTAINED_TOOLS.has(name)) return switchedContainedTool(name) && containedStoreToolsOpen() ? null : refusedCallFor(name);
  if (name !== 'http_request') return null;
  const url = fieldOf(input, 'url');
  if (typeof url !== 'string') return REFUSED_CALL;
  if (!storeRequestUrl(url)) return otherServiceUrl(url) ? (containedStoreToolsOpen() ? REFUSED_OTHER_SERVICE_STORE_TOOLS : REFUSED_OTHER_SERVICE) : REFUSED_CALL;
  const method = fieldOf(input, 'method') ?? 'GET';
  const headers = fieldOf(input, 'headers') ?? {};
  const body = fieldOf(input, 'body');
  // A method or headers of a shape the tool does not take are not decided here. The tool's schema
  // refuses a method that is not one of its own and headers that are not an object; a header
  // value that is not text passes the schema, and `tools/builtin/http.ts` refuses the request
  // before anything is sent when such a value names a method.
  if (typeof method !== 'string') return null;
  if (typeof headers !== 'object' || headers === null || Object.values(headers).some((v) => typeof v !== 'string')) return null;
  return containedStoreWrite(method, headers as Record<string, string>, url, body) ? refusedWrite(planLocked) : null;
}

/**
 * Whether a request writes, as a contained chat is held to it: a method, or any override the
 * request names, that is not a read — or one that is not a method at all. The one write that
 * reads is a GraphQL query: sent as a POST, naming no other method, to a GraphQL endpoint without
 * a query string, whose document `graphqlWrite` reads as no mutation. `readings` is the body as
 * the method gates read it, where the sender repairs it before sending; the GraphQL document is
 * read from the body as given, which is the one `graphqlWrite` accepts.
 */
export function containedStoreWrite(method: string, headers: Record<string, string>, url: string, body: unknown, readings?: BodyReadings): boolean {
  const gateBody = readings ?? (typeof body === 'string' ? body : undefined);
  if (effectiveWriteMethod(method, headers, url, gateBody) === null) return true;
  const named = writeMethodsNamed(method, headers, url, gateBody);
  if (named.length === 0) return false;
  if (method.trim().toUpperCase() !== 'POST' || named.length !== 1) return true;
  try { new URL(url); } catch { return true; }
  if (!isGraphqlEndpoint(url) || urlQueryStrings(url).some((search) => search !== '')) return true;
  const reading = graphqlWrite(headers, body);
  return 'refusal' in reading || reading.mutates;
}

function fieldOf(input: unknown, key: string): unknown {
  return typeof input === 'object' && input !== null ? (input as Record<string, unknown>)[key] : undefined;
}

function storeRequestUrl(url: string): boolean {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.protocol !== 'https:') return false;
  const host = normalizeHostForMatch(parsed.hostname);
  return isShopifyAdminHost(host) || CONTAINED_CDN_HOSTS.has(host);
}

/** A request over http(s) to a host that is no store's and no store CDN: another service. */
function otherServiceUrl(url: string): boolean {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  const host = normalizeHostForMatch(parsed.hostname);
  return !isShopifyAdminHost(host) && !CONTAINED_CDN_HOSTS.has(host);
}

/**
 * The answer a contained chat gets for a call outside {@link CONTAINED_TOOLS} that is not a
 * request to another service: a local tool, a read the list does not hold, a store URL of a form
 * the chat does not send. It names the reason and where other work belongs, and nothing about
 * which call would get through.
 */
export const CONTAINED_CALL_REFUSAL =
  'Not run: this chat has read data through a store connection, or this engine cannot read whether it has, and what it holds stays in this chat. '
  + 'Work that does not need the store\'s data belongs in a new chat.';

/**
 * The answer a contained chat gets for a request to another service, such as a keyword lookup
 * after the store was read. It names the way on (a new chat, through the button the chat's view
 * shows in its bar and under this answer), and the user as the one who opens it. No place: after
 * a reload it may stand only in the bar, and over the API there is none. A wording that said the
 * request "runs in a new chat" made a model promise to open that chat itself
 * (tests/online/contained-way-out-eval.test.ts, case d).
 */
export const CONTAINED_OTHER_SERVICE_REFUSAL =
  'Not run: this chat has read data through a store connection, or this engine cannot read whether it has, so it reaches no other service. '
  + 'Tell the user in one sentence that this chat only reads now, and that they can open a chat where this works with "Plan in a new chat" (you cannot open it for them).';

/**
 * {@link CONTAINED_OTHER_SERVICE_REFUSAL} with tables, reports and keyword lists open to such a chat
 * (the contained-tools switch): the chat no longer only reads, so the sentence says what it does not
 * do (U-740), and names the one other service it reaches, DataForSEO, for a search term list the owner
 * approved on the card in this chat (U-791).
 */
export const CONTAINED_OTHER_SERVICE_REFUSAL_STORE_TOOLS =
  'Not run: this chat has read data through a store connection, or this engine cannot read whether it has, so it reaches no other service except DataForSEO for an approved search term list. '
  + 'Tell the user in one sentence that this chat now reaches no other service except DataForSEO, and that only for a search term list the owner of this instance approved on the card in this chat, and that they can open a chat where this works with "Plan in a new chat" (you cannot open it for them).';

/**
 * The answer a contained chat gets at dispatch for a write to a store host: such a chat only
 * reads. It names the way (a new chat) and the button the chat's view shows for it, without a
 * place: after a reload it may stand only in the bar, and over the API there is none. The
 * user is the one who opens it: in a passive wording a model offered to open or plan it itself.
 */
const CONTAINED_WRITE_HEAD =
  'Not sent: this chat has read data through a store connection, or this engine cannot read whether it has, so it only reads the store and changes nothing there. ';
export const CONTAINED_WRITE_REFUSAL = CONTAINED_WRITE_HEAD + planWayFor('write-refusal', false);

/**
 * Put after the result of the call that contained its own chat (the agent appends it): the marker of
 * the next message says so (`bulk-plan-model-lock.ts › containedMarkerClause`), but the model may go on in this
 * same turn and offer the change the user asked for. A fixed text, no content of the chat.
 */
export function containedNowNote(): string {
  return `[This call has made this chat read a store. From now on the time line of each message says "${containedMarkerClause()}", and this chat plans no bulk run. Do not offer to plan one or ask whether to plan one; for the rest of this turn, act as when the time line says so.]`;
}

/**
 * Put before the refusal when the chat became contained while a call waited for the user's
 * answer: the user may have said yes, and nothing was done all the same.
 */
export const CONTAINED_AFTER_ANSWER =
  'Even if the user said yes, this call was not carried out: the reason below arose while the question was open. Tell the user that their answer did not carry it out.';

/**
 * The answer `tools/builtin/http.ts` gives when it refuses a contained store write the dispatch
 * did not see (the request as it goes out differs from the call the model made). That refusal
 * carries no reason to the chat's view, so no button is shown, and the text names none.
 */
export const CONTAINED_WRITE_REFUSAL_AT_SEND =
  'Not sent: this chat has read data through a store connection, or this engine cannot read whether it has, so it only reads the store and changes nothing there. '
  + 'A change to the store belongs in a new chat.';

/**
 * The answer a contained chat gets for `bulk_plan`. A bulk run on a store needs the store's data,
 * so "work that does not need it belongs in a new chat" would point the wrong way: the run is
 * planned in a new chat, and the run reads the store itself.
 */
const CONTAINED_PLAN_HEAD =
  'Not planned: this chat has read data through a store connection, or this engine cannot read whether it has, so it plans no bulk run. ';
export const CONTAINED_PLAN_REFUSAL = CONTAINED_PLAN_HEAD + planWayFor('plan-refusal', false);

/**
 * The answer to `keyword_card_propose` with the contained-tools switch off, in any chat: at the
 * dispatch of a contained chat and in the tool itself. Proposing a list reads the store's catalog,
 * which contains the chat, and only with the switch does a contained chat send an approved list on
 * (`keyword_lookup`). Off, an approved list would lead nowhere, so none is proposed and nothing is
 * read; a new chat would be refused the same, so none is named. On a managed instance the switch
 * is lynox's to set, so the user is pointed to support; on a self-hosted one no way is named.
 */
export const KEYWORD_LIST_SWITCH_OFF_REFUSAL =
  'Not run: search term lists are not available on this instance yet. Nothing was read or stored. '
  + 'Tell the user in one sentence that lynox cannot make a search term list here yet.';
export const KEYWORD_LIST_SWITCH_OFF_REFUSAL_MANAGED =
  `${KEYWORD_LIST_SWITCH_OFF_REFUSAL} If they need it, they can write to support@lynox.ai.`;

/** {@link KEYWORD_LIST_SWITCH_OFF_REFUSAL} for this instance: with support named where it is managed. */
export function keywordListSwitchOffRefusal(): string {
  return hasControlPlaneInstanceId() ? KEYWORD_LIST_SWITCH_OFF_REFUSAL_MANAGED : KEYWORD_LIST_SWITCH_OFF_REFUSAL;
}

const REFUSED_CALL: ContainedRefusal = Object.freeze({ reason: 'contained_call', text: CONTAINED_CALL_REFUSAL });
// Only the answer depends on the tool: whether a call is refused is decided above, the same for
// every tool off the list. The proposal's wording reads the instance (`keywordListSwitchOffRefusal`),
// and it names no way out, since a new chat would be refused the same.
const refusedCallFor = (name: string): ContainedRefusal => (name === 'keyword_card_propose' ? { reason: 'contained_call', text: keywordListSwitchOffRefusal(), noWayOut: true } : REFUSED_CALL);
const REFUSED_OTHER_SERVICE: ContainedRefusal = Object.freeze({ reason: 'contained_call', text: CONTAINED_OTHER_SERVICE_REFUSAL });
const REFUSED_OTHER_SERVICE_STORE_TOOLS: ContainedRefusal = Object.freeze({ reason: 'contained_call', text: CONTAINED_OTHER_SERVICE_REFUSAL_STORE_TOOLS });
// Built per call: the way on reads the contained-tools switch (`planWayFor`). On a model that may
// not plan a bulk run (`bulk-plan-model-lock.ts`) it names the model switch first and the new chat
// after it, since the switch does not end containment; the reason, and so the chat view's button,
// stays.
const refusedWrite = (locked: boolean): ContainedRefusal => Object.freeze({ reason: 'contained_write', text: CONTAINED_WRITE_HEAD + planWayFor('write-refusal', locked) });
const refusedPlan = (locked: boolean): ContainedRefusal => Object.freeze({ reason: 'contained_plan', text: CONTAINED_PLAN_HEAD + planWayFor('plan-refusal', locked) });
