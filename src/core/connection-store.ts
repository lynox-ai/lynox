import { randomBytes } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { EngineDb } from './engine-db.js';
import { cancelHeldProviderRecords, coveredGrantSet, writeConnectionRecord, type ConnectionRecordKind } from './connection-erasure.js';
import { EPOCH_START_SQL, currentGrantSql } from './grant-ledger.js';

/**
 * ConnectionStore — the S4b write/read layer over the engine.db `connections`
 * table (Foundation Rework v2, NOUN cluster-3). A Connection is a
 * credential-bearing OUTBOUND capability binding to an external system: the
 * non-secret shape lives in `config_json`, the secret material stays in
 * `vault.db` (this store only records the vault key NAMES in `vault_keys`).
 *
 * The store is deliberately KIND-GENERIC: `config_json` is an opaque TEXT blob
 * at this layer, so no per-kind type leaks in as `any`. The typed
 * `ApiProfile ⟺ config_json` (de)serialization lives with the caller (the api
 * layer, `api-store.ts`). Only `kind='api'` is wired in S4b; `mail`/`google`/
 * `push` remain deferred to later slices (the DDL comment reserves them, but no
 * unwired enum value is minted here).
 *
 * Single-authority (not an additive mirror): unlike the S3/S4a verb stores, the
 * `connections` table is the SOLE source of truth for the kinds it holds — the
 * legacy flat-JSON api profiles are imported once then retired (see
 * {@link import('./api-store.js').ApiStore.importFromDirectoryIfNeeded}). Where that import
 * stands is kept here too (`api_flat_import`), not in the profile directory.
 *
 * An `api` row is deleted only through {@link ConnectionStore.removeApiWithRecord}, which records
 * the removal and keeps the removed id (`api_removed_ids`): {@link ConnectionStore.remove} refuses
 * that kind, and its unscoped form leaves `api` rows alone.
 */

/**
 * Where the one-shot import of the API profile files from before the move to engine.db stands:
 * `open` (it runs at the next start), `done`, or `lost` (it can no longer be told which files are
 * new, so none is imported). No row: it was never mapped, or there was nothing to map.
 */
export type FlatImportState = 'open' | 'done' | 'lost';

/** A `connections` row as this store reads/writes it. `configJson` is opaque
 *  TEXT (the caller owns its typed schema); `vaultKeys` is a name-array (never
 *  secret material). Timestamps are DB-assigned on insert and present on reads. */
export interface ConnectionRow {
  id: string;
  /** `api` wired in S4b; `mail`/`google`/`push` reserved for later slices. */
  kind: string;
  name: string;
  subjectId: string | null;
  direction: string | null;
  configJson: string;
  vaultKeys: string[];
  status: string;
  /**
   * The grant the row is created with. Stored by the INSERT, and by an update only while the row
   * has none: a later grant on the same row never moves where its epoch starts.
   */
  firstGrantId?: string | null | undefined;
  /**
   * The opaque id a mandate's row in the instance trail names an API profile by (`apf_` + 16 hex),
   * for an INSERT of a `kind = 'api'` row only; another kind gets none. Omitted, the INSERT makes a
   * fresh one. An update never changes an id the row already has, and gives one to a row without.
   */
  trailId?: string | undefined;
  createdAt?: string | undefined;
  updatedAt?: string | undefined;
}

interface ConnectionDbRow {
  id: string;
  kind: string;
  name: string;
  subject_id: string | null;
  direction: string | null;
  config_json: string;
  vault_keys: string;
  status: string;
  created_at: string;
  updated_at: string;
}

/** Parse a stored `vault_keys` JSON array defensively — a malformed or
 *  non-array value degrades to `[]` rather than throwing on read-back. */
