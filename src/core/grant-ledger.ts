import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';

/**
 * Why a grant was minted. `new` — the connection was created. `consent` — a new
 * authorization arrived (the OAuth callback). `credentials` — a save changed the
 * credentials the connection is configured with (see `credentialTuple`).
 * `backfill` — the boot found a connection without a grant this ledger knows.
 * `split` — the boot found two connections sharing one grant and gave one a fresh one.
 * `baseline` — the boot found a grant with no stored credential fingerprints, minted before
 * they were recorded. `secret-write` — the user stored a credential the connection reads.
 * `secret-changed` — the boot found a credential the connection reads that is not the one its
 * grant recorded. `exchange` — a token exchange ran on a credential the grant never recorded.
 * `rekey` — the boot found the grant's fingerprints taken under another vault key.
 * `engine-write` — a token exchange of another connection wrote a name this one reads.
 * `scope-change` — a refresh of a `google` token came back with other scopes; it continues the
 * epoch of the grant it refreshed, never begins one.
 */
export type GrantMintReason = 'new' | 'consent' | 'credentials' | 'backfill' | 'split'
  | 'baseline' | 'secret-write' | 'secret-changed' | 'exchange' | 'rekey' | 'engine-write'
  | 'scope-change';

/**
 * The mint reasons that begin a connection's own line of grants: its creation (`new`), and the
 * boot giving it a grant of its own because the one it carried was absent, unknown or recorded
 * for another connection (`backfill`, `split` — the same branch of `ApiStore.backfillGrants`,
 * told apart only by how many profiles held the grant). Every other reason continues a line.
 * Where an epoch starts (`connections.first_grant_id`) is always one of these: the one list the
 * erasure's epoch, the write that keeps the start, and the migration that set it all read.
 */
export const EPOCH_START_REASONS: readonly GrantMintReason[] = ['new', 'backfill', 'split'];

/**
 * The mint reasons that open an epoch of a kind whose row carries none (`google`, held in
 * `connection_epochs`): a new consent, and the boot giving a stored token a grant of its own.
 * Every consent opens a new epoch; nothing joins an open one but a `scope-change`.
 * {@link EPOCH_START_REASONS} stays the one list for `api`.
 */
export const EPOCH_OPEN_REASONS: readonly GrantMintReason[] = ['consent', 'backfill'];

/** {@link EPOCH_START_REASONS} as an SQL list, for a statement that cannot bind an array. */
export const EPOCH_START_SQL = EPOCH_START_REASONS.map((r) => `'${r}'`).join(', ');

/** The grant a stored profile carries (`config_json`), as an SQL expression; NULL when it is not readable. */
export function currentGrantSql(configJson: string): string {
  return `CASE WHEN json_valid(${configJson}) THEN json_extract(${configJson}, '$.oauth_grant.grant_id') END`;
}

/**
 * Where a connection row's epoch starts, read from the ledger by time: an SQL expression over the
 * row's `id`, `created_at` and `config_json` (the column references are passed in, so the
 * migration and the store's write read one rule). It is the earliest beginning grant of the id
 * minted from `created_at` on, with two seconds of tolerance, because a save mints its grant and
 * writes the row in one transaction on the same second-precision clock and the mint can fall a
 * second before the INSERT. It is NULL, so the erasure covers nothing, when:
 *  - two beginnings fall within two seconds of `created_at`: a connection removed and set up again
 *    under the same id inside the tolerance, where which grant began this row cannot be told;
 *  - the row's current grant (`config_json`) is not a grant the ledger holds for this id, or is
 *    older than every candidate: the row has no line of its own yet (a file imported with another
 *    engine's grant), so a lone candidate can be an earlier connection's; the boot gives it a
 *    `backfill` or `split` grant, and the store's write that records it sets the start;
 *  - no beginning was minted from `created_at` on (a clock stepped back).
 *
 * This is the one place where the clock decides. The epoch itself runs by rowid from the start
 * (`connection-erasure.ts`, "a clock can step back; the rowid does not"); the clock only marks the
 * window around the row's creation and, inside it, which beginning came first. Within that window a
 * second beginning makes the start empty, so a clock stepped back cannot move the start to a later
 * grant of the row: a later grant read as earlier than the creation grant falls into the window with
 * it. A clock stepped back past the window leaves no candidate, and the start empty.
 */
export function epochStartByTimeSql(id: string, createdAt: string, configJson: string): string {
  const current = `(SELECT cur.rowid FROM connection_grants cur WHERE cur.connection_id = ${id} AND cur.kind = 'api'
      AND cur.grant_id = ${currentGrantSql(configJson)})`;
  return `CASE
    WHEN (SELECT COUNT(*) FROM connection_grants w
           WHERE w.connection_id = ${id} AND w.kind = 'api' AND w.reason IN (${EPOCH_START_SQL})
             AND datetime(w.minted_at) BETWEEN datetime(${createdAt}, '-2 seconds') AND datetime(${createdAt}, '+2 seconds')) > 1
      THEN NULL
    ELSE (SELECT g.grant_id FROM connection_grants g
           WHERE g.connection_id = ${id} AND g.kind = 'api' AND g.reason IN (${EPOCH_START_SQL})
             AND datetime(g.minted_at) >= datetime(${createdAt}, '-2 seconds')
             AND g.rowid <= ${current}
           ORDER BY datetime(g.minted_at), g.rowid LIMIT 1)
  END`;
}

