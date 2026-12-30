/**
 * Unified Agent Memory — SQLite storage layer.
 *
 * Replaces LadybugDB (KuzuGraph) with a single crash-safe SQLite database.
 * Uses better-sqlite3 (already a project dependency) with WAL mode.
 *
 * Tables: memories, entities, relations, mentions, cooccurrences, supersedes,
 *         thread_insights, metrics.
 */
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { embedToBlob, blobToEmbed, cosineSimilarity } from './embedding.js';
import { channels } from './observability.js';
import { SQLITE_BUSY_TIMEOUT_MS, scrubFreedPages, zeroDeletedContent } from './sqlite-constants.js';
import { DEFAULT_PROVENANCE_KIND, type ProvenanceKind } from '../types/memory.js';
import { canSupersede, provenanceRank } from './provenance.js';
import {
  chainEndCountsSql, logChainEndCounts, reapRetiredSourceSql, repointRelationsSql, repointToChainEndSql,
  sourceDeletedSql, sourceKeptSql,
} from './relation-source.js';

/** Row cap for an `exhaustive` similarity scan (dedup). 50× the old dedup floor
 *  of 100 so an older duplicate past the newest window is caught, but still a
 *  hard ceiling: an uncapped SELECT would do an O(N) blob-decode + cosine on
 *  every store() for a large, ceiling-less scope (e.g. `global`). A single scope
 *  realistically stays well under this because dedup + GC keep it bounded. */
const DEDUP_EXHAUSTIVE_SCAN_LIMIT = 5_000;

/** Escape SQLite LIKE metacharacters so a literal user string matches literally.
 *  The backslash MUST be escaped FIRST (it is the ESCAPE char), then `%` and `_`.
 *  Every call site that feeds literal user memory text into `text LIKE ?` MUST
 *  pair this with `ESCAPE '\'` — business memory routinely contains `%` ("20%
 *  Rabatt") / `_`, and an unescaped metachar turns a targeted match into a
 *  wildcard over-match (a GDPR over-deletion on the erase path). */
function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, c => `\\${c}`);
}

// ── Row Types (internal, not exported) ──────────────────────────

export interface MemoryRow {
  id: string;
  text: string;
  namespace: string;
  scope_type: string;
  scope_id: string;
  source_run_id: string | null;
  source_episode_id: string | null;
  provider: string | null;
  embedding: Buffer | null;
  confidence: number;
  is_active: number;
  superseded_by: string | null;
  retrieval_count: number;
  confirmation_count: number;
  last_retrieved_at: string | null;
  created_at: string;
  updated_at: string;
  // v5 provenance lifecycle — present on every row (NOT NULL DEFAULT backfill).
  source_type: string;
  source_tool_name: string | null;
  // v6 Wave 1 evidence — the derivation inputs for source_type. Optional on the row
  // type (like `subject_id`): the write path always sets them, but not every recall
  // SELECT projects them. `source_channel` is NULL on pre-evidence (v5-era) rows;
  // `source_untrusted` DEFAULT 0. `embedding_model` (§1.7) is the vector-space identity.
  source_channel?: string | null | undefined;
  source_untrusted?: number | undefined;
  embedding_model?: string | null | undefined;
  // Foundation Rework v2 — Context-Hierarchy Scoping (Slice C). The engine.db recall
  // path (MemoryGraphStore) projects the memory's PRIMARY subject (the thread anchor
  // it inherited in Slice B, or the person/org heuristic pick) so retrieval can weight
  // it against the active thread's context hierarchy. Absent (undefined) on the LEGACY
  // agent-memory.db path — that table has no subject column — which the walk-up treats
  // as a neutral (scope_type-weighted) memory, keeping back-compat.
  subject_id?: string | null | undefined;
}

export interface EntityRow {
  id: string;
  canonical_name: string;
  entity_type: string;
  aliases: string;       // JSON array
  description: string;
  scope_type: string;
  scope_id: string;
  mention_count: number;
  embedding: Buffer | null;
  metadata: string;      // JSON object
  first_seen_at: string;
  last_seen_at: string;
}

export interface RelationRow {
  id: string;
  from_entity_id: string;
  to_entity_id: string;
  relation_type: string;
  description: string;
  confidence: number;
  source_memory_id: string | null;
  /** The memory whose text the description came from (v8); never moved. Absent on rows built by hand. */
  origin_memory_id?: string | null | undefined;
  created_at: string;
}

export interface MentionRow {
  memory_id: string;
  entity_id: string;
  mention_type: string;
  created_at: string;
}

export interface CooccurrenceRow {
  entity_a_id: string;
  entity_b_id: string;
  count: number;
  last_seen_at: string;
}

export interface SupersedesRow {
  new_memory_id: string;
  old_memory_id: string;
  reason: string;
  created_at: string;
}

export interface MetricRow {
  id: string;
  metric_name: string;
  scope_type: string | null;
  scope_id: string | null;
  value: number;
  sample_count: number;
  window: string;
  computed_at: string;
}

/** One memory consolidated away: `victimId` superseded by `keeperId`, with the
 *  victim's confirmation count transferred to the keeper. Returned by
 *  {@link AgentMemoryDb.consolidateMemories} so the caller can mirror the merge. */
export interface ConsolidationPair {
  victimId: string;
  keeperId: string;
  victimConfirmations: number;
}

// ── Scored memory (vector search result) ────────────────────────

export interface ScoredMemoryRow extends MemoryRow {
  _similarity: number;
}

// ── Migration SQL ───────────────────────────────────────────────

/**
 * The tables an Art. 17 erasure keeps (`AgentMemoryDb.deleteAllData`). Only the
 * migration ledger: it holds no user data, and an emptied `schema_version` would
 * make the next open re-run every migration — which fails on the first
 * `ALTER TABLE memories ADD COLUMN` (v3) and leaves the store unopenable. Exported so
 * `erasure-covers-export.test.ts` can hold it against its own, independent list.
 */
export const MEMORY_KEPT_ON_ERASURE: ReadonlySet<string> = new Set(['schema_version']);

const MIGRATIONS: string[] = [
  // v1: Full Agent Memory schema
  `INSERT OR IGNORE INTO schema_version (version) VALUES (1);

   CREATE TABLE IF NOT EXISTS memories (
     id TEXT PRIMARY KEY,
     text TEXT NOT NULL,
     namespace TEXT NOT NULL,
     scope_type TEXT NOT NULL,
     scope_id TEXT NOT NULL,
     source_run_id TEXT,
     source_episode_id TEXT,
     provider TEXT,
     embedding BLOB,
     confidence REAL NOT NULL DEFAULT 0.75,
     is_active INTEGER NOT NULL DEFAULT 1,
     superseded_by TEXT,
     retrieval_count INTEGER NOT NULL DEFAULT 0,
     confirmation_count INTEGER NOT NULL DEFAULT 0,
     last_retrieved_at TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );

   CREATE TABLE IF NOT EXISTS entities (
     id TEXT PRIMARY KEY,
     canonical_name TEXT NOT NULL,
     entity_type TEXT NOT NULL,
     aliases TEXT NOT NULL DEFAULT '[]',
     description TEXT NOT NULL DEFAULT '',
     scope_type TEXT NOT NULL,
     scope_id TEXT NOT NULL,
     mention_count INTEGER NOT NULL DEFAULT 1,
     embedding BLOB,
     metadata TEXT NOT NULL DEFAULT '{}',
     first_seen_at TEXT NOT NULL,
     last_seen_at TEXT NOT NULL
   );

   CREATE TABLE IF NOT EXISTS relations (
     id TEXT PRIMARY KEY,
     from_entity_id TEXT NOT NULL REFERENCES entities(id),
     to_entity_id TEXT NOT NULL REFERENCES entities(id),
     relation_type TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     confidence REAL NOT NULL DEFAULT 1.0,
     source_memory_id TEXT,
     created_at TEXT NOT NULL
   );

   CREATE TABLE IF NOT EXISTS mentions (
     memory_id TEXT NOT NULL REFERENCES memories(id),
     entity_id TEXT NOT NULL REFERENCES entities(id),
     mention_type TEXT NOT NULL DEFAULT 'direct',
     created_at TEXT NOT NULL,
     PRIMARY KEY (memory_id, entity_id)
   );

   CREATE TABLE IF NOT EXISTS cooccurrences (
     entity_a_id TEXT NOT NULL REFERENCES entities(id),
     entity_b_id TEXT NOT NULL REFERENCES entities(id),
     count INTEGER NOT NULL DEFAULT 1,
     last_seen_at TEXT NOT NULL,
     PRIMARY KEY (entity_a_id, entity_b_id)
   );

   CREATE TABLE IF NOT EXISTS supersedes (
     new_memory_id TEXT NOT NULL REFERENCES memories(id),
     old_memory_id TEXT NOT NULL REFERENCES memories(id),
     reason TEXT NOT NULL,
     created_at TEXT NOT NULL,
     PRIMARY KEY (new_memory_id, old_memory_id)
   );

   CREATE TABLE IF NOT EXISTS episodes (
     id TEXT PRIMARY KEY,
     run_id TEXT,
     session_id TEXT,
     task TEXT NOT NULL,
     approach TEXT,
     outcome TEXT,
     outcome_signal TEXT NOT NULL DEFAULT 'unknown',
     tools_used TEXT NOT NULL DEFAULT '[]',
     entities_involved TEXT NOT NULL DEFAULT '[]',
     memories_created TEXT NOT NULL DEFAULT '[]',
     duration_ms INTEGER,
     token_cost REAL,
     user_feedback TEXT,
     created_at TEXT NOT NULL
   );

   CREATE TABLE IF NOT EXISTS metrics (
     id TEXT PRIMARY KEY,
     metric_name TEXT NOT NULL,
     scope_type TEXT,
     scope_id TEXT,
     value REAL NOT NULL,
     sample_count INTEGER NOT NULL DEFAULT 1,
     window TEXT NOT NULL DEFAULT 'all_time',
     computed_at TEXT NOT NULL
   );

   CREATE INDEX IF NOT EXISTS idx_memories_namespace ON memories(namespace, is_active);
   CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope_type, scope_id, is_active);
   CREATE INDEX IF NOT EXISTS idx_memories_created ON memories(created_at);
   CREATE INDEX IF NOT EXISTS idx_entities_name ON entities(canonical_name COLLATE NOCASE);
   CREATE INDEX IF NOT EXISTS idx_entities_type ON entities(entity_type);
   CREATE INDEX IF NOT EXISTS idx_entities_scope ON entities(scope_type, scope_id);
   CREATE INDEX IF NOT EXISTS idx_relations_from ON relations(from_entity_id);
   CREATE INDEX IF NOT EXISTS idx_relations_to ON relations(to_entity_id);
   CREATE INDEX IF NOT EXISTS idx_mentions_entity ON mentions(entity_id);
   CREATE INDEX IF NOT EXISTS idx_episodes_run ON episodes(run_id);
   CREATE INDEX IF NOT EXISTS idx_episodes_created ON episodes(created_at);
   CREATE INDEX IF NOT EXISTS idx_metrics_name ON metrics(metric_name, window);`,

  // v2: Drop episodes table (data now lives in RunHistory)
  `INSERT OR IGNORE INTO schema_version (version) VALUES (2);
   DROP TABLE IF EXISTS episodes;
   DROP TABLE IF EXISTS episodes_deprecated;
   DROP TABLE IF EXISTS thread_insights;`,

  // v3: Per-thread source tracking (for private-mode purge)
  `INSERT OR IGNORE INTO schema_version (version) VALUES (3);
   ALTER TABLE memories ADD COLUMN source_thread_id TEXT;
   CREATE INDEX IF NOT EXISTS idx_memories_thread ON memories(source_thread_id);`,

  // v4: Drop patterns table (behavioral pattern-detection removed — dead feature)
  `INSERT OR IGNORE INTO schema_version (version) VALUES (4);
   DROP INDEX IF EXISTS idx_patterns_type;
   DROP TABLE IF EXISTS patterns;`,

  // v5: Provenance lifecycle (PRD v3) — capture the source tier of each datum.
  // NOT NULL DEFAULT backfills every pre-existing row to the conservative
  // 'agent_inferred' tier (we cannot retroactively know if it was user/tool).
  `INSERT OR IGNORE INTO schema_version (version) VALUES (5);
   ALTER TABLE memories ADD COLUMN source_type TEXT NOT NULL DEFAULT 'agent_inferred';
   ALTER TABLE memories ADD COLUMN source_tool_name TEXT;`,

  // v6 (Memory Wave 1 — evidence): the write channel + the untrusted signal. Both are
  // DERIVATION INPUTS (PRD §1/§3): `source_type` becomes a pure function of them at the
  // store boundary, so the tier is re-derivable and never the only thing stored. Additive
  // ALTER (never edit the applied v1 CREATE — migrations track by version and a column
  // added to v1 would collide with this ALTER on a fresh DB). `source_channel` is
  // NULLABLE: pre-evidence rows keep NULL and their v5-stamped `source_type` — they are
  // NOT retroactively re-derived (a batch re-derive floors NULL-channel rows per §3 rule 5,
  // so it must skip them). `source_untrusted` DEFAULT 0 — a pre-existing row is not marked
  // untrusted. `embedding_model` records WHICH model produced this row's vector (§1.7):
  // there is no re-embed path, so a silent embedding-default change would otherwise
  // orphan row↔vector-space identity irreversibly — the Wave-2 floor binds to it. NULL on
  // pre-evidence rows (their model is reconstructible from the then-current config).
  // Mirrors engine.db v8.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (6);
   ALTER TABLE memories ADD COLUMN source_channel TEXT;
   ALTER TABLE memories ADD COLUMN source_untrusted INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE memories ADD COLUMN embedding_model TEXT;`,

  // v7: when the conversation a memory came from was deleted. Deleting a chat keeps what was
  // learned in it; `source_thread_id` keeps the id, and this says the transcript behind it is
  // gone. NULL means the chat still exists or the memory never had one. Mirrors engine.db v28.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (7);
   ALTER TABLE memories ADD COLUMN source_thread_deleted_at TEXT;`,

  // v8: relations follow the memory that carries their fact. Before, a consolidation retired the
  // duplicate and left its relations on it; the GC then deleted the memory and the relations kept
  // a source nothing resolves. `origin_memory_id` names the memory whose text a relation came from
  // and is never moved, so a hard deletion of that memory still takes the relation with it; it is
  // filled from the source first. Then each relation of a replaced memory moves to the end of its
  // chain of successors (relation-source.ts › repointToChainEndSql). Counted and logged before it
  // runs (`_migrate`). Mirrors engine.db v72.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (8);
   ALTER TABLE relations ADD COLUMN origin_memory_id TEXT;
   UPDATE relations SET origin_memory_id = source_memory_id WHERE origin_memory_id IS NULL;
   ${repointToChainEndSql('relations')}
   CREATE INDEX IF NOT EXISTS idx_relations_origin ON relations(origin_memory_id);`,

  // v9: the flat memory lines that carry the untrusted mark, by namespace. A writer of the flat
  // file records each line it writes on an untrusted turn (or derives from a marked line), and
  // the read paths mark a line whose key is here — whatever later happens to the knowledge rows.
  // `key` is a SHA-256 of the line's normalized body (`untrustedLineKey`), never the text.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (9);
   CREATE TABLE untrusted_lines (
     namespace TEXT NOT NULL,
     key TEXT NOT NULL,
     created_at TEXT NOT NULL,
     PRIMARY KEY (namespace, key)
   );`,
];

