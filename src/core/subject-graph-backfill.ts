import type { EngineDb } from './engine-db.js';
import type { AgentMemoryDb, EntityRow } from './agent-memory-db.js';
import { SubjectStore, entityTypeToSubjectKind } from './subject-store.js';
import { RelationshipStore } from './relationship-store.js';
import { MemoryGraphStore } from './memory-graph-store.js';

/**
 * Foundation Rework v2 — S2 data backfill (Template A: the knowledge-graph re-map).
 *
 * Replays the legacy `agent-memory.db` entity/relation graph into the engine.db
 * subject-graph so a tenant's full history is present BEFORE `subject_graph_enabled`
 * flips ON (a flag-ON read serves the subject-graph EXCLUSIVELY — pre-mirror
 * entities would otherwise vanish).
 *
 * Why a GLOBAL re-map and not a per-memory replay of `_mirrorToSubjectGraph`:
 * the live mirror runs per fresh extraction and only ever sees the entities +
 * relations of ONE memory. The legacy `relations` table is GLOBAL (entity↔entity,
 * `source_memory_id` nullable) and `entities` can be ORPHAN (no mention). Replaying
 * per-memory would drop orphan entities, null-source relations, and any edge whose
 * endpoints were extracted across two memories — breaking the S2 acceptance gate
 * (flag-ON reads must equal the legacy reads). So this enumerates ALL entities then
 * ALL relations, reusing the SAME store primitives the live mirror uses
 * (`findOrCreate`, `createRelationship`) so the field mapping + enc boundary stay
 * single-sourced — only the orchestration differs (global, not per-memory).
 *
 * Scope: entities + relations by default. The S5a memory-statement backfill (the
 * memory sprint) is an OPT-IN third pass (`run({ includeMemories: true })`) that
 * shares this same transaction + the pass-1 `entityToSubject` map — so a memory
 * links to the exact subjects its mentions resolved to. It stays opt-in so the S2
 * callers (`s2-backfill`) keep their entities+relations-only contract unchanged.
 * CRM person-detail (email/phone) is Template B (`CRM.backfillSubjectGraph`).
 *
 * Idempotency (D9 — strict deterministic 1:1, fuzzy-merge → S5): re-running over
 * the same legacy snapshot is convergent. `findOrCreate` name-dedups
 * person/organization/product; pass 2 leaves an edge of a (from,kind,to) triple
 * that existed before the run as it is, so a re-run writes no edge twice and never
 * strips a source or a CRM description. `engagement` is the one always-insert kind (`project → engagement`), so it
 * is created with a DETERMINISTIC id keyed on the legacy entity id + a pre-check, so
 * a re-run reuses it instead of doubling.
 */

/** Prefix for the deterministic engagement subject id (re-run guard, see class doc). */
const ENGAGEMENT_ID_PREFIX = 's2eng-';

export interface BackfillCounts {
  entitiesMapped: number;   // legacy entities that became (or matched) a subject
  entitiesDropped: number;  // concept/location/collection/unknown → no subject kind
  relationsMapped: number;  // legacy relations re-pointed onto a subject↔subject edge
  relationsDropped: number; // an endpoint dropped/unmapped, or a self-loop
  // S5a memory pass (0 unless run({ includeMemories: true })).
  memoriesMapped: number;      // legacy memory statements replayed into engine.db
  memoriesSubjectless: number; // of those, how many resolved NO subject (still stored)
  supersedesMapped: number;    // supersession provenance edges replayed
}

/**
 * What {@link SubjectGraphBackfill.repairEdgeProvenance} did. Ids and counts only: the run prints
 * them, and a name or a description would be a person's data in a log.
 */
export interface EdgeProvenanceCounts {
  relationsRead: number;   // legacy relations with a description and an origin or a source
  originsSet: number;      // edges that gained their origin
  sourcesSet: number;      // edges that gained their source
  sourceMemoryAbsent: number; // relations whose source memory is not in engine.db, so no source can be set
  endWithoutKind: number;  // an end is an entity type with no subject kind (concept, location …): never in the graph
  selfLoop: number;        // both ends are one subject here
  endNotFound: number;     // an end has no subject here, or its name binds to more than one: skipped, nothing created
  endNotFoundIds: string[]; // the first 20 of those, legacy relation ids
}