/** One epoch of a kind whose row carries none, as `connection_epochs` stores it. */
export interface ConnectionEpochRow {
  epoch_id: string;
  kind: string;
  connection_id: string;
  first_grant_id: string;
  last_grant_id: string;
  opened_at: string;
  closed_at: string | null;
  closed_record_id: number | null;
}

const EPOCH_COLUMNS = 'epoch_id, kind, connection_id, first_grant_id, last_grant_id, opened_at, closed_at, closed_record_id';

export interface GrantLedgerRow {
  grant_id: string;
  connection_id: string;
  kind: string;
  reason: GrantMintReason;
  minted_at: string;
}

/**
 * The grant ledger over engine.db `connection_grants` (PRD connection-attribution A1).
 *
 * A grant is one epoch of a connection: what is stored under it came from the credentials
 * the connection had then. The ledger maps every grant ever minted to its connection, and
 * it keeps that row after the connection itself is deleted — the row is the only thing that
 * still says which connection a superseded grant belonged to.
 *
 * The ledger only records. Which save mints is decided in one place per kind: `ApiStore` for
 * `api`, and `mintGoogleGrant` (`connection-erasure.ts`) for `google`, which also keeps that
 * kind's epochs. Those two are the only callers of {@link mint}.
 */
export class GrantLedger {
  constructor(private readonly db: Database.Database) {}

  /** Mint a fresh grant id for `connectionId` and record it. Returns the id. */
  mint(connectionId: string, kind: string, reason: GrantMintReason): string {
    const grantId = randomUUID();
    this.db
      .prepare('INSERT INTO connection_grants (grant_id, connection_id, kind, reason) VALUES (?, ?, ?, ?)')
      .run(grantId, connectionId, kind, reason);
    return grantId;
  }

  get(grantId: string): GrantLedgerRow | undefined {
    return this.db
      .prepare('SELECT grant_id, connection_id, kind, reason, minted_at FROM connection_grants WHERE grant_id = ?')
      .get(grantId) as GrantLedgerRow | undefined;
  }

  /**
   * Every grant the connection of `kind` was ever given, oldest first. Scoped by kind: an `api`
   * profile and the Google connection can share the id `google`, and neither reads the other's.
   */
  forConnection(connectionId: string, kind = 'api'): GrantLedgerRow[] {
    return this.db
      .prepare('SELECT grant_id, connection_id, kind, reason, minted_at FROM connection_grants WHERE connection_id = ? AND kind = ? ORDER BY minted_at, rowid')
      .all(connectionId, kind) as GrantLedgerRow[];
  }

  /** The newest grant of the connection of `kind`, by insertion order (a clock can step back; the rowid does not). */
  latest(connectionId: string, kind = 'api'): GrantLedgerRow | undefined {
    return this.db
      .prepare('SELECT grant_id, connection_id, kind, reason, minted_at FROM connection_grants WHERE connection_id = ? AND kind = ? ORDER BY rowid DESC LIMIT 1')
      .get(connectionId, kind) as GrantLedgerRow | undefined;
  }

  // ── Epochs of a kind whose row carries none (`google`) ─────────────────────────────────────
  //
  // Every statement over `connection_epochs` and `connection_epoch_grants` lives here. The
  // callers compose them inside one transaction with the record that closes an epoch.

  /** The open epoch of `(kind, connectionId)`, if there is one. */
  openEpoch(kind: string, connectionId: string): ConnectionEpochRow | undefined {
    return this.db
      .prepare(`SELECT ${EPOCH_COLUMNS} FROM connection_epochs WHERE kind = ? AND connection_id = ? AND closed_at IS NULL`)
      .get(kind, connectionId) as ConnectionEpochRow | undefined;
  }

  /** The epoch `epochId`. */
  epoch(epochId: string): ConnectionEpochRow | undefined {
    return this.db.prepare(`SELECT ${EPOCH_COLUMNS} FROM connection_epochs WHERE epoch_id = ?`).get(epochId) as ConnectionEpochRow | undefined;
  }

  /** The epoch of `kind` that `grantId` belongs to, or undefined when no epoch of that kind holds it. */
  epochOf(grantId: string, kind: string): string | undefined {
    return (this.db.prepare(`SELECT m.epoch_id FROM connection_epoch_grants m JOIN connection_epochs e ON e.epoch_id = m.epoch_id
      WHERE m.grant_id = ? AND e.kind = ?`).get(grantId, kind) as { epoch_id: string } | undefined)?.epoch_id;
  }

