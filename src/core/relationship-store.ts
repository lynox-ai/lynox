import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { EngineDb } from './engine-db.js';
import { sourceDeletedSql, sourceKeptSql } from './relation-source.js';

/**
 * RelationshipStore — the S1 write/read layer over `relationships`, the typed
 * edges between subjects (Foundation Rework v2). Replaces the legacy
 * `agent-memory.db` `relations` table. `description` is meant to be FILLED (the
 * legacy context-free `relations.description=''` gap is fixed forward here).
 *
 * No encryption: an edge's columns (kind, description, dates) are not PII in the
 * way person email/phone are; if a description ever needs at-rest protection it
 * routes through `EngineDb.enc()` like the SubjectStore detail columns.
 *
 * S1a ships this UNWIRED (the flag-gated wiring lands in S1b).
 *
 * Every read leaves out an edge whose source memory the user deleted
 * (`relation-source.ts`); only the export reads them, marked.
 */

export interface RelationshipRow {
  id: string;
  from_subject_id: string;
  to_subject_id: string;
  kind: string;
  description: string;
  source_memory_id: string | null;
  confidence: number;
  since: string | null;
  until: string | null;
  notes: string | null;
  created_at: string;
}

const KEPT = sourceKeptSql('r');

/** What {@link RelationshipStore.createRelationship} takes. */
export interface RelationshipParams {
  id?: string | undefined;
  fromSubjectId: string;
  toSubjectId: string;
  kind: string;
  description?: string | undefined;
  sourceMemoryId?: string | undefined;
  confidence?: number | undefined;
  since?: string | undefined;
  until?: string | undefined;
  notes?: string | undefined;
}

export class RelationshipStore {
  private readonly db: Database.Database;

  constructor(engine: EngineDb) {
    this.db = engine.getDb();
  }

  /**
   * Create an edge. Idempotent on the (from, kind, to) triple — re-asserting an
   * existing edge updates its description/confidence rather than duplicating it
   * (matches the legacy upsert-on-triple semantics + the conflict-detector's
   * "same triple twice" expectation).
   *
   * An edge keeps one source, and its description stays with that source, so
   * deleting the memory that wrote a description hides it:
   * - a re-assert from another memory takes the edge over, its description
   *   replacing the old one even when empty;
   * - an edge without a source (CRM, a backfill without the memory pass) is not taken over by a memory, and
   *   its description stays as it was;
   * - a re-assert without a source (CRM) makes a sourced edge sourceless, with the
   *   re-assert's own description: the memory no longer decides whether it shows.
   */
  createRelationship(params: RelationshipParams): string {
    return this.createRelationshipReporting(params).id;
  }