/** How many relation ids {@link EdgeProvenanceCounts.endNotFoundIds} lists. */
const UNRESOLVED_IDS_SHOWN = 20;

/** How a legacy entity resolves for the edge-only repair. */
type Lookup = { subjectId: string } | { none: 'kind' | 'not-found' };

export class SubjectGraphBackfill {
  private readonly subjects: SubjectStore;
  private readonly relationships: RelationshipStore;
  private readonly memoryGraph: MemoryGraphStore;

  constructor(
    private readonly engineDb: EngineDb,
    private readonly memoryDb: AgentMemoryDb,
  ) {
    this.subjects = new SubjectStore(engineDb);
    this.relationships = new RelationshipStore(engineDb);
    this.memoryGraph = new MemoryGraphStore(engineDb);
  }

  /**
   * Run the entity + relation re-map. Atomic: the whole pass is ONE engine.db
   * transaction, so a mid-run failure leaves engine.db untouched (the cutover's
   * cold snapshot is the outer safety net; this is the inner one). Returns the
   * mapped/dropped counts the equivalence proof asserts against.
   */
  run(opts?: { pageSize?: number | undefined; includeMemories?: boolean | undefined }): BackfillCounts {
    const pageSize = Math.max(1, opts?.pageSize ?? 500);
    const counts: BackfillCounts = {
      entitiesMapped: 0, entitiesDropped: 0, relationsMapped: 0, relationsDropped: 0,
      memoriesMapped: 0, memoriesSubjectless: 0, supersedesMapped: 0,
    };
    // legacy entity id → subject id (many-to-one: exact-name dupes collapse via findOrCreate).
    const entityToSubject = new Map<string, string>();
    // subject id → its kind, for the memory pass's primary-subject pick (person/org-first).
    const subjectKind = new Map<string, string>();

    this.engineDb.getDb().transaction(() => {
      // Pass 1 — entities → subjects. listAllEntities (NOT listEntities, which
      // clamps to 200 + sorts by mention_count) so no entity past the first page
      // is dropped and pagination is stable + sort-free.
      for (let offset = 0; ; offset += pageSize) {
        const batch = this.memoryDb.listAllEntities({ limit: pageSize, offset });
        for (const e of batch) {
          const subjectId = this._mapEntity(e);
          if (subjectId === null) { counts.entitiesDropped++; continue; }
          entityToSubject.set(e.id, subjectId);
          // Same kind _mapEntity used (subjectId != null ⟹ a mappable kind).
          const kind = entityTypeToSubjectKind(e.entity_type);
          if (kind) subjectKind.set(subjectId, kind);
          counts.entitiesMapped++;
        }
        if (batch.length < pageSize) break;
      }

      // Pass 2 — relations → subject↔subject edges (re-pointed via the pass-1 map).
      // An edge that existed before this run (the mirror's, with its source, or a CRM
      // edge) is not re-asserted: pass 2 carries no source (pass 4 may add it), and a re-assert would
      // strip one or overwrite a description it did not write. It only gains an origin
      // when it has no source and holds this row's description (see below). Edges this run
      // created take its further rows of the same triple, keeping the last filled description.
      const preexisting = new Map<string, boolean>();
      for (let offset = 0; ; offset += pageSize) {
        const batch = this.memoryDb.listAllRelations({ limit: pageSize, offset });
        for (const r of batch) {
          const from = entityToSubject.get(r.from_entity_id);
          const to = entityToSubject.get(r.to_entity_id);
          // Skip an edge whose endpoint dropped to a non-subject kind or is unmapped,
          // and any self-loop (two surface forms of one subject collapsed to one node).
          if (!from || !to || from === to) { counts.relationsDropped++; continue; }
          // source_memory_id is not carried in THIS pass: relationships.source_memory_id
          // is a REAL FK to engine.db `memories`. Even with the S5a memory pass on, an edge
          // created in pass 2 predates its memory stub (pass 3), so edge provenance is not
          // re-established (that would need a legacy-relation → engine-relationship id map
          // pass 2 does not keep). The memory STUBS themselves land in pass 3; pass 4 then sets
          // the source where its stub exists (memory pass only).
          // The ORIGIN is carried: `origin_memory_id` has no foreign key, and it names the memory
          // whose text the description is, so a hard deletion of that memory reaches the edge.
          const origin = r.origin_memory_id ?? r.source_memory_id ?? null;
          const key = `${from}\u0000${r.relation_type}\u0000${to}`;
          let before = preexisting.get(key);
          if (before === undefined) {
            before = this.relationships.hasEdge(from, r.relation_type, to);
            preexisting.set(key, before);
          }
          if (!before) {
            this.relationships.createRelationship({
              fromSubjectId: from,
              toSubjectId: to,
              kind: r.relation_type,
              description: r.description,
              confidence: r.confidence,
            });
          }
          // After the write, and for an edge that existed before too: an edge without a source
          // that holds exactly this row's description takes this row's origin, if it has none.
          // That also repairs an edge an earlier run of this backfill wrote without an origin.
          if (origin !== null) {
            this.relationships.setOriginOfSourcelessEdge(from, r.relation_type, to, r.description, origin);
          }
          counts.relationsMapped++;
        }
        if (batch.length < pageSize) break;
      }

      // Pass 3 — memory statements (opt-in). Shares this transaction + the pass-1
      // map so a memory links to the exact subjects its mentions resolved to.
      if (opts?.includeMemories) {
        this._backfillMemories(pageSize, entityToSubject, subjectKind, counts);
        // Pass 4 — the legacy SOURCE onto the edges pass 2 wrote or found, now that the memory
        // stubs it references exist (the column is a foreign key). With it an edge holds both
        // ids the legacy relation holds: the memory carrying the fact today (source, moved to a
        // successor by a consolidation) and the one whose text it came from (origin, never moved),
        // so a hard deletion of either reaches it, and a retired source hides it, as in legacy.
        this._carrySources(pageSize, entityToSubject);
      }
    })();

    return counts;
  }