function parseVaultKeys(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

/** A fresh opaque id for an API profile: `apf_` and 16 hex, a label with no secret value. */
export function newApiTrailId(): string {
  return `apf_${randomBytes(8).toString('hex')}`;
}

export class ConnectionStore {
  private readonly db: Database.Database;

  constructor(engine: EngineDb) {
    this.db = engine.getDb();
  }

  /**
   * Upsert a connection (INSERT-or-update by id). Uses `ON CONFLICT DO UPDATE`
   * (not `INSERT OR REPLACE`) so `created_at` survives an update and the
   * inbound `triggers.source_connection_id` FK (ON DELETE SET NULL) is never
   * tripped by a delete+reinsert. `updated_at` is refreshed on every write.
   *
   * `subject_id` FK-guards implicitly: engine.db runs `foreign_keys = ON`, so a
   * non-null `subjectId` pointing at an absent subject throws — but the api
   * kind always passes `null` (no org binding yet), so that path isn't hit.
   *
   * `first_grant_id` (where the connection's epoch starts) takes only a grant the ledger holds for
   * this id as a beginning (`EPOCH_START_REASONS`): a grant copied in with a file from another
   * engine, or one the ledger records for another connection, is written as NULL. A start already
   * held stays. One that is empty or not a beginning of this id is filled only while the row has
   * no line of its own yet, that is while the grant it carried before this write is not one the
   * ledger holds for this id (a profile imported with another engine's grant, or with none): the
   * boot's `backfill` or `split` grant then becomes its start. A row that has a line of its own and
   * an empty start keeps it empty — the migration left it so because where it began cannot be told
   * (`epochStartByTimeSql`) — so a `new` grant minted in the middle of its life never becomes one.
   */
  upsert(row: ConnectionRow): void {
    const given = row.firstGrantId ?? null;
    const first = given !== null && this.db.prepare(
      `SELECT 1 FROM connection_grants WHERE ? = grant_id AND connection_id = ? AND kind = 'api' AND reason IN (${EPOCH_START_SQL})`,
    ).get(given, row.id) !== undefined ? given : null;
    this.db.prepare(`
      INSERT INTO connections (id, kind, name, subject_id, direction, config_json, vault_keys, status, first_grant_id, trail_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        name = excluded.name,
        subject_id = excluded.subject_id,
        direction = excluded.direction,
        config_json = excluded.config_json,
        vault_keys = excluded.vault_keys,
        status = excluded.status,
        first_grant_id = CASE
          WHEN EXISTS (SELECT 1 FROM connection_grants g WHERE connections.first_grant_id = g.grant_id
            AND g.connection_id = connections.id AND g.kind = 'api' AND g.reason IN (${EPOCH_START_SQL})) THEN connections.first_grant_id
          WHEN NOT EXISTS (SELECT 1 FROM connection_grants p WHERE p.connection_id = connections.id AND p.kind = 'api'
            AND ${currentGrantSql('connections.config_json')} = p.grant_id) THEN excluded.first_grant_id
          END,
        trail_id = COALESCE(connections.trail_id, excluded.trail_id),
        updated_at = datetime('now')
    `).run(
      row.id,
      row.kind,
      row.name,
      row.subjectId,
      row.direction,
      row.configJson,
      JSON.stringify(row.vaultKeys),
      row.status,
      first,
      row.kind === 'api' ? row.trailId ?? newApiTrailId() : null,
    );
  }

  /** The opaque id of the API profile `slug`, or undefined. Only `kind = 'api'`: another kind's
   *  row under the same id is never named as the profile. */
  trailIdOf(slug: string): string | undefined {
    const row = this.db.prepare("SELECT trail_id FROM connections WHERE id = ? AND kind = 'api'").get(slug) as { trail_id: string | null } | undefined;
    return row?.trail_id ?? undefined;
  }

  /** The slug of the API profile with the opaque id `trailId`, or undefined once it is deleted. */
  slugOfTrailId(trailId: string): string | undefined {
    const row = this.db.prepare("SELECT id FROM connections WHERE trail_id = ? AND kind = 'api'").get(trailId) as { id: string } | undefined;
    return row?.id;
  }

  /**
   * Gives every API profile row without an opaque id one; the boot runs it each time. The migration
   * runs once, and a row an older binary writes after a pin back would otherwise stay without.
   * Returns how many it filled.
   */
  fillApiTrailIds(): number {
    return this.db.prepare("UPDATE connections SET trail_id = 'apf_' || lower(hex(randomblob(8))) WHERE trail_id IS NULL AND kind = 'api'").run().changes;
  }

  /**
   * Upsert many rows ATOMICALLY (one transaction). Either every row lands or
   * none does — so a transient failure (lock, disk-full) mid-batch rolls the
   * whole batch back rather than leaving a partial import the caller would then
   * mistake for "done". Used by the one-shot flat-JSON → connections cutover.
   */
  upsertMany(rows: readonly ConnectionRow[]): void {
    const tx = this.db.transaction((batch: readonly ConnectionRow[]) => {
      for (const row of batch) this.upsert(row);
    });
    tx(rows);
  }

  /**
   * The rows of the flat-file import, stored and the import recorded `done` in the same
   * transaction: either both land or neither does, so a failed write leaves the import open.
   */
  importFlatRows(rows: readonly ConnectionRow[], now: Date): void {
    this.db.transaction(() => {
      this.upsertMany(rows);
      this.setFlatImportState('done', now);
    })();
  }

  /** The recorded state of the flat-file import, or null when none is recorded. */
  flatImportState(): FlatImportState | null {
    const row = this.db.prepare('SELECT state FROM api_flat_import WHERE id = 1').get() as { state: FlatImportState } | undefined;
    return row?.state ?? null;
  }

  /** Record the state of the flat-file import. */
  setFlatImportState(state: FlatImportState, now: Date): void {
    this.db.prepare(`INSERT INTO api_flat_import (id, state, changed_at) VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET state = excluded.state, changed_at = excluded.changed_at`).run(state, now.toISOString());
  }

  /**
   * What the last cleanup pass over the profile directory left there (`flat-file-cleanup.ts`): the
   * number of entries and the code that says why, on the state row. Written only when a state row
   * exists; returns whether one did.
   */
  setFlatLeft(count: number, code: string | null): boolean {
    return this.db.prepare('UPDATE api_flat_import SET left_count = ?, left_code = ? WHERE id = 1').run(count, code).changes > 0;
  }

  /** What the state row records of the last cleanup pass ({@link setFlatLeft}), or null without a state row. */
  flatLeft(): { count: number; code: string | null } | null {
    const row = this.db.prepare('SELECT left_count, left_code FROM api_flat_import WHERE id = 1').get() as { left_count: number; left_code: string | null } | undefined;
    return row === undefined ? null : { count: row.left_count, code: row.left_code };
  }

  /** Whether `id` is an API connection's row now: asked at the moment a copy of it is judged. */
  isApiLive(id: string): boolean {
    return this.db.prepare("SELECT 1 FROM connections WHERE id = ? AND kind = 'api'").get(id) !== undefined;
  }

  /** Whether `id` is the id of an API connection that was removed ({@link removeApiWithRecord}), asked now. */
  isApiRemoved(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM api_removed_ids WHERE id = ?').get(id) !== undefined;
  }

  /** The ids of the API connections that were removed ({@link removeApiWithRecord}). */
  removedApiIds(): Set<string> {
    const rows = this.db.prepare('SELECT id FROM api_removed_ids').all() as Array<{ id: string }>;
    return new Set(rows.map((r) => r.id));
  }

  /** Read one connection by exact id. */
  get(id: string): ConnectionRow | undefined {
    const row = this.db.prepare(
      `SELECT id, kind, name, subject_id, direction, config_json, vault_keys, status, created_at, updated_at
       FROM connections WHERE id = ?`,
    ).get(id) as ConnectionDbRow | undefined;
    return row ? this._map(row) : undefined;
  }

  /** All connections of a kind, oldest first (the `id` tiebreaker makes the order
   *  deterministic when a bulk import shares a second-resolution created_at). */
  getByKind(kind: string): ConnectionRow[] {
    const rows = this.db.prepare(
      `SELECT id, kind, name, subject_id, direction, config_json, vault_keys, status, created_at, updated_at
       FROM connections WHERE kind = ? ORDER BY created_at ASC, id ASC`,
    ).all(kind) as ConnectionDbRow[];
    return rows.map(r => this._map(r));
  }

  /** All connections, oldest first (deterministic `id` tiebreaker). */
  list(): ConnectionRow[] {
    const rows = this.db.prepare(
      `SELECT id, kind, name, subject_id, direction, config_json, vault_keys, status, created_at, updated_at
       FROM connections ORDER BY created_at ASC, id ASC`,
    ).all() as ConnectionDbRow[];
    return rows.map(r => this._map(r));
  }

  /** How many connections of a kind exist (the import one-shot guard). */
  count(kind: string): number {
    const { c } = this.db.prepare('SELECT COUNT(*) AS c FROM connections WHERE kind = ?').get(kind) as { c: number };
    return c;
  }

  /**
   * Delete a connection by id. Returns whether a row was removed. The inbound
   * `triggers.source_connection_id` FK nulls out automatically (ON DELETE SET NULL).
   *
   * `kind` scopes the delete: since `id` is a global PK but ids are agent-slugged
   * per kind, a caller owning one kind (e.g. the api layer) passes its `kind` so a
   * cross-kind id collision can never delete a neighbour's connection once
   * mail/google/push land. Omit `kind` for a delete-by-PK of any kind but `api`.
   *
   * An `api` row is never deleted here: it goes through {@link removeApiWithRecord}, which records
   * the removal and keeps the removed id, so that a profile file from before the move to engine.db
   * does not bring it back. Asked for `api`, this throws.
   */
  remove(id: string, kind?: string): boolean {
    if (kind === 'api') throw new Error('An API connection is removed with its record (removeApiWithRecord), not here.');
    const stmt = kind === undefined
      ? this.db.prepare("DELETE FROM connections WHERE id = ? AND kind <> 'api'")
      : this.db.prepare('DELETE FROM connections WHERE id = ? AND kind = ?');
    const result = kind === undefined ? stmt.run(id) : stmt.run(id, kind);
    return result.changes > 0;
  }

  /**
   * Delete an `api` connection and write the record of its removal in the same transaction
   * (PRD source-connection R8-3): the record is written only when the row is there, while it
   * still is, so it can read the row's epoch. Either both land or neither does.
   *
   * The removed id is kept in the same transaction (`api_removed_ids`), only once the row was
   * deleted, so that the import of the profile files from before the move to engine.db passes a
   * file with that id over. Nothing is written when there is no row.
   */
  removeApiWithRecord(id: string, kind: ConnectionRecordKind, now: Date, onSuperseded?: (recordIds: readonly number[]) => void): boolean {
    return this.db.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM connections WHERE id = ? AND kind = 'api'").get(id) === undefined) return false;
      // A provider's erasure still held is superseded only by an owner's erasure that covers every
      // grant the provider's covers. A closing record erases nothing, and an erasure whose set is
      // `null` (an epoch that cannot be told) covers nothing: then the provider's stays held and
      // runs. `onSuperseded` writes their audit rows in this transaction.
      if (kind === 'erasure') {
        const superseded = cancelHeldProviderRecords(this.db, id, now, undefined, coveredGrantSet(this.db, id) ?? []);
        if (superseded.length > 0) onSuperseded?.(superseded);
      }
      writeConnectionRecord(this.db, id, kind, now);
      // Its webhook triggers refuse every delivery from now on, in the delete's own transaction:
      // the foreign key only empties `source_connection_id`, and a subscription the instance could
      // not delete still carries their route tokens. The state stays when the row loses the id, so
      // the trigger shows why it no longer runs.
      this.db.prepare(
        `UPDATE triggers SET condition_json = json_set(condition_json, '$.webhook.state', 'connection_removed'), updated_at = datetime('now')
         WHERE source = 'webhook' AND source_connection_id = ? AND json_type(condition_json, '$.webhook') = 'object'`,
      ).run(id);
      const deleted = this.db.prepare("DELETE FROM connections WHERE id = ? AND kind = 'api'").run(id).changes > 0;
      if (deleted) this.db.prepare('INSERT OR REPLACE INTO api_removed_ids (id, removed_at) VALUES (?, ?)').run(id, now.toISOString());
      return deleted;
    })();
  }

  /**
   * The engine.db connection, for the one writer of a provider's record that is not a delete
   * (`ApiStore.markRevokedWithRecord`), which stores the refusal and the record in one
   * transaction. @internal — the source guard pins who calls the record writer with it.
   */
  recordDb(): Database.Database {
    return this.db;
  }

  private _map(row: ConnectionDbRow): ConnectionRow {
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      subjectId: row.subject_id,
      direction: row.direction,
      configJson: row.config_json,
      vaultKeys: parseVaultKeys(row.vault_keys),
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