  /**
   * {@link createRelationship}, saying whether the edge is new: `created` is true only when
   * this call inserted it, false when it re-asserted an edge of the same triple. A derived
   * write's outcome row counts new edges by it (660a-3); a re-assert is no new edge.
   */
  createRelationshipReporting(params: RelationshipParams): { id: string; created: boolean } {
    const existing = this.db.prepare(`
      SELECT id, source_memory_id FROM relationships
      WHERE from_subject_id = ? AND to_subject_id = ? AND kind = ?
      LIMIT 1
    `).get(params.fromSubjectId, params.toSubjectId, params.kind) as
      { id: string; source_memory_id: string | null } | undefined;

    if (existing) {
      const prev = existing.source_memory_id;
      const next = params.sourceMemoryId ?? null;
      const given = params.description ?? '';
      // null keeps the stored description.
      let description: string | null;
      if (prev === null && next !== null) description = null;
      else if (prev !== next) description = given;
      else description = given === '' ? null : given;
      // The origin follows the description: it names the memory whose text the description is
      // now, so a hard deletion of that memory takes the edge with it. A kept description keeps
      // its origin; a written one takes the writer's (none for a sourceless writer).
      const writesOrigin = description !== null;
      this.db.prepare(`
        UPDATE relationships
        SET description = COALESCE(?, description), source_memory_id = ?,
            origin_memory_id = CASE WHEN ? = 1 THEN ? ELSE origin_memory_id END,
            confidence = COALESCE(?, confidence),
            since = COALESCE(?, since), until = COALESCE(?, until), notes = COALESCE(?, notes)
        WHERE id = ?
      `).run(
        description, prev === null ? null : next, writesOrigin ? 1 : 0, next, params.confidence ?? null,
        params.since ?? null, params.until ?? null, params.notes ?? null, existing.id,
      );
      return { id: existing.id, created: false };
    }

    const id = params.id ?? randomUUID();
    this.db.prepare(`
      INSERT INTO relationships (id, from_subject_id, to_subject_id, kind, description,
        source_memory_id, origin_memory_id, confidence, since, until, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, params.fromSubjectId, params.toSubjectId, params.kind,
      params.description ?? '', params.sourceMemoryId ?? null, params.sourceMemoryId ?? null,
      params.confidence ?? 1.0, params.since ?? null, params.until ?? null, params.notes ?? null,
    );
    return { id, created: true };
  }

  /**
   * Name the memory a sourceless edge's description came from, so a hard deletion of that memory
   * takes the edge with it (`MemoryGraphStore.purgeMemories` reads `origin_memory_id`). Only
   * an edge with no source and no origin whose stored description is exactly `description` (not
   * empty) is touched: the origin follows the description, and an edge a memory owns keeps its own.
   * Returns whether a row changed.
   */
  setOriginOfSourcelessEdge(
    fromSubjectId: string, kind: string, toSubjectId: string, description: string, originMemoryId: string,
  ): boolean {
    if (description === '') return false;
    return this.db.prepare(`
      UPDATE relationships SET origin_memory_id = ?
      WHERE from_subject_id = ? AND to_subject_id = ? AND kind = ?
        AND source_memory_id IS NULL AND origin_memory_id IS NULL AND description = ?
    `).run(originMemoryId, fromSubjectId, toSubjectId, kind, description).changes > 0;
  }

  /**
   * Give a sourceless edge the memory that carries its fact, when that memory exists here: the
   * subject-graph backfill's last step, once the memory stubs are in (`source_memory_id` is a
   * foreign key). Only an edge with no source yet, exactly this non-empty description and the
   * origin of the same legacy row (`originMemoryId`): several legacy rows can share a triple, and
   * the source must come from the row whose description and origin the edge holds, or deleting
   * another row's memory would take an edge that row never wrote. The origin is left as it is.
   * Returns whether a row changed.
   */
  setSourceOfSourcelessEdge(
    fromSubjectId: string, kind: string, toSubjectId: string, description: string,
    sourceMemoryId: string, originMemoryId: string,
  ): boolean {
    if (description === '') return false;
    return this.db.prepare(`
      UPDATE relationships SET source_memory_id = ?
      WHERE from_subject_id = ? AND to_subject_id = ? AND kind = ?
        AND source_memory_id IS NULL AND description = ? AND origin_memory_id = ?
        AND EXISTS (SELECT 1 FROM memories WHERE id = ?)
    `).run(sourceMemoryId, fromSubjectId, toSubjectId, kind, description, originMemoryId, sourceMemoryId).changes > 0;
  }

  /** Whether an edge of this triple exists, whatever its source's state. */
  hasEdge(fromSubjectId: string, kind: string, toSubjectId: string): boolean {
    return this.db.prepare(
      'SELECT 1 FROM relationships WHERE from_subject_id = ? AND to_subject_id = ? AND kind = ? LIMIT 1',
    ).get(fromSubjectId, toSubjectId, kind) !== undefined;
  }

  /** Outgoing edges from a subject, optionally filtered by kind. */
  getRelationshipsFrom(subjectId: string, kind?: string | undefined): RelationshipRow[] {
    if (kind) {
      return this.db.prepare(`SELECT r.* FROM relationships r WHERE r.from_subject_id = ? AND r.kind = ? AND ${KEPT}`)
        .all(subjectId, kind) as RelationshipRow[];
    }
    return this.db.prepare(`SELECT r.* FROM relationships r WHERE r.from_subject_id = ? AND ${KEPT}`).all(subjectId) as RelationshipRow[];
  }

  /** Incoming edges to a subject, optionally filtered by kind. */
  getRelationshipsTo(subjectId: string, kind?: string | undefined): RelationshipRow[] {
    if (kind) {
      return this.db.prepare(`SELECT r.* FROM relationships r WHERE r.to_subject_id = ? AND r.kind = ? AND ${KEPT}`)
        .all(subjectId, kind) as RelationshipRow[];
    }
    return this.db.prepare(`SELECT r.* FROM relationships r WHERE r.to_subject_id = ? AND ${KEPT}`).all(subjectId) as RelationshipRow[];
  }

  /**
   * All edges touching a subject, either direction. With `limit`, returns the
   * newest `limit` edges (`ORDER BY created_at DESC LIMIT ?`) — matching the legacy
   * `agent-memory.db getEntityRelations` cap so the read-migration is result-faithful
   * and a hub entity can't materialize unbounded edges.
   */
  getRelationshipsForSubject(subjectId: string, limit?: number | undefined): RelationshipRow[] {
    if (limit !== undefined) {
      return this.db.prepare(
        `SELECT r.* FROM relationships r WHERE (r.from_subject_id = ? OR r.to_subject_id = ?) AND ${KEPT} ORDER BY r.created_at DESC LIMIT ?`,
      ).all(subjectId, subjectId, limit) as RelationshipRow[];
    }
    return this.db.prepare(`SELECT r.* FROM relationships r WHERE (r.from_subject_id = ? OR r.to_subject_id = ?) AND ${KEPT}`)
      .all(subjectId, subjectId) as RelationshipRow[];
  }

  /**
   * {@link getRelationshipsForSubject} for the data export: the edges of a retired
   * source (deleted, or replaced by a contradiction) included and marked, since what
   * is still stored belongs in the export until the reap removes it.
   */
  getRelationshipsForSubjectForExport(subjectId: string, limit: number): Array<RelationshipRow & { source_deleted: 0 | 1 }> {
    return this.db.prepare(
      `SELECT r.*, CASE WHEN ${sourceDeletedSql('r')} THEN 1 ELSE 0 END AS source_deleted FROM relationships r
       WHERE r.from_subject_id = ? OR r.to_subject_id = ? ORDER BY r.created_at DESC LIMIT ?`,
    ).all(subjectId, subjectId, limit) as Array<RelationshipRow & { source_deleted: 0 | 1 }>;
  }

  /** The most-recently-created relationships, capped — the edge set for the graph subgraph. */
  listRecent(limit: number): RelationshipRow[] {
    return this.db.prepare(
      `SELECT r.* FROM relationships r WHERE ${KEPT} ORDER BY r.created_at DESC LIMIT ?`,
    ).all(limit) as RelationshipRow[];
  }

  /** Total edge count. */
  count(): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM relationships r WHERE ${KEPT}`).get() as { n: number }).n;
  }
}