  /**
   * The edge-only repair: give edges that already exist the origin and the source of
   * their legacy relation, and write nothing else. A full {@link run} on an instance whose graph has
   * lived on since its first backfill does much more: pass 1 creates a subject for every legacy
   * entity the graph lacks, pass 3 links every memory again and rebuilds the co-occurrences (seen on
   * a real-shaped graph). Here a subject is only looked up (`resolveForCreate`,
   * the deterministic engagement id), and only where the full run could not end up elsewhere: see
   * {@link _lookUpEntities}. A relation with an end that resolves to no subject is counted, its id
   * listed, and skipped; no subject, link, memory, co-occurrence, alias or edge is created. The
   * writes are the two guarded updates pass 2 and pass 4 make, in their order: an origin only on a
   * sourceless edge without one that holds exactly the relation's non-empty description, then a
   * source only where that memory exists and the edge holds the row's origin. One transaction.
   */
  repairEdgeProvenance(opts?: { pageSize?: number | undefined }): EdgeProvenanceCounts {
    const pageSize = Math.max(1, opts?.pageSize ?? 500);
    const counts: EdgeProvenanceCounts = {
      relationsRead: 0, originsSet: 0, sourcesSet: 0, sourceMemoryAbsent: 0,
      endWithoutKind: 0, selfLoop: 0, endNotFound: 0, endNotFoundIds: [],
    };
    const memoryHere = this.engineDb.getDb().prepare('SELECT 1 FROM memories WHERE id = ?');

    this.engineDb.getDb().transaction(() => {
      const entities: EntityRow[] = [];
      for (let offset = 0; ; offset += pageSize) {
        const batch = this.memoryDb.listAllEntities({ limit: pageSize, offset });
        entities.push(...batch);
        if (batch.length < pageSize) break;
      }
      const lookup = this._lookUpEntities(entities);
      const notFound: Lookup = { none: 'not-found' };
      /** Both ends, or why not. An entity id the legacy store does not list counts as not found. */
      const ends = (r: { from_entity_id: string; to_entity_id: string }): [string, string] | 'kind' | 'self' | 'not-found' => {
        const from = lookup.get(r.from_entity_id) ?? notFound;
        const to = lookup.get(r.to_entity_id) ?? notFound;
        if (!('subjectId' in from) || !('subjectId' in to)) {
          return ('none' in from && from.none === 'kind') || ('none' in to && to.none === 'kind') ? 'kind' : 'not-found';
        }
        return from.subjectId === to.subjectId ? 'self' : [from.subjectId, to.subjectId];
      };

      // Origins first, over every row, as pass 2 does; then sources, as pass 4 does.
      for (let offset = 0; ; offset += pageSize) {
        const batch = this.memoryDb.listAllRelations({ limit: pageSize, offset });
        for (const r of batch) {
          const origin = r.origin_memory_id ?? r.source_memory_id ?? null;
          if (origin === null || r.description === '') continue;
          counts.relationsRead++;
          const pair = ends(r);
          if (pair === 'kind') { counts.endWithoutKind++; continue; }
          if (pair === 'self') { counts.selfLoop++; continue; }
          if (pair === 'not-found') {
            counts.endNotFound++;
            if (counts.endNotFoundIds.length < UNRESOLVED_IDS_SHOWN) counts.endNotFoundIds.push(r.id);
            continue;
          }
          if (this.relationships.setOriginOfSourcelessEdge(pair[0], r.relation_type, pair[1], r.description, origin)) counts.originsSet++;
        }
        if (batch.length < pageSize) break;
      }
      for (let offset = 0; ; offset += pageSize) {
        const batch = this.memoryDb.listAllRelations({ limit: pageSize, offset });
        for (const r of batch) {
          if (r.source_memory_id === null || r.description === '') continue;
          const pair = ends(r);
          if (!Array.isArray(pair)) continue;
          if (memoryHere.get(r.source_memory_id) === undefined) { counts.sourceMemoryAbsent++; continue; }
          const origin = r.origin_memory_id ?? r.source_memory_id;
          if (this.relationships.setSourceOfSourcelessEdge(pair[0], r.relation_type, pair[1], r.description, r.source_memory_id, origin)) counts.sourcesSet++;
        }
        if (batch.length < pageSize) break;
      }
    })();

    return counts;
  }