  /**
   * Whether `grantId` lies in an open epoch of `kind`: the one membership test. A close by grant,
   * the join of a `scope-change` and the boot's close all ask this, and none compares with
   * `last_grant_id`. An epoch of another kind never counts.
   */
  grantInOpenEpoch(grantId: string, kind: string): boolean {
    return this.db.prepare(`SELECT 1 FROM connection_epoch_grants m JOIN connection_epochs e ON e.epoch_id = m.epoch_id
      WHERE m.grant_id = ? AND e.kind = ? AND e.closed_at IS NULL`).get(grantId, kind) !== undefined;
  }

  /** The grants the epoch holds, in the order they were mapped to it. */
  epochGrants(epochId: string): string[] {
    return (this.db.prepare('SELECT grant_id FROM connection_epoch_grants WHERE epoch_id = ? ORDER BY rowid').all(epochId) as Array<{ grant_id: string }>)
      .map((r) => r.grant_id);
  }

  /** Open a new epoch of `(kind, connectionId)` with `grantId` as its first grant. Returns its id. */
  startEpoch(kind: string, connectionId: string, grantId: string, now: Date): string {
    const epochId = randomUUID();
    this.db.prepare(`INSERT INTO connection_epochs (epoch_id, kind, connection_id, first_grant_id, last_grant_id, opened_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(epochId, kind, connectionId, grantId, grantId, now.toISOString());
    this.db.prepare('INSERT INTO connection_epoch_grants (grant_id, epoch_id) VALUES (?, ?)').run(grantId, epochId);
    return epochId;
  }

  /** Map `grantId` to the open epoch `epochId` as its newest grant. Throws when the epoch is not open. */
  joinEpoch(epochId: string, grantId: string): void {
    const changed = this.db.prepare('UPDATE connection_epochs SET last_grant_id = ? WHERE epoch_id = ? AND closed_at IS NULL').run(grantId, epochId).changes;
    if (changed === 0) throw new Error('A grant can only join an open epoch.');
    this.db.prepare('INSERT INTO connection_epoch_grants (grant_id, epoch_id) VALUES (?, ?)').run(grantId, epochId);
  }

  /** Close the open epoch `epochId` by the record `recordId`. Its last grant stays as it is. Returns whether it closed. */
  closeEpoch(epochId: string, recordId: number, now: Date): boolean {
    return this.db.prepare('UPDATE connection_epochs SET closed_at = ?, closed_record_id = ? WHERE epoch_id = ? AND closed_at IS NULL')
      .run(now.toISOString(), recordId, epochId).changes > 0;
  }

  /** The closed epoch of `kind` `grantId` belongs to and the cause of the record that closed it; undefined when it lies in none. */
  closedEpochOf(grantId: string, kind: string): { readonly epochId: string; readonly cause: string | null } | undefined {
    return this.db.prepare(`SELECT e.epoch_id AS epochId, r.cause AS cause FROM connection_epoch_grants m
      JOIN connection_epochs e ON e.epoch_id = m.epoch_id
      LEFT JOIN connection_records r ON r.id = e.closed_record_id
      WHERE m.grant_id = ? AND e.kind = ? AND e.closed_at IS NOT NULL`).get(grantId, kind) as { epochId: string; cause: string | null } | undefined;
  }

  /**
   * Record `hosts` as the grant's host set (PRD connection-attribution A4), unless it is the set
   * the grant's newest snapshot already holds. A snapshot is the FULL set, sorted and without
   * duplicates, so two snapshots compare as strings. Returns whether it wrote one.
   */
  recordHosts(grantId: string, hosts: readonly string[]): boolean {
    const json = JSON.stringify([...new Set(hosts)].sort());
    if (this.latestHosts(grantId) === json) return false;
    this.db.prepare('INSERT INTO connection_grant_hosts (grant_id, hosts_json) VALUES (?, ?)').run(grantId, json);
    return true;
  }

  /** The grant's newest host snapshot as stored (a sorted JSON array), by insertion order (`id`). */
  latestHosts(grantId: string): string | undefined {
    const row = this.db
      .prepare('SELECT hosts_json FROM connection_grant_hosts WHERE grant_id = ? ORDER BY id DESC LIMIT 1')
      .get(grantId) as { hosts_json: string } | undefined;
    return row?.hosts_json;
  }

  /** Every host snapshot of the grant, oldest first. */
  hostsHistory(grantId: string): Array<{ hosts: string[]; from_at: string }> {
    const rows = this.db
      .prepare('SELECT hosts_json, from_at FROM connection_grant_hosts WHERE grant_id = ? ORDER BY id')
      .all(grantId) as Array<{ hosts_json: string; from_at: string }>;
    return rows.map((r) => ({ hosts: JSON.parse(r.hosts_json) as string[], from_at: r.from_at }));
  }

  /** Whether a transaction is open on the ledger's connection. */
  inTransaction(): boolean {
    return this.db.inTransaction;
  }

  /** Run `fn` in one transaction, so a mint and the save that carries it land together. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
}