/** The migration index (0-based) of v8, which moves relations to the end of their chain. */
const REPOINT_MIGRATION_INDEX = 7;

/** The schema version the migrations above bring a file to. */
export const AGENT_MEMORY_SCHEMA_VERSION = MIGRATIONS.length;

// ── Reads on a bare handle ────────────────────────────────────
// The queries the data export needs, on any connection to an agent-memory.db: the store's own
// (through the methods below) or a read-only one the export opens while the graph is switched
// off and no store exists. One copy of each query, so the two paths cannot drift apart.

/** The version stamped into `schema_version`; throws when the table cannot be read. */
export function agentMemoryVersionOn(db: Database.Database): number {
  const row = db.prepare('SELECT MAX(version) as v FROM schema_version').get() as { v: number | null } | undefined;
  return row?.v ?? 0;
}

export function listEntitiesOn(db: Database.Database, opts?: { type?: string | undefined; limit?: number | undefined; offset?: number | undefined }): EntityRow[] {
  const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 200);
  const offset = Math.max(opts?.offset ?? 0, 0);
  if (opts?.type) {
    return db.prepare(`
      SELECT * FROM entities WHERE entity_type = ? ORDER BY mention_count DESC LIMIT ? OFFSET ?
    `).all(opts.type, limit, offset) as EntityRow[];
  }
  return db.prepare(`
    SELECT * FROM entities ORDER BY mention_count DESC LIMIT ? OFFSET ?
  `).all(limit, offset) as EntityRow[];
}

/** An entity row as the export walk reads it: every column but the embedding, which it never uses. */
export type EntityExportRow = Omit<EntityRow, 'embedding'>;

/**
 * The next page of entities after the id `after` (`null` starts at the first), by primary key.
 * The data export walks every entity with it: each page is one seek on the key, where paging by
 * offset sorts the whole table again for every page. The embedding is not read.
 */
export function listEntitiesAfterOn(db: Database.Database, after: string | null, limit: number): EntityExportRow[] {
  const safeLimit = Math.min(Math.max(limit, 1), 200);
  const columns = 'id, canonical_name, entity_type, aliases, description, scope_type, scope_id, mention_count, metadata, first_seen_at, last_seen_at';
  if (after === null) {
    return db.prepare(`SELECT ${columns} FROM entities ORDER BY id LIMIT ?`).all(safeLimit) as EntityExportRow[];
  }
  return db.prepare(`SELECT ${columns} FROM entities WHERE id > ? ORDER BY id LIMIT ?`).all(after, safeLimit) as EntityExportRow[];
}

export function entityCountOn(db: Database.Database): number {
  return (db.prepare('SELECT COUNT(*) as cnt FROM entities').get() as { cnt: number }).cnt;
}

export function activeMemoryCountOn(db: Database.Database): number {
  return (db.prepare('SELECT COUNT(*) as cnt FROM memories WHERE is_active = 1').get() as { cnt: number }).cnt;
}

/** An entity's relations for the data export, those of a retired source included and marked. */
export function entityRelationsForExportOn(db: Database.Database, entityId: string, limit = 50): Array<RelationRow & { source_deleted: 0 | 1 }> {
  const safeLimit = Math.max(1, Math.min(limit, 200));
  return db.prepare(`
    SELECT r.*, CASE WHEN ${sourceDeletedSql('r')} THEN 1 ELSE 0 END AS source_deleted FROM relations r
    WHERE r.from_entity_id = ? OR r.to_entity_id = ?
    ORDER BY r.created_at DESC LIMIT ?
  `).all(entityId, entityId, safeLimit) as Array<RelationRow & { source_deleted: 0 | 1 }>;
}

export function relationCountOn(db: Database.Database): number {
  return (db.prepare(`SELECT COUNT(*) as cnt FROM relations r WHERE ${sourceKeptSql('r')}`).get() as { cnt: number }).cnt;
}

/**
 * Purge all knowledge extracted from one thread from the agent-memory database `db`: its memories,
 * their mentions, relations and supersede records, and the entities only they mentioned. One
 * transaction. Takes the handle, so a copy of the file is purged by the same statements as the
 * live store (`contained-copy.ts`). Returns the number of memories deleted.
 */
export function purgeThreadMemoriesOn(db: Database.Database, threadId: string): number {
  return db.transaction(() => {
    const countRow = db.prepare(
      'SELECT COUNT(*) as cnt FROM memories WHERE source_thread_id = ?',
    ).get(threadId) as { cnt: number };

    if (countRow.cnt === 0) return 0;

    // Subquery used everywhere — avoids placeholder overflow for large threads
    const memSub = 'SELECT id FROM memories WHERE source_thread_id = ?';

    // 1. Find orphan entities: only mentioned by this thread's memories
    const orphanEntities = db.prepare(`
      SELECT DISTINCT m.entity_id FROM mentions m
      WHERE m.memory_id IN (${memSub})
      AND NOT EXISTS (
        SELECT 1 FROM mentions m2
        WHERE m2.entity_id = m.entity_id
        AND m2.memory_id NOT IN (${memSub})
      )
    `).all(threadId, threadId) as Array<{ entity_id: string }>;

    // 2. Delete mentions for these memories
    db.prepare(`DELETE FROM mentions WHERE memory_id IN (${memSub})`).run(threadId);

    // 3. Delete relations sourced from these memories, or written from them and moved since
    //    to the memory that carries the fact now (`origin_memory_id`, never moved).
    db.prepare(`DELETE FROM relations WHERE source_memory_id IN (${memSub}) OR origin_memory_id IN (${memSub})`).run(threadId, threadId);

    // 4. Clean supersedes: clear superseded_by pointers, then delete records
    db.prepare(`UPDATE memories SET superseded_by = NULL WHERE superseded_by IN (${memSub})`).run(threadId);
    db.prepare(`DELETE FROM supersedes WHERE new_memory_id IN (${memSub}) OR old_memory_id IN (${memSub})`).run(threadId, threadId);

    // 5. Delete orphan entities (and their cooccurrences/relations)
    if (orphanEntities.length > 0) {
      const deleteCooc = db.prepare('DELETE FROM cooccurrences WHERE entity_a_id = ? OR entity_b_id = ?');
      const deleteRel = db.prepare('DELETE FROM relations WHERE from_entity_id = ? OR to_entity_id = ?');
      const deleteEnt = db.prepare('DELETE FROM entities WHERE id = ?');
      for (const oe of orphanEntities) {
        deleteCooc.run(oe.entity_id, oe.entity_id);
        deleteRel.run(oe.entity_id, oe.entity_id);
        deleteEnt.run(oe.entity_id);
      }
    }

    // 6. Delete the memories themselves
    db.prepare('DELETE FROM memories WHERE source_thread_id = ?').run(threadId);

    return countRow.cnt;
  })();
}

// ── Database Class ──────────────────────────────────────────────

/**
 * Low-level SQLite wrapper for the Unified Agent Memory.
 * All methods are synchronous (better-sqlite3 is sync).
 * Follows RunHistory constructor pattern.
 */