  /**
   * The subject each legacy entity maps to, where it exists: {@link _mapEntity} without its writes.
   * No subject is created and no alias folded in; an ambiguous name maps to nothing.
   *
   * One place where the read alone could bind where the full run would not: pass 1 folds every
   * entity's legacy aliases into its subject, so a later entity whose NAME is one of those aliases
   * meets them, and may then find the name ambiguous or bound to that other subject. So a name that
   * is also a legacy alias of another entity of the same kind, which resolves to a different
   * subject or to none, maps to nothing here: the relation is skipped rather than bound to a
   * subject the full run might not choose. The opposite gap (a name the full run reaches only
   * through such an alias) is skipped too, which errs the same way.
   */
  private _lookUpEntities(entities: readonly EntityRow[]): Map<string, Lookup> {
    const byName = new Map<string, Lookup>();
    for (const e of entities) byName.set(e.id, this._lookUpEntity(e));
    // kind + lower-cased alias → the lookups of the entities that carry it
    const aliasOwners = new Map<string, Lookup[]>();
    for (const e of entities) {
      const kind = entityTypeToSubjectKind(e.entity_type);
      if (!kind) continue;
      for (const a of this._parseAliases(e.aliases)) {
        const key = `${kind}\u0000${a.toLowerCase()}`;
        const list = aliasOwners.get(key) ?? [];
        list.push(byName.get(e.id)!);
        aliasOwners.set(key, list);
      }
    }
    const out = new Map<string, Lookup>();
    for (const e of entities) {
      const own = byName.get(e.id)!;
      const kind = entityTypeToSubjectKind(e.entity_type);
      if ('subjectId' in own && kind) {
        const others = aliasOwners.get(`${kind}\u0000${e.canonical_name.toLowerCase()}`) ?? [];
        if (others.some(o => !('subjectId' in o) || o.subjectId !== own.subjectId)) {
          out.set(e.id, { none: 'not-found' });
          continue;
        }
      }
      out.set(e.id, own);
    }
    return out;
  }