export class AgentMemoryDb {
  private db: Database.Database;
  private readonly dbPath: string;
  private _embeddingDimensions: number | null = null;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    // Wait out transient lock contention instead of throwing an instant
    // SQLITE_BUSY (parity with the other engine SQLite stores).
    this.db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
    this.db.pragma('journal_mode = WAL');
    zeroDeletedContent(this.db);
    this.db.pragma('foreign_keys = ON');
    // A migration that throws leaves no object to close, so the connection it
    // opened is closed here instead of leaking with every failed open.
    try {
      this._ensureSchemaVersion();
      this._migrate();
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  get path(): string { return this.dbPath; }

  /** Drop the free pages and empty the WAL; see `scrubFreedPages` in `sqlite-constants.ts`. */
  scrubFreedPages(): void {
    scrubFreedPages(this.db);
  }

  close(): void {
    this.db.close();
  }

  /** Set expected embedding dimensions (for blobToEmbed). */
  setEmbeddingDimensions(dim: number): void {
    this._embeddingDimensions = dim;
  }

  // ── Schema Migration ──────────────────────────────────────────

  private _ensureSchemaVersion(): void {
    this.db.prepare('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)').run();
  }

  private _getVersion(): number {
    try {
      return agentMemoryVersionOn(this.db);
    } catch {
      return 0;
    }
  }

  private _migrate(): void {
    const currentVersion = this._getVersion();
    for (let i = currentVersion; i < MIGRATIONS.length; i++) {
      // Run each migration atomically. db.exec auto-commits each statement, and
      // every migration stamps schema_version BEFORE its DDL — so a crash (or a
      // failing statement) between the stamp and the DDL would leave the version
      // bumped but the schema un-applied. The migration is then skipped forever
      // and every query hits the missing table/column: the DB is bricked. The
      // wrapping transaction makes the stamp + DDL all-or-nothing, so a failure
      // rolls the stamp back and the migration retries cleanly on next boot.
      if (i === REPOINT_MIGRATION_INDEX) {
        logChainEndCounts('agent-memory.db', this.db.prepare(chainEndCountsSql('relations')).get() as
          { to_active: number; to_deleted: number; without_end: number } | undefined);
      }
      this.db.transaction(() => { this.db.exec(MIGRATIONS[i]!); })();
    }
  }

  // ── Entity Operations ─────────────────────────────────────────

  createEntity(props: {
    id?: string | undefined;
    canonicalName: string;
    entityType: string;
    aliases?: string[] | undefined;
    description?: string | undefined;
    scopeType: string;
    scopeId: string;
    embedding?: number[] | undefined;
    metadata?: string | undefined;
  }): string {
    const id = props.id ?? randomUUID();
    const now = new Date().toISOString();
    const aliases = props.aliases ?? [props.canonicalName];
    const embBlob = props.embedding ? embedToBlob(props.embedding) : null;

    this.db.prepare(`
      INSERT INTO entities (id, canonical_name, entity_type, aliases, description,
        scope_type, scope_id, mention_count, embedding, metadata, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    `).run(
      id, props.canonicalName, props.entityType, JSON.stringify(aliases),
      props.description ?? '', props.scopeType, props.scopeId,
      embBlob, props.metadata ?? '{}', now, now,
    );

    if (channels.knowledgeEntity.hasSubscribers) {
      channels.knowledgeEntity.publish({ event: 'entity_created', id, name: props.canonicalName, type: props.entityType });
    }

    return id;
  }

  findEntityByCanonicalName(name: string, scopeTypes?: string[] | undefined): EntityRow | null {
    if (scopeTypes && scopeTypes.length > 0) {
      const placeholders = scopeTypes.map(() => '?').join(',');
      return this.db.prepare(`
        SELECT * FROM entities
        WHERE canonical_name = ? COLLATE NOCASE
          AND scope_type IN (${placeholders})
        LIMIT 1
      `).get(name, ...scopeTypes) as EntityRow | undefined ?? null;
    }
    return this.db.prepare(`
      SELECT * FROM entities WHERE canonical_name = ? COLLATE NOCASE LIMIT 1
    `).get(name) as EntityRow | undefined ?? null;
  }

  findEntityByAlias(alias: string): EntityRow | null {
    // JSON array search: look for the alias string within the JSON aliases column
    const escaped = escapeLike(alias);
    return this.db.prepare(`
      SELECT * FROM entities
      WHERE aliases LIKE ? ESCAPE '\\'
      LIMIT 1
    `).get(`%"${escaped}"%`) as EntityRow | undefined ?? null;
  }

  getEntity(id: string): EntityRow | null {
    return this.db.prepare('SELECT * FROM entities WHERE id = ?').get(id) as EntityRow | undefined ?? null;
  }

  /**
   * Whether this entity is DORMANT: it was mentioned by memories once, and none of
   * those memories is active any more.
   *
   * `entities` has no `is_active` of its own — an entity's liveness is derived from its
   * mentions, and `memory_delete` deactivates the memory without touching the entity
   * row. So a deleted memory's entity survives until {@link gc} reaps it as an orphan,
   * and `gc` may not run for a long time. Callers on the READ side use this to keep such
   * an entity out of what reaches the model.
   *
   * ⚠️ Dormant is NOT the same as "has no active mentions", and the difference is a
   * regression waiting to happen. Only an entity that HAD mentions and has lost them all is
   * dormant; one that never had a mention must not be treated as dead.
   *
   * As of 2026-08-24 there is NO producer of mention-less entities left: the DataStore→KG
   * bridge was the only one and was removed as never-attached, and every `createEntity` call
   * in the layer is followed immediately by `createMention`. The distinction is kept anyway —
   * it is a fail-safe, not a description of current traffic, and re-introducing a bulk ingest
   * that mints without mentioning is exactly the change that would otherwise silently start
   * dropping entities.
   *
   * Deliberately NOT applied inside `EntityResolver.resolve`: the same call also serves
   * extraction, where refusing to match a dormant entity would create a duplicate instead
   * of reusing it. The filter belongs at the query site, not the resolver.
   */
  entityIsDormant(entityId: string): boolean {
    const row = this.db.prepare(`
      SELECT
        EXISTS(SELECT 1 FROM mentions WHERE entity_id = ?) AS ever,
        EXISTS(
          SELECT 1 FROM mentions
          JOIN memories ON memories.id = mentions.memory_id
          WHERE mentions.entity_id = ? AND memories.is_active = 1
        ) AS live
    `).get(entityId, entityId) as { ever: number; live: number };
    return row.ever === 1 && row.live === 0;
  }

  incrementEntityMentions(entityId: string): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE entities SET mention_count = mention_count + 1, last_seen_at = ? WHERE id = ?
    `).run(now, entityId);
  }

  addEntityAlias(entityId: string, alias: string): void {
    const row = this.getEntity(entityId);
    if (!row) return;
    const aliases = JSON.parse(row.aliases) as string[];
    if (aliases.includes(alias)) return;
    aliases.push(alias);
    this.db.prepare('UPDATE entities SET aliases = ? WHERE id = ?').run(JSON.stringify(aliases), entityId);
  }

  listEntities(opts?: { type?: string | undefined; limit?: number | undefined; offset?: number | undefined }): EntityRow[] {
    return listEntitiesOn(this.db, opts);
  }

  /** The next page of entities after `after`, by key, without the embedding; see {@link listEntitiesAfterOn}. */
  listEntitiesAfter(after: string | null, limit: number): EntityExportRow[] {
    return listEntitiesAfterOn(this.db, after, limit);
  }

  getEntityCount(): number {
    return entityCountOn(this.db);
  }

  getMemoryCount(): number {
    const row = this.db.prepare('SELECT COUNT(*) as cnt FROM memories').get() as { cnt: number };
    return row.cnt;
  }

  deleteEntity(entityId: string): void {
    this.db.prepare('DELETE FROM mentions WHERE entity_id = ?').run(entityId);
    this.db.prepare('DELETE FROM cooccurrences WHERE entity_a_id = ? OR entity_b_id = ?').run(entityId, entityId);
    this.db.prepare('DELETE FROM relations WHERE from_entity_id = ? OR to_entity_id = ?').run(entityId, entityId);
    this.db.prepare('DELETE FROM entities WHERE id = ?').run(entityId);
  }

  /**
   * Re-point every graph reference from `sourceId` onto `targetId` — used by an
   * entity MERGE so the merge does not silently DROP the source's mentions,
   * relations and cooccurrences (a `deleteEntity` alone hard-deletes them). Run
   * this BEFORE `deleteEntity(sourceId)`: the OR IGNORE updates move whatever the
   * target doesn't already have, and `deleteEntity` then removes the leftovers
   * that collided with an existing target row. Atomic (all-or-nothing).
   */
  repointEntityReferences(sourceId: string, targetId: string): void {
    if (sourceId === targetId) return;
    this.transaction((): void => {
      // mentions PK (memory_id, entity_id): OR IGNORE skips a memory the target
      // already mentions; the leftover source rows are cleaned by deleteEntity.
      this.db.prepare('UPDATE OR IGNORE mentions SET entity_id = ? WHERE entity_id = ?').run(targetId, sourceId);
      // relations keyed by a surrogate id (no unique on the triple): re-point
      // both endpoints, then drop the self-loop the merge collapsed into (a
      // former source→target edge becomes target→target — meaningless). Scope
      // the delete to the TARGET's own self-loop — an unscoped `from = to` would
      // wipe every unrelated reflexive edge (`Z→Z`) in the whole table.
      this.db.prepare('UPDATE relations SET from_entity_id = ? WHERE from_entity_id = ?').run(targetId, sourceId);
      this.db.prepare('UPDATE relations SET to_entity_id = ? WHERE to_entity_id = ?').run(targetId, sourceId);
      this.db.prepare('DELETE FROM relations WHERE from_entity_id = ? AND to_entity_id = ?').run(targetId, targetId);
      // cooccurrences PK (entity_a_id, entity_b_id): OR IGNORE on collision, then
      // drop the self-cooccurrence a merged source↔target pair produced — again
      // scoped to the target so unrelated self-cooccurrences are untouched.
      this.db.prepare('UPDATE OR IGNORE cooccurrences SET entity_a_id = ? WHERE entity_a_id = ?').run(targetId, sourceId);
      this.db.prepare('UPDATE OR IGNORE cooccurrences SET entity_b_id = ? WHERE entity_b_id = ?').run(targetId, sourceId);
      this.db.prepare('DELETE FROM cooccurrences WHERE entity_a_id = ? AND entity_b_id = ?').run(targetId, targetId);
    });
  }

  /**
   * The memory ids belonging to a thread — the S5b'-c id-parity bridge for
   * purging engine.db stubs. The engine.db `memories.source_thread_id` column is
   * NULL-by-design (the thread spine is not cut over to engine.db yet), so a
   * thread-scoped engine.db purge can't target by thread directly. Instead the
   * caller reads the thread's memory ids HERE (legacy owns `source_thread_id`) and
   * deletes the SAME ids from engine.db by stub id-parity. Read BEFORE the legacy
   * {@link purgeByThread} deletes the rows. (Native engine.db thread-provenance is
   * an S5b'-d concern, coupled with the legacy DROP + thread-spine cutover.)
   */
  getMemoryIdsByThread(threadId: string): string[] {
    return (this.db.prepare(
      'SELECT id FROM memories WHERE source_thread_id = ?',
    ).all(threadId) as Array<{ id: string }>).map(r => r.id);
  }

  /**
   * Mark every memory written in one conversation as coming from a chat that was deleted.
   * The memories stay and keep their `source_thread_id`; this stamps when the transcript
   * behind it went. An already-marked memory keeps its first stamp. Returns how many it marked.
   */
  markThreadDeleted(threadId: string): number {
    return this.db.prepare(
      "UPDATE memories SET source_thread_deleted_at = datetime('now') WHERE source_thread_id = ? AND source_thread_deleted_at IS NULL",
    ).run(threadId).changes;
  }

  /**
   * Purge all knowledge extracted from a specific thread.
   * Uses subqueries instead of IN-list placeholders to avoid SQLite's 999-param limit.
   * Deletes memories, orphaned entities (reference-counted), and their relations.
   * Returns count of deleted memories.
   */
  purgeByThread(threadId: string): number {
    return purgeThreadMemoriesOn(this.db, threadId);
  }

  /**
   * Physically erase a set of memories by id — the hard-delete cascade behind
   * `memory_delete` / the UI delete (GDPR Art. 17). {@link purgeByThread} keys on
   * `source_thread_id`; erasure keys on an arbitrary id-set (matched by pattern via
   * {@link findMemoryIdsByPattern}), so the ids are staged in a TEMP table and every
   * downstream query references them by subquery. That does two things a chunked
   * IN-list cannot: it sidesteps SQLite's 999-variable limit AND keeps the
   * orphan-entity NOT EXISTS correct across the WHOLE set — chunking the IN-list
   * would falsely spare an entity mentioned by two erased memories that fell in
   * different chunks. Deletes memories + mentions + relations(source_memory_id) +
   * supersedes (+ clears dangling `superseded_by` pointers) + reference-counted
   * orphan entities (an entity still mentioned by a SURVIVING memory is kept — a
   * shared subject is never over-erased). One transaction (atomic per erase).
   * Returns the number of memories deleted.
   */
  purgeMemoriesByIds(ids: string[]): number {
    if (ids.length === 0) return 0;
    return this.transaction(() => {
      // A leftover temp table from an aborted prior call (temp tables are
      // connection-scoped) would carry stale ids — drop before (re)create.
      this.db.exec('DROP TABLE IF EXISTS _erase_ids');
      this.db.exec('CREATE TEMP TABLE _erase_ids (id TEXT PRIMARY KEY)');
      try {
        const ins = this.db.prepare('INSERT OR IGNORE INTO _erase_ids (id) VALUES (?)');
        for (const id of ids) ins.run(id);

        const memSub = 'SELECT id FROM _erase_ids';

        // 1. Orphan entities: mentioned by an erased memory and by NO surviving one.
        const orphanEntities = this.db.prepare(`
          SELECT DISTINCT m.entity_id FROM mentions m
          WHERE m.memory_id IN (${memSub})
          AND NOT EXISTS (
            SELECT 1 FROM mentions m2
            WHERE m2.entity_id = m.entity_id
            AND m2.memory_id NOT IN (${memSub})
          )
        `).all() as Array<{ entity_id: string }>;

        // 2. Mentions of the erased memories.
        this.db.prepare(`DELETE FROM mentions WHERE memory_id IN (${memSub})`).run();
        // 3. Relations sourced from the erased memories, or written from them and moved since to
        //    the memory that carries the fact now (`origin_memory_id`, never moved).
        this.db.prepare(`DELETE FROM relations WHERE source_memory_id IN (${memSub}) OR origin_memory_id IN (${memSub})`).run();
        // 4. Supersedes: clear dangling pointers, then drop the lineage records.
        this.db.prepare(`UPDATE memories SET superseded_by = NULL WHERE superseded_by IN (${memSub})`).run();
        this.db.prepare(`DELETE FROM supersedes WHERE new_memory_id IN (${memSub}) OR old_memory_id IN (${memSub})`).run();
        // 5. Orphan entities (and their cooccurrences/relations) — reuses deleteEntity.
        for (const oe of orphanEntities) this.deleteEntity(oe.entity_id);
        // 6. The memories themselves.
        const deleted = this.db.prepare(`DELETE FROM memories WHERE id IN (${memSub})`).run().changes;

        return deleted;
      } finally {
        this.db.exec('DROP TABLE IF EXISTS _erase_ids');
      }
    });
  }

  // ── Memory Operations ─────────────────────────────────────────

  createMemory(props: {
    id?: string | undefined;
    text: string;
    namespace: string;
    scopeType: string;
    scopeId: string;
    sourceRunId?: string | undefined;
    sourceThreadId?: string | undefined;
    sourceType?: ProvenanceKind | undefined;
    sourceToolName?: string | undefined;
    // Wave 1 evidence (persisted so `source_type` stays a re-derivable pure function).
    sourceChannel?: string | undefined;
    sourceUntrusted?: boolean | undefined;
    // Wave 1.7: the embedding model identity this row's vector lives in (no re-embed path).
    embeddingModel?: string | undefined;
    provider?: string | undefined;
    embedding: number[];
  }): string {
    const id = props.id ?? randomUUID();
    const now = new Date().toISOString();
    const embBlob = embedToBlob(props.embedding);

    this.db.prepare(`
      INSERT INTO memories (id, text, namespace, scope_type, scope_id, source_run_id,
        source_thread_id, source_type, source_tool_name, source_channel, source_untrusted,
        embedding_model, provider, embedding, confidence,
        is_active, retrieval_count, confirmation_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0.75, 1, 0, 0, ?, ?)
    `).run(
      id, props.text, props.namespace, props.scopeType, props.scopeId,
      props.sourceRunId ?? null, props.sourceThreadId ?? null,
      props.sourceType ?? DEFAULT_PROVENANCE_KIND, props.sourceToolName ?? null,
      props.sourceChannel ?? null, props.sourceUntrusted ? 1 : 0,
      props.embeddingModel ?? null,
      props.provider ?? 'onnx', embBlob, now, now,
    );

    return id;
  }

  getMemory(id: string): MemoryRow | null {
    return this.db.prepare('SELECT * FROM memories WHERE id = ?').get(id) as MemoryRow | undefined ?? null;
  }

  /**
   * Read just a memory's `created_at` — the subject-graph mirror/cutover carries it onto
   * the engine.db stub so recall time-decays by true creation time. A dedicated projection
   * so the ingest hot path doesn't `SELECT *` (materializing the embedding BLOB + text)
   * only to read one timestamp.
   */
  getMemoryCreatedAt(id: string): string | undefined {
    const row = this.db.prepare('SELECT created_at FROM memories WHERE id = ?').get(id) as { created_at: string } | undefined;
    return row?.created_at;
  }

  /**
   * Read just a memory's `source_thread_id` (the thread it was written in) — the
   * Context-Hierarchy-Scoping re-extraction path (updateMemoryText) resolves that
   * thread's anchor so a text correction keeps the memory's project/client primary
   * subject instead of reverting it to the extraction heuristic. Lean projection
   * (no `SELECT *` blob materialization), mirroring {@link getMemoryCreatedAt}.
   */
  getMemorySourceThread(id: string): string | undefined {
    const row = this.db.prepare('SELECT source_thread_id FROM memories WHERE id = ?').get(id) as { source_thread_id: string | null } | undefined;
    return row?.source_thread_id ?? undefined;
  }

  /**
   * Retire `memoryId`, marking it superseded by `supersededById`.
   *
   * `opts.trustGate` (Memory Foundation Wave 2 — the write-trust gate, default off →
   * byte-identical) turns on the defense-in-depth BACKSTOP: both rows already exist when
   * this is called (the new row was created first), so it DB-looks-up both `source_type`s
   * and REFUSES (no-op, returns false) a strictly-lower-trust retire — an
   * `agent_inferred`/`external_unverified` write can never silently delete a
   * `user_asserted` truth. The primary gate is the resolution-finalization demotion in
   * KnowledgeLayer (so a blocked pair never reaches here); this backstop guards a direct
   * misuse. Returns true iff the retire was applied.
   */
  supersedMemory(memoryId: string, supersededById: string, opts?: { trustGate?: boolean }): boolean {
    if (opts?.trustGate) {
      const existing = this.db.prepare('SELECT source_type FROM memories WHERE id = ?')
        .get(memoryId) as { source_type: string } | undefined;
      const incoming = this.db.prepare('SELECT source_type FROM memories WHERE id = ?')
        .get(supersededById) as { source_type: string } | undefined;
      if (existing && incoming
        && !canSupersede(incoming.source_type as ProvenanceKind, existing.source_type as ProvenanceKind)) {
        return false;
      }
    }
    this.db.prepare(`
      UPDATE memories SET is_active = 0, superseded_by = ?, updated_at = ? WHERE id = ?
    `).run(supersededById, new Date().toISOString(), memoryId);
    return true;
  }

  /** Increment confirmation count and boost confidence (capped at 1.0). Called on dedup match. */
  confirmMemory(memoryId: string): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE memories SET confirmation_count = confirmation_count + 1,
        confidence = MIN(confidence + 0.05, 1.0), updated_at = ? WHERE id = ?
    `).run(now, memoryId);
  }

  /**
   * Add `delta` to a memory's confirmation_count (no confidence bump). Used to CARRY
   * FORWARD an accumulated confirmation count onto a keeper/raised row when a duplicate
   * is superseded (consolidation transfer; the Wave-2 dedup tier-raise), so the merge
   * doesn't drop the confirmations the retired row had earned. No-op for delta ≤ 0.
   * Mirrors {@link MemoryGraphStore.addConfirmations} for the legacy store.
   */
  addConfirmations(memoryId: string, delta: number): void {
    if (delta <= 0) return;
    this.db.prepare(`
      UPDATE memories SET confirmation_count = confirmation_count + ?, updated_at = ? WHERE id = ?
    `).run(delta, new Date().toISOString(), memoryId);
  }

  updateMemoryRetrieved(memoryId: string): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE memories SET retrieval_count = retrieval_count + 1, last_retrieved_at = ?, updated_at = ? WHERE id = ?
    `).run(now, now, memoryId);
  }

  findMemoriesByTextPattern(pattern: string, namespace?: string | undefined): MemoryRow[] {
    const like = `%${escapeLike(pattern)}%`;
    if (namespace) {
      return this.db.prepare(`
        SELECT * FROM memories WHERE is_active = 1 AND text LIKE ? ESCAPE '\\' AND namespace = ?
      `).all(like, namespace) as MemoryRow[];
    }
    return this.db.prepare(`
      SELECT * FROM memories WHERE is_active = 1 AND text LIKE ? ESCAPE '\\'
    `).all(like) as MemoryRow[];
  }

  /**
   * Find an active memory by exact text match within an optional namespace and
   * scope set. Returns the most recent match (created_at DESC). Used by the
   * supersession-aware update path: equality, not substring — so an "update of
   * X" only fires on an exact prior X, not on any line that happens to contain X.
   */
  findActiveMemoryByExactText(
    text: string,
    namespace?: string | undefined,
    scopes?: Array<{ type: string; id: string }> | undefined,
  ): MemoryRow | null {
    const clauses: string[] = ['is_active = 1', 'text = ?'];
    const params: unknown[] = [text];
    if (namespace) {
      clauses.push('namespace = ?');
      params.push(namespace);
    }
    if (scopes && scopes.length > 0) {
      const scopeClauses = scopes.map(() => '(scope_type = ? AND scope_id = ?)').join(' OR ');
      clauses.push(`(${scopeClauses})`);
      for (const s of scopes) { params.push(s.type, s.id); }
    }
    const row = this.db.prepare(
      `SELECT * FROM memories WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC LIMIT 1`,
    ).get(...params) as MemoryRow | undefined;
    return row ?? null;
  }

  /**
   * List the most recently-created active memories filtered by namespace and a
   * set of scopes. Returns rows in `created_at DESC` order, capped at `limit`.
   * Used by `memory_recall` for the no-query path (the query path uses vector
   * search via `findSimilarMemories`).
   */
  listActiveMemories(
    namespace: string,
    scopes: Array<{ type: string; id: string }>,
    limit = 50,
  ): MemoryRow[] {
    if (scopes.length === 0) return [];
    // Defensive: a non-finite limit (NaN, Infinity) would bind as a
    // non-integer SQLite parameter and either throw or return garbage. The
    // caller is hard-coded today (KG_NO_QUERY_LIMIT=20) but harden the boundary.
    const safeLimit = Number.isFinite(limit)
      ? Math.min(Math.max(Math.floor(limit), 1), 500)
      : 50;
    const scopeClauses = scopes.map(() => '(scope_type = ? AND scope_id = ?)').join(' OR ');
    const params: unknown[] = [namespace];
    for (const s of scopes) { params.push(s.type, s.id); }
    params.push(safeLimit);
    return this.db.prepare(
      `SELECT * FROM memories
       WHERE is_active = 1 AND namespace = ? AND (${scopeClauses})
       ORDER BY created_at DESC LIMIT ?`,
    ).all(...params) as MemoryRow[];
  }

  /**
   * Deactivate active memories whose text matches `pattern` (LIKE) and return the
   * ids that were deactivated. Returns ids (not a count) so the caller can mirror
   * the deactivation onto the engine.db subject-graph stubs by id — the pattern
   * match can only run HERE, on the legacy plaintext (engine.db text is encrypted).
   * `UPDATE … RETURNING id` yields exactly the flipped rows in one atomic statement
   * (a single LIKE scan; see the same idiom in mail/state.ts `bumpScheduledAttempt`).
   */
  deactivateMemoriesByPattern(pattern: string, namespace?: string | undefined): string[] {
    const like = `%${escapeLike(pattern)}%`;
    const now = new Date().toISOString();
    const rows = (namespace
      ? this.db.prepare("UPDATE memories SET is_active = 0, updated_at = ? WHERE is_active = 1 AND text LIKE ? ESCAPE '\\' AND namespace = ? RETURNING id").all(now, like, namespace)
      : this.db.prepare("UPDATE memories SET is_active = 0, updated_at = ? WHERE is_active = 1 AND text LIKE ? ESCAPE '\\' RETURNING id").all(now, like)
    ) as { id: string }[];
    return rows.map(r => r.id);
  }

  /**
   * {@link deactivateMemoriesByPattern} limited to one scope — the original of a move,
   * whose flat line and KG twin share that scope. Returns the deactivated ids.
   */
  deactivateMemoriesByPatternInScope(pattern: string, namespace: string, scopeType: string, scopeId: string): string[] {
    const like = `%${escapeLike(pattern)}%`;
    const rows = this.db.prepare(
      "UPDATE memories SET is_active = 0, updated_at = ? WHERE is_active = 1 AND text LIKE ? ESCAPE '\\' AND namespace = ? AND scope_type = ? AND scope_id = ? RETURNING id",
    ).all(new Date().toISOString(), like, namespace, scopeType, scopeId) as { id: string }[];
    return rows.map(r => r.id);
  }

  /**
   * How the active rows whose text contains `pattern` came in: `found` is false when no row
   * matches, `untrusted` is true when any match was written on an untrusted turn or sits at
   * the `external_unverified` tier. Without a scope it reads every scope of the namespace.
   * A copy or a replacement of such a row carries this mark on, rather than the mark of the
   * turn that moves it.
   */
  sourceOfPattern(pattern: string, namespace: string, scope?: { type: string; id: string } | undefined): { found: boolean; untrusted: boolean } {
    const like = `%${escapeLike(pattern)}%`;
    const row = (scope
      ? this.db.prepare(
        "SELECT COUNT(*) AS n, COALESCE(MAX(source_untrusted = 1 OR source_type = 'external_unverified'), 0) AS u FROM memories WHERE is_active = 1 AND text LIKE ? ESCAPE '\\' AND namespace = ? AND scope_type = ? AND scope_id = ?",
      ).get(like, namespace, scope.type, scope.id)
      : this.db.prepare(
        "SELECT COUNT(*) AS n, COALESCE(MAX(source_untrusted = 1 OR source_type = 'external_unverified'), 0) AS u FROM memories WHERE is_active = 1 AND text LIKE ? ESCAPE '\\' AND namespace = ?",
      ).get(like, namespace)
    ) as { n: number; u: number };
    return { found: row.n > 0, untrusted: row.u === 1 };
  }

  /**
   * The texts of the active memories in `namespace` that were written untrusted (or at the
   * `external_unverified` tier). A read path marks the flat lines found in them, so text that
   * came in untrusted reaches the model marked as such.
   */
  untrustedTexts(namespace: string): string[] {
    return (this.db.prepare(
      "SELECT text FROM memories WHERE is_active = 1 AND namespace = ? AND (source_untrusted = 1 OR source_type = 'external_unverified')",
    ).all(namespace) as Array<{ text: string }>).map(r => r.text);
  }

  /** Record `keys` (from `untrustedLineKey`) as marked flat lines of `namespace`. */
  addUntrustedLineKeys(namespace: string, keys: readonly string[]): void {
    if (keys.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare('INSERT OR IGNORE INTO untrusted_lines (namespace, key, created_at) VALUES (?, ?, ?)');
    this.transaction(() => { for (const k of keys) stmt.run(namespace, k, now); });
  }

  /** The keys of the marked flat lines of `namespace`. */
  untrustedLineKeys(namespace: string): Set<string> {
    return new Set((this.db.prepare('SELECT key FROM untrusted_lines WHERE namespace = ?')
      .all(namespace) as Array<{ key: string }>).map(r => r.key));
  }

  /** Drop `keys` — an erasure removed those lines. Without `namespace`, from every namespace. */
  removeUntrustedLineKeys(namespace: string | undefined, keys: readonly string[]): number {
    if (keys.length === 0) return 0;
    const stmt = namespace
      ? this.db.prepare('DELETE FROM untrusted_lines WHERE namespace = ? AND key = ?')
      : this.db.prepare('DELETE FROM untrusted_lines WHERE key = ?');
    return this.transaction(() => keys.reduce((n, k) => n + (namespace ? stmt.run(namespace, k) : stmt.run(k)).changes, 0));
  }

  /**
   * Name `successorId` as the successor of memories retired without one — they were
   * moved, and the fact lives on in the successor. Only rows still retired without a
   * successor are touched, never the successor itself. Returns the rows changed.
   */
  markReplaced(ids: string[], successorId: string): number {
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => '?').join(',');
    return this.db.transaction(() => {
      const changed = this.db.prepare(
        `UPDATE memories SET superseded_by = ?, updated_at = ? WHERE id IN (${placeholders}) AND is_active = 0 AND superseded_by IS NULL AND id <> ?`,
      ).run(successorId, new Date().toISOString(), ...ids, successorId).changes;
      // The moved fact's relations go with it, only from the rows this move names as replaced.
      this.db.prepare(
        `UPDATE relations SET source_memory_id = ? WHERE source_memory_id IN (SELECT id FROM memories WHERE id IN (${placeholders}) AND superseded_by = ?)`,
      ).run(successorId, ...ids, successorId);
      return changed;
    })();
  }

  /**
   * Move the relations of `fromId` onto `toId`, which carries the same fact now (a
   * consolidation's keeper, a tier raise's new row). Not for a contradiction: there the
   * relations belong to the outdated fact and stay on it. Returns the relations moved.
   */
  repointRelations(fromId: string, toId: string): number {
    return this.db.prepare(repointRelationsSql('relations')).run(toId, fromId).changes;
  }

  /**
   * GDPR Art. 17, tenant-wide: empty every table of this file except the migration
   * ledger (`MEMORY_KEPT_ON_ERASURE`). The one caller is `DELETE /api/data`.
   *
   * It replaces a soft delete (`UPDATE memories SET is_active = 0 WHERE is_active = 1`)
   * that left every memory row in place — its text in plaintext, which this store
   * keeps by design so the pattern match can run — readable through SQL, the migration
   * export and every backup until a later `gc()` reaped inactive rows; a row that was
   * already inactive stayed exactly as it was. The route reached the other tables
   * only through an entity listing, so `metrics` and the `supersedes` lineage stayed
   * as well.
   *
   * The table set comes from `sqlite_master`, the same way `RunHistory.deleteAllData`
   * and `EngineDb.deleteAllData` do it: a table a later migration adds is erased
   * unless someone puts it in the exception set. One transaction, so a failure leaves
   * the file as it was and the route reports the store as failed.
   *
   * Not {@link purgeMemoriesByIds}: that is the single-subject cascade, and it keeps
   * what a surviving memory still needs — an entity mentioned elsewhere, `metrics`.
   * For a tenant-wide wipe nothing survives, so there is nothing to keep.
   */
  deleteAllData(): void {
    const tables = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    this.transaction(() => {
      // `foreign_keys` is ON for this connection and the tables reference each other;
      // the order of the deletes below is the order `sqlite_master` lists them in.
      this.db.pragma('defer_foreign_keys = ON');
      for (const { name } of tables) {
        if (MEMORY_KEPT_ON_ERASURE.has(name)) continue;
        // A `sqlite_master` identifier, never user input; quoted anyway.
        this.db.prepare(`DELETE FROM "${name}"`).run();
      }
    });
  }

  /**
   * The ids of every memory whose text matches `pattern` (LIKE) — the read half of
   * the erasure path. Unlike {@link deactivateMemoriesByPattern} this does NOT filter
   * on `is_active`: a GDPR erasure must also reap rows a prior soft-delete left as
   * `is_active = 0` (their text + embedding still ride backups/exports — exactly the
   * residue erasure exists to remove). Pure read; the caller ({@link KnowledgeLayer.eraseByPattern})
   * feeds the ids to {@link purgeMemoriesByIds} (legacy) and the engine.db mirror.
   * The match runs HERE because engine.db text is encrypted and cannot be LIKE-matched.
   */
  findMemoryIdsByPattern(pattern: string, namespace?: string | undefined): string[] {
    const like = `%${escapeLike(pattern)}%`;
    const rows = (namespace
      ? this.db.prepare("SELECT id FROM memories WHERE text LIKE ? ESCAPE '\\' AND namespace = ?").all(like, namespace)
      : this.db.prepare("SELECT id FROM memories WHERE text LIKE ? ESCAPE '\\'").all(like)
    ) as { id: string }[];
    return rows.map(r => r.id);
  }

  /** Every memory's id and text, active or not — the read half of a person erasure, which matches in code. */
  listMemoryTextsForErasure(): Array<{ id: string; text: string }> {
    return this.db.prepare('SELECT id, text FROM memories ORDER BY created_at, id').all() as Array<{ id: string; text: string }>;
  }

  /**
   * The person entities this store holds under one of `names` (canonical name or an alias,
   * case-insensitive after NFKC), each with the memories that mention it. A match on a name, not
   * a link to the subject: another person can carry the same name, so a caller offers these for
   * selection rather than taking them.
   */
  personEntitiesForErasure(names: readonly string[]): Array<{ id: string; name: string; description: string; memoryIds: string[] }> {
    const fold = (s: string): string => s.normalize('NFKC').trim().toLowerCase();
    const wanted = new Set(names.map(fold).filter(n => n.length > 0));
    const rows = this.db.prepare("SELECT id, canonical_name, aliases, description FROM entities WHERE entity_type = 'person' ORDER BY id")
      .all() as Array<{ id: string; canonical_name: string; aliases: string; description: string }>;
    const byEntity = this.db.prepare('SELECT memory_id FROM mentions WHERE entity_id = ? ORDER BY memory_id');
    return rows.filter(r => {
      let aliases: unknown = [];
      try { aliases = JSON.parse(r.aliases); } catch { /* a malformed list names nothing */ }
      const forms = [r.canonical_name, ...(Array.isArray(aliases) ? aliases.filter((a): a is string => typeof a === 'string') : [])];
      return forms.some(f => wanted.has(fold(f)));
    }).map(r => ({
      id: r.id, name: r.canonical_name, description: r.description,
      memoryIds: (byEntity.all(r.id) as Array<{ memory_id: string }>).map(m => m.memory_id),
    }));
  }

  /**
   * Erase the given memories and entities in one transaction: {@link purgeMemoriesByIds} for the
   * memories, then each entity with its mentions, relations and cooccurrences, whether or not a
   * surviving memory still mentions it (that memory keeps its text; it loses the link).
   * Returns the number of memories deleted.
   */
  eraseForPerson(memoryIds: string[], entityIds: readonly string[]): number {
    return this.transaction(() => {
      const deleted = this.purgeMemoriesByIds(memoryIds);
      for (const id of entityIds) this.deleteEntity(id);
      return deleted;
    });
  }

  /**
   * Overwrite deleted content in the file (`secure_delete`) while `on`. SQLite otherwise leaves
   * a deleted row's bytes in free pages until they are reused. Returns the previous setting.
   */
  setSecureDelete(on: boolean): boolean {
    const before = this.db.pragma('secure_delete', { simple: true }) === 1;
    this.db.pragma(`secure_delete = ${on ? 'ON' : 'OFF'}`);
    return before;
  }

  /** Fold the write-ahead log into the file and truncate it. False when a reader kept it from finishing. */
  checkpointTruncate(): boolean {
    const r = this.db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
    return r[0]?.busy === 0;
  }

  /**
   * All active memories, newest first, across every scope (capped). Part of the debug-export
   * snapshot: it answers "what facts does this tenant's LEGACY memory hold" for diagnosing
   * cross-subject bleed / poisoning, so it is deliberately scope-INDEPENDENT (unlike
   * {@link listActiveMemories}, which the recall path scopes).
   *
   * ⚠ This is ONE substrate, not the whole picture. The doc here used to call the legacy store
   * write-authoritative and exhaustive whatever the read cutover did — true in 2026-07, and
   * false since durable knowledge went default-on: DK writes to `knowledge_entries` in engine.db
   * and never to `memories`, so a DK tenant's recent facts are absent from every row this
   * returns. The claim was worse than the gap, because it told the next reader not to look —
   * a debug export built on it showed a memory store frozen weeks in the past and looked
   * healthy. Callers diagnosing "nothing was saved" must read BOTH substrates
   * (`readDurableKnowledgeForDebug` in `src/server/http-api.ts` is the other half).
   */
  listAllActiveMemories(limit = 200): MemoryRow[] {
    const safeLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.floor(limit), 1), 1000) : 200;
    return this.db.prepare(
      'SELECT * FROM memories WHERE is_active = 1 ORDER BY created_at DESC LIMIT ?',
    ).all(safeLimit) as MemoryRow[];
  }

  updateMemoryText(
    oldText: string,
    newText: string,
    namespace?: string | undefined,
    embedding?: number[] | undefined,
  ): string | null {
    const like = `%${escapeLike(oldText)}%`;
    const row = namespace
      ? this.db.prepare(`
          SELECT id FROM memories WHERE is_active = 1 AND text LIKE ? ESCAPE '\\' AND namespace = ? LIMIT 1
        `).get(like, namespace) as { id: string } | undefined
      : this.db.prepare(`
          SELECT id FROM memories WHERE is_active = 1 AND text LIKE ? ESCAPE '\\' LIMIT 1
        `).get(like) as { id: string } | undefined;

    if (!row) return null;
    // Update the embedding in the SAME statement when the caller supplies one,
    // so the stored vector can never drift from the text (a text-only update
    // leaves embed(oldText) behind, silently poisoning similarity search).
    if (embedding) {
      this.db.prepare('UPDATE memories SET text = ?, embedding = ?, updated_at = ? WHERE id = ?')
        .run(newText, embedToBlob(embedding), new Date().toISOString(), row.id);
    } else {
      this.db.prepare('UPDATE memories SET text = ?, updated_at = ? WHERE id = ?')
        .run(newText, new Date().toISOString(), row.id);
    }
    return row.id;
  }

  getActiveMemoryCount(): number {
    return activeMemoryCountOn(this.db);
  }

  /** Cosine similarity search over memory embeddings with in-place scoring. */
  findSimilarMemories(
    embedding: number[],
    topK = 10,
    threshold = 0.65,
    filters?: {
      namespace?: string | undefined;
      scopeTypes?: string[] | undefined;
      scopeIds?: string[] | undefined;
      activeOnly?: boolean | undefined;
      /** Raise the row cap to `DEDUP_EXHAUSTIVE_SCAN_LIMIT` (dedup) instead of the
       *  retrieval window. Dedup must consider prior memories deep in the
       *  (scope-narrowed) set — a `created_at DESC LIMIT 100` window silently
       *  misses an older duplicate, so a re-stated fact is saved twice. Still
       *  capped (not unbounded) to bound per-store cost on a large scope. */
      exhaustive?: boolean | undefined;
    },
  ): ScoredMemoryRow[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filters?.activeOnly !== false) clauses.push('is_active = 1');
    if (filters?.namespace) {
      clauses.push('namespace = ?');
      params.push(filters.namespace);
    }
    if (filters?.scopeTypes && filters.scopeTypes.length > 0) {
      clauses.push(`scope_type IN (${filters.scopeTypes.map(() => '?').join(',')})`);
      params.push(...filters.scopeTypes);
    }
    // Scope-id filter prevents cross-tenant/cross-project bleed when callers
    // (e.g. KG dedup) want to scope to a specific scope.id within a scope.type.
    if (filters?.scopeIds && filters.scopeIds.length > 0) {
      clauses.push(`scope_id IN (${filters.scopeIds.map(() => '?').join(',')})`);
      params.push(...filters.scopeIds);
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    // Exhaustive scans (dedup) raise the row cap far above the retrieval window
    // so an older near-duplicate past the newest 100 is still caught, but keep a
    // high safety ceiling (an uncapped SELECT would be O(N) blob-decode + cosine
    // on every store() for a ceiling-less scope like `global`).
    const sqlLimit = filters?.exhaustive === true
      ? DEDUP_EXHAUSTIVE_SCAN_LIMIT
      : Math.min(Math.max(topK * 10, 100), 500);
    params.push(sqlLimit);
    // Secondary `id DESC` tie-break so the LIMIT window boundary is deterministic
    // among same-`created_at` rows (else rowid/insert order decides). Must match the
    // engine.db MemoryGraphStore.findSimilarRecall ordering: since the S5b'-a write
    // cutover both stores answer the SAME dedup/contradiction scan and must window an
    // identical candidate set when in sync (ids are parity across the two stores).
    const rows = this.db.prepare(
      `SELECT * FROM memories ${whereClause} ORDER BY created_at DESC, id DESC LIMIT ?`,
    ).all(...params) as MemoryRow[];

    const dim = this._embeddingDimensions ?? (embedding.length || 384);
    const expectedBlobLen = dim * 8;

    // Score in-place using a min-heap approach: keep only topK results
    const scored: ScoredMemoryRow[] = [];
    let minScore = threshold;

    for (const row of rows) {
      if (!row.embedding || row.embedding.length !== expectedBlobLen) continue;

      const memEmb = blobToEmbed(row.embedding, dim);
      const sim = cosineSimilarity(embedding, memEmb);
      if (sim < minScore) continue;

      // Assign _similarity directly on the row object to avoid spreading
      (row as ScoredMemoryRow)._similarity = sim;
      scored.push(row as ScoredMemoryRow);

      // Once we have enough candidates, raise the floor to prune early
      if (scored.length > topK * 2) {
        scored.sort((a, b) => b._similarity - a._similarity);
        scored.length = topK;
        minScore = scored[scored.length - 1]!._similarity;
      }
    }

    scored.sort((a, b) => b._similarity - a._similarity);
    return scored.slice(0, topK);
  }

  // ── Relationship Operations ───────────────────────────────────

  createMention(memoryId: string, entityId: string, mentionType = 'direct'): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT OR IGNORE INTO mentions (memory_id, entity_id, mention_type, created_at)
      VALUES (?, ?, ?, ?)
    `).run(memoryId, entityId, mentionType, now);
  }

  createRelation(
    fromEntityId: string,
    toEntityId: string,
    relationType: string,
    description: string,
    sourceMemoryId: string,
    confidence = 1.0,
  ): void {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO relations (id, from_entity_id, to_entity_id, relation_type,
        description, confidence, source_memory_id, origin_memory_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, fromEntityId, toEntityId, relationType, description, confidence, sourceMemoryId, sourceMemoryId, now);
  }

  createSupersedes(newMemoryId: string, oldMemoryId: string, reason: string): void {
    const now = new Date().toISOString();
    // Guarded INSERT (skip when either endpoint has no legacy `memories` row) —
    // mirrors MemoryGraphStore.recordSupersedes. Since the S5b'-a write cutover, the
    // contradicted `oldMemoryId` is sourced from engine.db recall, whose set can
    // outlive legacy rows purged/GC'd by a still-legacy-only path (purgeByThread /
    // consolidate). A bare FK insert would then throw and fail the whole store()
    // transaction — losing the NEW memory. The provenance edge for an orphaned old
    // memory is simply skipped (engine reads never depend on the legacy junction).
    this.db.prepare(`
      INSERT OR IGNORE INTO supersedes (new_memory_id, old_memory_id, reason, created_at)
      SELECT ?, ?, ?, ?
      WHERE EXISTS (SELECT 1 FROM memories WHERE id = ?)
        AND EXISTS (SELECT 1 FROM memories WHERE id = ?)
    `).run(newMemoryId, oldMemoryId, reason, now, newMemoryId, oldMemoryId);
  }

  updateCooccurrence(entityAId: string, entityBId: string): void {
    const now = new Date().toISOString();
    const [a, b] = entityAId < entityBId ? [entityAId, entityBId] : [entityBId, entityAId];
    // Use INSERT OR REPLACE with COALESCE to handle both insert and update in one statement
    this.db.prepare(`
      INSERT INTO cooccurrences (entity_a_id, entity_b_id, count, last_seen_at)
      VALUES (?, ?, 1, ?)
      ON CONFLICT(entity_a_id, entity_b_id)
      DO UPDATE SET count = count + 1, last_seen_at = excluded.last_seen_at
    `).run(a, b, now);
  }

  /** Batch upsert cooccurrences for a set of entity IDs. O(N²/2) pairs but single-statement each. */
  updateCooccurrencesBatch(entityIds: string[]): void {
    if (entityIds.length < 2) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO cooccurrences (entity_a_id, entity_b_id, count, last_seen_at)
      VALUES (?, ?, 1, ?)
      ON CONFLICT(entity_a_id, entity_b_id)
      DO UPDATE SET count = count + 1, last_seen_at = excluded.last_seen_at
    `);
    for (let i = 0; i < entityIds.length; i++) {
      for (let j = i + 1; j < entityIds.length; j++) {
        const [a, b] = entityIds[i]! < entityIds[j]! ? [entityIds[i]!, entityIds[j]!] : [entityIds[j]!, entityIds[i]!];
        stmt.run(a, b, now);
      }
    }
  }

  /** Batch lookup entities by canonical names. Returns a Map of lowercase name → EntityRow. */
  findEntitiesByNames(names: string[]): Map<string, EntityRow> {
    if (names.length === 0) return new Map();
    const result = new Map<string, EntityRow>();
    // Use batched query with IN clause for canonical name lookup
    const placeholders = names.map(() => '?').join(',');
    const rows = this.db.prepare(`
      SELECT * FROM entities WHERE canonical_name COLLATE NOCASE IN (${placeholders})
    `).all(...names) as EntityRow[];
    for (const row of rows) {
      result.set(row.canonical_name.toLowerCase(), row);
    }
    // For names not found by canonical, try alias lookup individually (aliases are JSON arrays)
    for (const name of names) {
      if (!result.has(name.toLowerCase())) {
        const aliasRow = this.findEntityByAlias(name);
        if (aliasRow) result.set(name.toLowerCase(), aliasRow);
      }
    }
    return result;
  }

  /** Batch increment mention counts for multiple entity IDs. */
  incrementEntityMentionsBatch(entityIds: string[]): void {
    if (entityIds.length === 0) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      UPDATE entities SET mention_count = mention_count + 1, last_seen_at = ? WHERE id = ?
    `);
    for (const id of entityIds) {
      stmt.run(now, id);
    }
  }

  // ── Graph Queries ─────────────────────────────────────────────

  /** Relations touching an entity, newest first. A relation whose source memory was deleted is left out (`relation-source.ts`). */
  getEntityRelations(entityId: string, limit = 50): RelationRow[] {
    const safeLimit = Math.max(1, Math.min(limit, 200));
    return this.db.prepare(`
      SELECT r.* FROM relations r
      WHERE (r.from_entity_id = ? OR r.to_entity_id = ?) AND ${sourceKeptSql('r')}
      ORDER BY r.created_at DESC LIMIT ?
    `).all(entityId, entityId, safeLimit) as RelationRow[];
  }

  /**
   * The same relations for the data export, those of a retired source (deleted, or
   * replaced by a contradiction) included and marked: what is still stored belongs in
   * the export until the reap removes it.
   */
  getEntityRelationsForExport(entityId: string, limit = 50): Array<RelationRow & { source_deleted: 0 | 1 }> {
    return entityRelationsForExportOn(this.db, entityId, limit);
  }

  getRelationCount(): number {
    return relationCountOn(this.db);
  }

  /**
   * Offset-paged scan over the ENTIRE relations table (Foundation Rework v2 S2
   * backfill). `getEntityRelations` is per-entity + capped at 200 newest — it
   * cannot enumerate the global edge set (a hub entity's older edges drop), so the
   * data re-map needs this stable-ordered full scan. Ordered by the PRIMARY KEY so
   * pagination is stable across pages even as rows are read.
   */
  listAllRelations(opts?: { limit?: number | undefined; offset?: number | undefined }): RelationRow[] {
    const limit = Math.max(1, opts?.limit ?? 500);
    const offset = Math.max(0, opts?.offset ?? 0);
    // A relation of a deleted source is not carried: a backfilled edge gets its source only
    // from the memory pass, and only where that memory exists, so it could not be hidden there
    // afterwards.
    return this.db.prepare(`SELECT r.* FROM relations r WHERE ${sourceKeptSql('r')} ORDER BY r.id LIMIT ? OFFSET ?`)
      .all(limit, offset) as RelationRow[];
  }

  /**
   * Offset-paged scan over the ENTIRE entities table (Foundation Rework v2 S2
   * backfill). Distinct from {@link listEntities}, which HARD-CLAMPS its limit to
   * 200 (a browse-list cap) and orders by `mention_count` — both wrong for a full
   * re-map: the clamp would silently drop every entity past the first page, and the
   * unindexed sort costs a full sort per page. This is unclamped and PK-ordered so
   * pagination is stable + sort-free and no entity is ever dropped.
   */
  listAllEntities(opts?: { limit?: number | undefined; offset?: number | undefined }): EntityRow[] {
    const limit = Math.max(1, opts?.limit ?? 500);
    const offset = Math.max(0, opts?.offset ?? 0);
    return this.db.prepare('SELECT * FROM entities ORDER BY id LIMIT ? OFFSET ?').all(limit, offset) as EntityRow[];
  }

  /**
   * Offset-paged scan over the ENTIRE memories table (Foundation Rework v2 S5a
   * memory-statement backfill). Distinct from {@link listActiveMemories}, which is
   * scope-filtered + active-only + capped — wrong for a full re-map (it would drop
   * every superseded/inactive row and every row outside the requested scope). This
   * is unclamped, PK-ordered (stable + sort-free pagination) and returns EVERY row
   * incl. its embedding BLOB so the backfill can carry the vector byte-for-byte.
   */
  listAllMemories(opts?: { limit?: number | undefined; offset?: number | undefined }): MemoryRow[] {
    const limit = Math.max(1, opts?.limit ?? 500);
    const offset = Math.max(0, opts?.offset ?? 0);
    return this.db.prepare('SELECT * FROM memories ORDER BY id LIMIT ? OFFSET ?').all(limit, offset) as MemoryRow[];
  }

  /**
   * Offset-paged scan over the ENTIRE mentions table (memory↔entity links, the S5a
   * backfill's input for memory→subject linking). PK-ordered for stable pagination.
   */
  listAllMentions(opts?: { limit?: number | undefined; offset?: number | undefined }): MentionRow[] {
    const limit = Math.max(1, opts?.limit ?? 500);
    const offset = Math.max(0, opts?.offset ?? 0);
    return this.db.prepare('SELECT * FROM mentions ORDER BY memory_id, entity_id LIMIT ? OFFSET ?')
      .all(limit, offset) as MentionRow[];
  }

  /**
   * The full `supersedes` provenance junction (new_memory ⟶ replaces ⟶ old_memory).
   * Unpaged: this junction is small (one row per contradiction-supersession). The
   * S5a backfill replays it into engine.db AFTER every memory stub exists, so both
   * FK endpoints resolve.
   */
  listAllSupersedes(): SupersedesRow[] {
    return this.db.prepare('SELECT * FROM supersedes ORDER BY new_memory_id, old_memory_id').all() as SupersedesRow[];
  }

  getMemoriesMentioningEntity(entityId: string, activeOnly = true, limit = 10): MemoryRow[] {
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const activeClause = activeOnly ? 'AND m.is_active = 1' : '';
    return this.db.prepare(`
      SELECT m.* FROM memories m
      JOIN mentions mn ON m.id = mn.memory_id
      WHERE mn.entity_id = ? ${activeClause}
      ORDER BY m.created_at DESC LIMIT ?
    `).all(entityId, safeLimit) as MemoryRow[];
  }

  getRelatedMemoriesViaEntities(entityId: string, hops = 2, activeOnly = true, limit = 5): MemoryRow[] {
    if (hops === 1) return this.getMemoriesMentioningEntity(entityId, activeOnly, limit);
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const activeClause = activeOnly ? 'AND m.is_active = 1' : '';
    return this.db.prepare(`
      SELECT DISTINCT m.* FROM memories m
      JOIN mentions mn ON m.id = mn.memory_id
      JOIN relations r ON (mn.entity_id = r.from_entity_id OR mn.entity_id = r.to_entity_id)
      WHERE (r.from_entity_id = ? OR r.to_entity_id = ?)
        AND mn.entity_id != ?
        AND ${sourceKeptSql('r')}
        ${activeClause}
      ORDER BY m.created_at DESC LIMIT ?
    `).all(entityId, entityId, entityId, safeLimit) as MemoryRow[];
  }

  /** Find path between two entities using recursive CTE (max 3 hops). */
  findPath(fromEntityId: string, toEntityId: string, maxHops = 3): RelationRow[] {
    const safeHops = Math.min(maxHops, 5);
    const pathRow = this.db.prepare(`
      WITH RECURSIVE path(entity_id, depth, path_ids, relation_ids) AS (
        SELECT to_entity_id, 1,
               from_entity_id || ',' || to_entity_id,
               id
        FROM relations r0 WHERE r0.from_entity_id = ? AND ${sourceKeptSql('r0')}
        UNION ALL
        SELECT r.to_entity_id, p.depth + 1,
               p.path_ids || ',' || r.to_entity_id,
               p.relation_ids || ',' || r.id
        FROM relations r JOIN path p ON r.from_entity_id = p.entity_id
        WHERE p.depth < ?
          AND instr(p.path_ids, r.to_entity_id) = 0
          AND ${sourceKeptSql('r')}
      )
      SELECT relation_ids FROM path
      WHERE entity_id = ?
      ORDER BY depth ASC LIMIT 1
    `).get(fromEntityId, safeHops, toEntityId) as { relation_ids: string } | undefined;

    if (!pathRow) return [];
    const relIds = pathRow.relation_ids.split(',');
    if (relIds.length === 0) return [];
    const placeholders = relIds.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM relations WHERE id IN (${placeholders})`).all(...relIds) as RelationRow[];
  }

  /** Get neighborhood entities within N hops. */
  getNeighborhood(entityId: string, hops = 2): { entities: EntityRow[]; relations: RelationRow[] } {
    const safeHops = Math.min(hops, 3);
    const entityRows = this.db.prepare(`
      WITH RECURSIVE neighbors(entity_id, depth) AS (
        SELECT CASE WHEN from_entity_id = ? THEN to_entity_id ELSE from_entity_id END, 1
        FROM relations r0 WHERE (r0.from_entity_id = ? OR r0.to_entity_id = ?) AND ${sourceKeptSql('r0')}
        UNION
        SELECT CASE WHEN r.from_entity_id = n.entity_id THEN r.to_entity_id ELSE r.from_entity_id END,
               n.depth + 1
        FROM relations r JOIN neighbors n ON (r.from_entity_id = n.entity_id OR r.to_entity_id = n.entity_id)
        WHERE n.depth < ? AND ${sourceKeptSql('r')}
      )
      SELECT DISTINCT e.* FROM entities e
      JOIN neighbors n ON e.id = n.entity_id
      WHERE e.id != ?
      LIMIT 20
    `).all(entityId, entityId, entityId, safeHops, entityId) as EntityRow[];

    const relations = this.getEntityRelations(entityId);
    return { entities: entityRows, relations };
  }

  // ── Metric Operations ─────────────────────────────────────────

  upsertMetric(props: {
    metricName: string;
    value: number;
    sampleCount?: number | undefined;
    window?: string | undefined;
    scopeType?: string | undefined;
    scopeId?: string | undefined;
  }): void {
    const now = new Date().toISOString();
    const window = props.window ?? 'all_time';
    const existing = this.db.prepare(`
      SELECT id FROM metrics WHERE metric_name = ? AND window = ?
        AND COALESCE(scope_type, '') = COALESCE(?, '')
        AND COALESCE(scope_id, '') = COALESCE(?, '')
    `).get(props.metricName, window, props.scopeType ?? '', props.scopeId ?? '') as { id: string } | undefined;

    if (existing) {
      this.db.prepare(`
        UPDATE metrics SET value = ?, sample_count = ?, computed_at = ? WHERE id = ?
      `).run(props.value, props.sampleCount ?? 1, now, existing.id);
    } else {
      this.db.prepare(`
        INSERT INTO metrics (id, metric_name, scope_type, scope_id, value, sample_count, window, computed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(randomUUID(), props.metricName, props.scopeType ?? null, props.scopeId ?? null,
        props.value, props.sampleCount ?? 1, window, now);
    }
  }

  /** One metric row by name and scope (the default window), or `undefined`. */
  getMetric(metricName: string, scopeType: string, scopeId: string, window = 'all_time'): MetricRow | undefined {
    return this.db.prepare(`
      SELECT * FROM metrics WHERE metric_name = ? AND window = ? AND scope_type = ? AND scope_id = ?
    `).get(metricName, window, scopeType, scopeId) as MetricRow | undefined;
  }

  getMetrics(metricName?: string | undefined, window?: string | undefined): MetricRow[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (metricName) { clauses.push('metric_name = ?'); params.push(metricName); }
    if (window) { clauses.push('window = ?'); params.push(window); }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM metrics ${where} ORDER BY computed_at DESC`).all(...params) as MetricRow[];
  }

  // ── Garbage Collection ────────────────────────────────────────

  gc(dryRun = false): { supersededRemoved: number; orphanEntitiesRemoved: number; staleMemoriesRemoved: number } {
    const supersededCount = (this.db.prepare(
      'SELECT COUNT(*) as cnt FROM memories WHERE is_active = 0',
    ).get() as { cnt: number }).cnt;

    // An orphan is an entity that HAD mentions and has lost them all — the same definition
    // {@link entityIsDormant} uses, and for the reason its docstring already gives: an entity
    // that never had a mention must not be treated as dead. No producer of such entities
    // remains as of 2026-08-24 (see that docstring); the distinction is a fail-safe.
    //
    // Without the first EXISTS this deletes every one of them, together with their
    // `has_data_in` relations, on every single run — and `runStartupReap` runs it at every
    // process start. So a tenant who connected a data source lost the whole graph derived
    // from it at the next restart, silently, and rebuilt it only by re-importing.
    const orphanRows = this.db.prepare(`
      SELECT e.id FROM entities e
      WHERE EXISTS (SELECT 1 FROM mentions WHERE entity_id = e.id)
        AND NOT EXISTS (
          SELECT 1 FROM mentions mn
          JOIN memories m ON mn.memory_id = m.id
          WHERE mn.entity_id = e.id AND m.is_active = 1
        )
    `).all() as Array<{ id: string }>;

    if (dryRun) {
      return { supersededRemoved: supersededCount, orphanEntitiesRemoved: orphanRows.length, staleMemoriesRemoved: 0 };
    }

    // Relations sourced from a RETIRED memory go in the same step, before it, as
    // `purgeMemoriesByIds` does: `relations.source_memory_id` has no foreign key, so a relation
    // left behind keeps its `description` (text derived from the memory) with a source nothing
    // resolves. A memory replaced by the same fact handed its relations to the successor when it
    // was replaced; what a retired memory still holds belongs to a deleted or a contradicted fact.
    this.transaction(() => {
      this.db.prepare(reapRetiredSourceSql('relations')).run();
      this.db.prepare('DELETE FROM mentions WHERE memory_id IN (SELECT id FROM memories WHERE is_active = 0)').run();
      this.db.prepare('DELETE FROM supersedes WHERE old_memory_id IN (SELECT id FROM memories WHERE is_active = 0)').run();
      this.db.prepare('DELETE FROM memories WHERE is_active = 0').run();
    });

    for (const row of orphanRows) {
      this.deleteEntity(row.id);
    }

    return { supersededRemoved: supersededCount, orphanEntitiesRemoved: orphanRows.length, staleMemoriesRemoved: 0 };
  }

  // ── Confidence Feedback ────────────────────────────────────────

  /** Reduce confidence when a memory was retrieved but turned out wrong. Floor at 0.1. */
  penalizeMemory(memoryId: string): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE memories SET confidence = MAX(confidence - 0.1, 0.1), updated_at = ? WHERE id = ?
    `).run(now, memoryId);
  }

  // ── Memory Consolidation ──────────────────────────────────────

  /**
   * Find clusters of similar active memories and merge them.
   * Keeps the longest (or most-confirmed) memory, supersedes the rest.
   * Returns the victim→keeper pairs (with the transferred confirmation count) so
   * the caller can mirror the supersedes onto the engine.db subject-graph stubs.
   */
  consolidateMemories(
    namespace: string,
    scopeType: string,
    scopeId: string,
    threshold = 0.85,
    // Optional subject-agreement veto (injected by KnowledgeLayer, kept out of this
    // storage layer). `tokenize` turns a text into its distinguishing proper-noun
    // set; `disagree` is true when two such sets name DIFFERENT subjects — such a
    // pair must never be clustered, else consolidation silently merges two projects'
    // facts (cross-subject data loss). Each row is tokenized ONCE, not per pair.
    subjectVeto?: {
      tokenize: (text: string) => ReadonlySet<string>;
      disagree: (a: ReadonlySet<string>, b: ReadonlySet<string>) => boolean;
    },
    // Memory Foundation Wave 0 (memory_scoring_v2): when false, the merge still
    // supersedes duplicates but does NOT transfer the victims' confirmation counts
    // to the keeper (the third self-reinforcement feeder — PRD §2.2). The inline
    // UPDATE is skipped and each pair's `victimConfirmations` is zeroed so the
    // caller's engine.db mirror transfers nothing either. Default true (legacy).
    transferConfirmations = true,
    // Memory Foundation Wave 2 (the write-trust gate): when true, the keeper-sort's
    // PRIMARY key becomes the provenance rank (highest-trust wins), so consolidating a
    // `user_asserted` + `agent_inferred` cluster keeps the `user_asserted` row — a
    // low-trust duplicate can never win the merge and retire a user's truth. Default
    // false → the legacy confirmation-count-then-length sort (byte-identical).
    enforceTrustGate = false,
  ): ConsolidationPair[] {
    // scopeId='*' means all scopes of this type
    const rows = scopeId === '*'
      ? this.db.prepare(`
          SELECT * FROM memories
          WHERE is_active = 1 AND namespace = ? AND scope_type = ?
          ORDER BY created_at DESC LIMIT 500
        `).all(namespace, scopeType) as MemoryRow[]
      : this.db.prepare(`
          SELECT * FROM memories
          WHERE is_active = 1 AND namespace = ? AND scope_type = ? AND scope_id = ?
          ORDER BY created_at DESC LIMIT 500
        `).all(namespace, scopeType, scopeId) as MemoryRow[];

    if (rows.length < 2) return [];

    const dim = this._embeddingDimensions ?? 384;
    const expectedBlobLen = dim * 8;

    // Pre-compute all embeddings once (O(N)) instead of re-decoding per pair
    const embeddings: (number[] | null)[] = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      embeddings[i] = (row.embedding && row.embedding.length === expectedBlobLen)
        ? blobToEmbed(row.embedding, dim)
        : null;
    }

    // Precompute each row's proper-noun set ONCE (O(N)) so the veto below is a set
    // comparison, not a re-tokenization on every above-threshold pair (O(N²)).
    const tokenSets = subjectVeto ? rows.map(r => subjectVeto.tokenize(r.text)) : null;

    // Wrap in transaction for atomicity
    return this.transaction(() => {
    const merged = new Set<number>(); // track by index to avoid Set<string> hashing
    const pairs: ConsolidationPair[] = [];

    for (let i = 0; i < rows.length; i++) {
      if (merged.has(i)) continue;
      const anchorEmb = embeddings[i];
      if (!anchorEmb) continue;

      const cluster: number[] = [i];

      for (let j = i + 1; j < rows.length; j++) {
        if (merged.has(j)) continue;
        const candEmb = embeddings[j];
        if (!candEmb) continue;

        const sim = cosineSimilarity(anchorEmb, candEmb);
        if (sim < threshold) continue;
        // Subject-agreement veto: skip a candidate that names a different subject
        // than ANY current cluster member (checking the anchor alone would let an
        // unnamed anchor bridge two distinct subjects into one cluster).
        if (subjectVeto && tokenSets && cluster.some(idx => subjectVeto.disagree(tokenSets[idx]!, tokenSets[j]!))) continue;
        cluster.push(j);
      }

      if (cluster.length < 2) continue;

      // Keep the best memory. Under the trust gate the PRIMARY key is the provenance
      // rank (highest-trust wins) so a low-trust duplicate can't retire a user truth;
      // then highest confirmation_count, then longest text. Flag off → the legacy
      // confirmation-count-then-length sort (byte-identical).
      cluster.sort((a, b) => {
        const ra = rows[a]!;
        const rb = rows[b]!;
        if (enforceTrustGate) {
          const rankDiff = provenanceRank(rb.source_type as ProvenanceKind) - provenanceRank(ra.source_type as ProvenanceKind);
          if (rankDiff !== 0) return rankDiff;
        }
        if (rb.confirmation_count !== ra.confirmation_count) return rb.confirmation_count - ra.confirmation_count;
        return rb.text.length - ra.text.length;
      });

      const keeper = rows[cluster[0]!]!;
      const now = new Date().toISOString();
      for (let k = 1; k < cluster.length; k++) {
        const victim = rows[cluster[k]!]!;
        this.supersedMemory(victim.id, keeper.id);
        this.repointRelations(victim.id, keeper.id);
        this.createSupersedes(keeper.id, victim.id, 'consolidation');
        if (transferConfirmations && victim.confirmation_count > 0) {
          this.db.prepare(`
            UPDATE memories SET confirmation_count = confirmation_count + ?, updated_at = ? WHERE id = ?
          `).run(victim.confirmation_count, now, keeper.id);
        }
        merged.add(cluster[k]!);
        // Return the victim→keeper pair so KnowledgeLayer can mirror the supersede
        // + confirmation transfer onto the engine.db stubs (recall-parity cutover).
        // Wave 0: `victimConfirmations` is zeroed when the transfer is suppressed.
        pairs.push({ victimId: victim.id, keeperId: keeper.id, victimConfirmations: transferConfirmations ? victim.confirmation_count : 0 });
      }
    }

    return pairs;
    }); // end transaction
  }

  // ── Transaction helper ────────────────────────────────────────

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
}