  /** One entity by its name: the read half of {@link _mapEntity}. */
  private _lookUpEntity(e: EntityRow): Lookup {
    const kind = entityTypeToSubjectKind(e.entity_type);
    if (!kind) return { none: 'kind' };
    if (kind === 'engagement') {
      const id = ENGAGEMENT_ID_PREFIX + e.id;
      return this.subjects.getSubject(id) ? { subjectId: id } : { none: 'not-found' };
    }
    const r = this.subjects.resolveForCreate({ kind, name: e.canonical_name });
    return !r.ambiguous && r.row ? { subjectId: r.row.id } : { none: 'not-found' };
  }

  /**
   * Pass 4 — set each backfilled edge's source to its legacy relation's source, where that memory
   * now exists in engine.db. Only an edge with no source that holds exactly the relation's
   * (non-empty) description and its origin is touched, so an edge a memory or the CRM wrote keeps
   * its own, and of several rows on one triple only the one pass 2 left the edge with counts.
   */
  private _carrySources(pageSize: number, entityToSubject: Map<string, string>): void {
    for (let offset = 0; ; offset += pageSize) {
      const batch = this.memoryDb.listAllRelations({ limit: pageSize, offset });
      for (const r of batch) {
        if (r.source_memory_id === null) continue;
        const from = entityToSubject.get(r.from_entity_id);
        const to = entityToSubject.get(r.to_entity_id);
        if (!from || !to || from === to) continue;
        const origin = r.origin_memory_id ?? r.source_memory_id;
        this.relationships.setSourceOfSourcelessEdge(from, r.relation_type, to, r.description, r.source_memory_id, origin);
      }
      if (batch.length < pageSize) break;
    }
  }

  /**
   * Pass 3 — replay legacy `memories` into engine.db, carrying the embedding BLOB +
   * lifecycle (is_active/superseded_by/confidence) byte-for-byte, link each memory
   * to the subjects it mentions, replay the supersedes provenance, and rebuild the
   * derived co-occurrence counts. Runs INSIDE {@link run}'s transaction (the caller
   * gates it on `includeMemories`) so it can reuse the pass-1 `entityToSubject` map.
   */
  private _backfillMemories(
    pageSize: number,
    entityToSubject: Map<string, string>,
    subjectKind: Map<string, string>,
    counts: BackfillCounts,
  ): void {
    // Index mentions by memory id (memory → mentioned legacy entity ids) so the
    // per-memory subject resolve is a map lookup, not an N+1 query.
    const mentionsByMemory = new Map<string, string[]>();
    for (let offset = 0; ; offset += pageSize) {
      const batch = this.memoryDb.listAllMentions({ limit: pageSize, offset });
      for (const m of batch) {
        const arr = mentionsByMemory.get(m.memory_id);
        if (arr) arr.push(m.entity_id);
        else mentionsByMemory.set(m.memory_id, [m.entity_id]);
      }
      if (batch.length < pageSize) break;
    }

    // Replay each memory statement into the engine.db stub + its subject links. A
    // memory that resolves NO subject is STILL stored (subject_id is nullable) — the
    // S5a mirror-harden lets a subject-less memory participate in vector recall.
    for (let offset = 0; ; offset += pageSize) {
      const batch = this.memoryDb.listAllMemories({ limit: pageSize, offset });
      for (const mem of batch) {
        const entityIds = mentionsByMemory.get(mem.id) ?? [];
        const subjectIds = [...new Set(
          entityIds.map(eid => entityToSubject.get(eid)).filter((s): s is string => s !== undefined),
        )];
        this.memoryGraph.upsertStub({
          id: mem.id,
          text: mem.text,
          namespace: mem.namespace,
          scopeType: mem.scope_type,
          scopeId: mem.scope_id,
          subjectId: this._pickPrimarySubject(subjectIds, subjectKind),
          sourceRunId: mem.source_run_id,
          sourceType: mem.source_type,
          sourceToolName: mem.source_tool_name,
          // v8 Wave 1 evidence — carried byte-for-byte from legacy so a re-backfill (or a
          // fresh engine.db recreate) keeps the stub's evidence in sync. Historical rows are
          // channel-NULL / untrusted-0 (the v6 defaults) and keep their stamped source_type.
          sourceChannel: mem.source_channel,
          sourceUntrusted: mem.source_untrusted === 1,
          embeddingModel: mem.embedding_model,
          provider: mem.provider,
          embedding: mem.embedding,      // Buffer|null → carried byte-for-byte (no re-embed)
          isActive: mem.is_active,
          supersededBy: mem.superseded_by,
          confidence: mem.confidence,
          // S5b recall-parity: carry the TRUE creation time + confirmation count so
          // recall time-decay + confirm-boost match legacy. Without these the backfill
          // would reset every historical memory to backfill-time with zero confirms,
          // re-ranking recall the moment the read flag flips.
          createdAt: mem.created_at,
          confirmationCount: mem.confirmation_count,
        });
        if (subjectIds.length > 0) this.memoryGraph.linkSubjects(mem.id, subjectIds);
        counts.memoriesMapped++;
        if (subjectIds.length === 0) counts.memoriesSubjectless++;
      }
      if (batch.length < pageSize) break;
    }

    // Supersession provenance — replayed AFTER every stub exists so both FK
    // endpoints resolve. Count only edges actually inserted (recordSupersedes
    // returns 0 when a GC'd endpoint is missing), matching the "…Mapped = applied,
    // not merely processed" meaning of the entity/relation counters above.
    for (const s of this.memoryDb.listAllSupersedes()) {
      if (this.memoryGraph.recordSupersedes(s.new_memory_id, s.old_memory_id, s.reason) > 0) {
        counts.supersedesMapped++;
      }
    }

    // subject_cooccurrences is a DERIVED materialization — rebuild it deterministically
    // from the freshly-linked memory_subjects so a re-run never doubles the counts.
    this.memoryGraph.rebuildCooccurrences();
  }

  /**
   * Pick a memory's primary subject with the live mirror's POLICY
   * (`_mirrorToSubjectGraph`): the first person/organization the memory concerns,
   * else the first resolved subject of any kind; null when it resolved none. The
   * "first" here is the stable mention scan order (by memory_id, entity_id), NOT the
   * mirror's extraction order — so for a memory with 2+ co-equal person/org subjects
   * the resolved primary can differ from what the live mirror chose. That only moves
   * the denormalized `memories.subject_id` pointer (the `memory_subjects` links are
   * identical either way); the pick is deterministic per store, so a re-run is
   * idempotent.
   */
  private _pickPrimarySubject(subjectIds: string[], subjectKind: Map<string, string>): string | null {
    let first: string | null = null;
    for (const sid of subjectIds) {
      if (first === null) first = sid;
      const kind = subjectKind.get(sid);
      if (kind === 'person' || kind === 'organization') return sid;
    }
    return first;
  }

  /**
   * Map one legacy entity to a subject id, or null when its type has no subject
   * kind (concept/location/collection/unknown — the D10 bounded drop). Dedup kinds
   * go through `findOrCreate` (name-dedup, re-run convergent); `engagement` is the
   * lone always-insert kind, so it gets a deterministic id keyed on the legacy id
   * with a pre-check — re-running reuses it rather than minting a duplicate.
   */
  private _mapEntity(e: EntityRow): string | null {
    const kind = entityTypeToSubjectKind(e.entity_type);
    if (!kind) return null;
    const aliases = this._parseAliases(e.aliases);
    if (kind === 'engagement') {
      const id = ENGAGEMENT_ID_PREFIX + e.id;
      if (!this.subjects.getSubject(id)) {
        this.subjects.createSubject({ id, kind, name: e.canonical_name, aliases });
      }
      return id;
    }
    // Backfill mirrors history into the graph; an unidentifying name gets no row rather
    // than an invented one. Returning null skips this entity's edge, exactly as the live
    // mirror does, so a re-run after the names are disambiguated picks it up.
    const r = this.subjects.findOrCreate({ kind, name: e.canonical_name, aliases });
    return r.ambiguous ? null : r.id;
  }

  private _parseAliases(raw: string): string[] {
    try {
      const parsed: unknown = JSON.parse(raw || '[]');
      return Array.isArray(parsed) ? parsed.filter((a): a is string => typeof a === 'string') : [];
    } catch {
      return [];
    }
  }
}
