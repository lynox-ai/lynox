import type Anthropic from '@anthropic-ai/sdk';
import { lockedTierSlots } from './config.js';
import type {
  IKnowledgeLayer,
  MemoryNamespace,
  MemoryScopeRef,
  EntityRecord,
  RelationRecord,
  ContradictionInfo,
  KnowledgeStoreResult,
  KnowledgeCreatedCounts,
  KnowledgeRetrievalResult,
  KnowledgeGraphStats,
  KnowledgeGcResult,
  MetricWindow,
  MetricRecord,
  ProvenanceKind,
  EntityType,
} from '../types/index.js';
import { AgentMemoryDb } from './agent-memory-db.js';
import { processErrorText } from './error-egress.js';
import type { MemoryRow, RelationRow, ScoredMemoryRow } from './agent-memory-db.js';
import type { EmbeddingProvider } from './embedding.js';
import { embedToBlob } from './embedding.js';
import { EntityResolver, toEntityRecord } from './entity-resolver.js';
import { RetrievalEngine } from './retrieval-engine.js';
import type { RetrievalOptions } from './retrieval-engine.js';
import { extractEntities, shouldUseLLMExtraction } from './entity-extractor.js';
import { extractEntitiesV2, shouldExtractV2 } from './entity-extractor-v2.js';
import { fireBeforeRunGate, reportMeteredCost, type HookHost } from './metered-request.js';
import { detectContradictions, hasHeuristicContradiction, subjectsDisagree, properNounTokens, subjectTokensDisagree } from './contradiction-detector.js';
import type { DataStore } from './data-store.js';
import { KpiEngine } from './kpi-engine.js';
import type { RunHistory } from './run-history.js';
import type { EngineDb } from './engine-db.js';
import { UndecryptableTextError } from './engine-db.js';
import { SubjectStore, entityTypeToSubjectKind, subjectKindToEntityType, ENTITY_MAPPABLE_SUBJECT_KINDS, isAmbiguousResolution, makeSubjectExternalRefs } from './subject-store.js';
import type { SubjectListRow, SubjectRow, SubjectExternalRefs } from './subject-store.js';
import { RelationshipStore } from './relationship-store.js';
import type { RelationshipRow } from './relationship-store.js';
import { MemoryGraphStore } from './memory-graph-store.js';
import type { TierDivergenceReport } from './memory-graph-store.js';
import { ThreadStore } from './thread-store.js';
import { channels } from './observability.js';
import { deriveProvenanceTier, provenanceRank, canSupersede } from './provenance.js';
import { appendMemoryWriteLog } from './memory-write-log.js';
import { appendMemoryWriteDecisionLog, type WriteDecision } from './memory-write-decision-log.js';

/** Dedup threshold: skip store if a memory with cosine > this exists. */
const DEDUP_THRESHOLD = 0.95;

/**
 * Rollback sentinel for {@link KnowledgeLayer._raiseTier}. A better-sqlite3 transaction can
 * only be aborted by throwing, and a tier-raise whose retire is refused must abort WHOLE (see
 * `_raiseTier`) — so the refusal throws this and `_raiseTier` catches it. A unique object
 * rather than an `Error` subclass: it is never reported, never matched by message, and must
 * be impossible to confuse with a real failure escaping the transaction body.
 */
const TIER_RAISE_REFUSED = Symbol('tier-raise-refused');

/**
 * One tier disagreement a supersession mirror observed — {@link TierDivergenceReport} plus the
 * row it concerns. Collected DURING the mirror transaction and emitted after it returns, for
 * the reason the legacy backstop's refusals are: the sink is a fire-and-forget async append, so
 * emitting inline would record a divergence for a transaction that can still roll back (both
 * mirrors catch and swallow their own failures) and re-record it on the retry.
 */
interface MirrorTierDivergence extends TierDivergenceReport {
  readonly existingId: string;
}

/** Nothing created: the count of a write that stored nothing new. */
function noneCreated(): KnowledgeCreatedCounts {
  return { entities: 0, relations: 0, subjects: 0 };
}

/**
 * `made` added into `into`. Called only once the transaction that made them has committed: a
 * count taken inside it would outlive a rollback (both mirrors catch and swallow their own
 * failures), the same reason the divergences above are emitted after it returns.
 */
function addCreated(into: KnowledgeCreatedCounts, made: Partial<KnowledgeCreatedCounts>): void {
  into.entities += made.entities ?? 0;
  into.relations += made.relations ?? 0;
  into.subjects += made.subjects ?? 0;
}

/** The `metrics` row name for an entity extraction refused only because a run held the balance. */
export const KG_EXTRACTION_REFUSED_METRIC = 'kg_extraction_refused_within_balance';

/**
 * Unified Knowledge Layer — the primary API for storing and retrieving knowledge.
 *
 * Integrates: AgentMemoryDb (SQLite) + EntityResolver + RetrievalEngine +
 * ContradictionDetector + KpiEngine + RunHistory (for insights).
 */
/**
 * How many relations of one entity the data export reads, newest first. An entity that returns
 * this many may hold more, so the export marks its graph block as possibly incomplete.
 */
export const EXPORT_RELATIONS_PER_ENTITY = 50;

export class KnowledgeLayer implements IKnowledgeLayer {
  private readonly db: AgentMemoryDb;
  private readonly embeddingProvider: EmbeddingProvider;
  private readonly entityResolver: EntityResolver;
  private readonly retrievalEngine: RetrievalEngine;
  private anthropicClient: Anthropic | undefined;
  private readonly kpiEngine: KpiEngine | null;
  private readonly runHistory: RunHistory | null;
  /** Tool-call extractor (Haiku + strict schema). Default since v1.3.4; opt-out via LYNOX_KG_EXTRACTOR=v1. */
  private readonly useV2Extractor: boolean;
  /**
   * Foundation Rework v2 (S1b): when `subjectGraphEnabled`, each stored memory's
   * extraction is additively mirrored into the engine.db subject-graph via these
   * stores. Null when no engine.db was provided (older callers / tests). The
   * legacy agent-memory.db writes above stay authoritative regardless.
   */
  private readonly subjectGraphEnabled: boolean;
  /**
   * Foundation Rework v2 (S5b): when `memoryGraphReads` AND `subjectGraphEnabled`,
   * memory RECALL reads (vector + graph-expand via RetrievalEngine, and the no-query
   * `listRecentActive`) re-point onto engine.db `memories`. Co-gated: the store is
   * only populated when the mirror is on + the s5-backfill ran. Dual-write stays
   * legacy through S5b'; a failed engine.db read falls back to legacy per-read.
   */
  private readonly memoryGraphReads: boolean;
  /**
   * The effective read-cutover co-gate (`memoryGraphReads && subjectGraphEnabled`),
   * resolved once. When true the engine.db store is the populated authoritative
   * recall source, so the WRITE-path dedup + contradiction scan (S5b'-a) consults it
   * too — keeping a store()'s confirm-vs-create / supersede decision consistent with
   * what RECALL surfaces. False → both stay on legacy. Also gates `setMemoryGraphReads`.
   */
  private readonly memoryReadsActive: boolean;
  /**
   * Memory Foundation Wave 0 — the self-reinforcement emergency stop. When true,
   * every confirmation-count WRITE this layer owns is suppressed: the auto-confirm
   * feedback loop ({@link feedbackOnRetrieval}), the write-time dedup confirm
   * ({@link store}), and consolidation's confirmation transfer
   * ({@link consolidateMemories}). The read-side halves (dropping confMult and the
   * rendered `confidence=`) live on the RetrievalEngine, which is constructed with
   * the same flag. Default false (legacy path); flipped per-tenant.
   */
  private readonly memoryScoringV2: boolean;
  /** Wave 1.3b: gate the write-side tier telemetry on the SAME measurement flag as the
   *  retrieval shadow log (one flag, one retention story). Default off. */
  private readonly retrievalShadowLog: boolean;
  /**
   * Memory Foundation Wave 2 — the write-trust gate ENFORCEMENT flag. When true, a
   * strictly-lower-trust write can no longer retire a higher-trust fact (P1a: a
   * contradiction `superseded → coexist` demotion + consolidation keeper is tier-first +
   * both retire primitives backstop-refuse), and a higher-trust re-assert of a near-dup
   * RAISES the stored fact via supersede-not-mutate (P1b). Default false → the write path
   * is byte-identical. The would-be DECISION is measured independently under
   * {@link retrievalShadowLog} (shadow-first: measure before enforcing).
   */
  private readonly memoryWriteTrustGate: boolean;
  private readonly subjectStore: SubjectStore | null;
  private readonly relationshipStore: RelationshipStore | null;
  private readonly memoryGraphStore: MemoryGraphStore | null;
  private readonly engineDb: EngineDb | null;
  /**
   * Managed gate+debit host for the pool-key KG-extraction call. Set by the
   * engine after construction (the engine isn't available at construction time).
   * Null on self-host / tests → extraction is undebited and only the instance's
   * own daily and monthly spending caps admit it. When set on a managed instance, extraction clears the same
   * onBeforeRun credit gate as a chat run (so an exhausted tenant is blocked on
   * every ingest-triggered extraction path) and reports its cost via onAfterRun.
   */
  private meteredHost: HookHost | null = null;
  /**
   * Foundation Rework v2 — Context-Hierarchy Scoping (Slice B). Lazily-built
   * ThreadStore over the SAME history.db handle `this.runHistory` wraps (where the
   * live `threads.primary_subject_id` anchor lives — engine.db's threads spine is
   * empty pre-S2). Built only on first anchor read (i.e. only under the flag), so a
   * flag-off KnowledgeLayer and mock-runHistory tests never touch `getDb()`.
   * `undefined` = not yet attempted; `null` = unavailable (no runHistory / build failed).
   */
  private _anchorThreadStore: ThreadStore | null | undefined;
  /**
   * The datastore.db half of the orphan-subject reference oracle. Set by
   * {@link setRecordStore} from `Engine._initCoreTools()` the moment the DataStore exists
   * (before the HTTP surface serves) — deliberately NOT from `_initKnowledge()`, which runs
   * BEFORE the DataStore is constructed, so anything guarded on it there can never fire.
   * `null` means the oracle cannot answer and the reap skips.
   */
  private _recordStore: DataStore | null = null;
  /** One stderr line per layer instance when the reap has to skip, not one per erase. */
  private _reapSkipWarned = false;
  /** Same, for a cross-DB probe that throws (answers "referenced" while it fails). */
  private _oracleFailWarned = false;

  constructor(
    dbPath: string,
    embeddingProvider: EmbeddingProvider,
    anthropicClient?: Anthropic | undefined,
    runHistory?: RunHistory | undefined,
    engineDb?: EngineDb | undefined,
    subjectGraphEnabled?: boolean | undefined,
    memoryGraphReads?: boolean | undefined,
    memoryScoringV2?: boolean | undefined,
    retrievalShadowLog?: boolean | undefined,
    memoryWriteTrustGate?: boolean | undefined,
  ) {
    this.db = new AgentMemoryDb(dbPath);
    this.db.setEmbeddingDimensions(embeddingProvider.dimensions);
    this.embeddingProvider = embeddingProvider;
    this.entityResolver = new EntityResolver(this.db, embeddingProvider);
    this.memoryScoringV2 = memoryScoringV2 ?? false;
    this.retrievalShadowLog = retrievalShadowLog ?? false;
    this.memoryWriteTrustGate = memoryWriteTrustGate ?? false;
    this.retrievalEngine = new RetrievalEngine(
      this.db, embeddingProvider, this.entityResolver, anthropicClient, runHistory,
      this.memoryScoringV2, retrievalShadowLog ?? false, this.memoryWriteTrustGate,
    );
    this.anthropicClient = anthropicClient;
    this.runHistory = runHistory ?? null;
    this.kpiEngine = runHistory ? new KpiEngine(runHistory) : null;
    this.useV2Extractor = process.env['LYNOX_KG_EXTRACTOR'] !== 'v1';
    this.engineDb = engineDb ?? null;
    this.subjectGraphEnabled = subjectGraphEnabled ?? false;
    this.memoryGraphReads = memoryGraphReads ?? false;
    // The engine.db store is only populated (dual-write) when the mirror
    // (subject_graph_enabled) is on, so a memory_graph_reads flip without the mirror
    // would recall over an empty store — co-gate on BOTH. Resolved once for both the
    // read cutover (setMemoryGraphReads) and the S5b'-a write-path recall routing.
    this.memoryReadsActive = this.memoryGraphReads && this.subjectGraphEnabled && this.engineDb !== null;
    if (this.engineDb) {
      this.subjectStore = new SubjectStore(this.engineDb);
      this.relationshipStore = new RelationshipStore(this.engineDb);
      this.memoryGraphStore = new MemoryGraphStore(this.engineDb);
      // The orphan-subject reap rides INSIDE every engine.db memory delete
      // (erase / thread-purge / gc). Installed here because only this layer can see every
      // reference a subject may still have — engine.db, the history.db thread anchor and
      // the datastore.db cells — and it is fail-closed: with either cross-DB oracle
      // unavailable the reap skips (logged once) rather than guessing.
      this.memoryGraphStore.setOrphanSubjectReaper(candidates => this._reapOrphanSubjects(candidates));
      this.retrievalEngine.setMemoryGraphReads(
        this.memoryGraphStore, this.subjectStore, this.memoryReadsActive,
      );
    } else {
      this.subjectStore = null;
      this.relationshipStore = null;
      this.memoryGraphStore = null;
    }
  }

  /**
   * Replace the LLM client after a runtime provider switch. KG entity
   * extraction + HyDE retrieval both embed user content (mail, memory
   * text, customer data) in LLM prompts. Without this setter a UI
   * provider-switch leaves these calls hitting the old provider until
   * container restart — a GDPR / EU-residency leak.
   *
   * Also propagates to the RetrievalEngine which holds its own client
   * reference (for HyDE).
   */
  setAnthropicClient(client: Anthropic | undefined): void {
    this.anthropicClient = client;
    this.retrievalEngine.setAnthropicClient(client);
  }

  /**
   * Wire the managed gate+debit host so pool-key KG-extraction converges on the
   * same onBeforeRun gate + onAfterRun debit as chat/voice. No-op path when
   * unset (self-host / tests).
   */
  setMeteredHost(host: HookHost | null): void {
    this.meteredHost = host;
    // Also let the retrieval engine debit its own pool-key HyDE call.
    this.retrievalEngine.setMeteredHost(host);
  }

  // === Lifecycle ===

  async init(): Promise<void> {
    // Schema already created in AgentMemoryDb constructor (synchronous)
  }

  async close(): Promise<void> {
    this.db.close();
  }

  get isReady(): boolean { return true; }

  /** Access the underlying DB (advanced queries). */
  getDb(): AgentMemoryDb { return this.db; }

  /**
   * Hand the layer the live DataStore so the orphan reap can ask whether a
   * table row still links a subject. Called by the engine as soon as the DataStore exists;
   * until then (and forever on an engine without one) the reap stays fail-closed.
   */
  setRecordStore(store: DataStore): void {
    this._recordStore = store;
  }

  /**
   * Write-path memory recall (S5b'-a) — routes the store()-time dedup + contradiction
   * candidate scan to the SAME store the read cutover reads from. When
   * {@link memoryReadsActive}, engine.db `MemoryGraphStore.findSimilarRecall` (which
   * S5b re-pointed RECALL onto); else legacy `AgentMemoryDb.findSimilarMemories`.
   * Both return `ScoredMemoryRow` (decrypted text, `_similarity`) so the dedup /
   * contradiction logic is store-agnostic. The memory ROW itself stays dual-written
   * through S5b'-a (the legacy row anchors the still-legacy entity/mention FK); the
   * dual-write end + entity cutover is the FK-coupled S5b'-b bundle. Ids are parity
   * across the stores (the mirror shares the legacy id), so a candidate found on
   * engine.db is confirm/supersede-addressable on legacy unchanged.
   */
  private _dedupRecall(
    embedding: number[],
    topK: number,
    threshold: number,
    filters: {
      namespace?: string | undefined;
      scopeTypes?: string[] | undefined;
      scopeIds?: string[] | undefined;
      activeOnly?: boolean | undefined;
      exhaustive?: boolean | undefined;
    },
  ): ScoredMemoryRow[] {
    if (this.memoryReadsActive && this.memoryGraphStore) {
      return this.memoryGraphStore.findSimilarRecall(
        embedding, this.embeddingProvider.dimensions, topK, threshold, filters,
      );
    }
    return this.db.findSimilarMemories(embedding, topK, threshold, filters);
  }

  // === Store ===

  async store(
    text: string,
    namespace: MemoryNamespace,
    scope: MemoryScopeRef,
    options?: {
      sourceRunId?: string | undefined;
      sourceThreadId?: string | undefined;
      // Wave 1.3: the caller supplies EVIDENCE (the write channel + the untrusted
      // signal), never a tier. `store()` derives the tier here at the boundary (§3);
      // the old `sourceType` parameter — a live privilege-escalation surface — is gone.
      sourceChannel?: string | undefined;
      sourceUntrusted?: boolean | undefined;
      sourceToolName?: string | undefined;
      skipContradictionCheck?: boolean | undefined;
      reuseEmbedding?: number[] | undefined;
      /**
       * Asked after every await, before the writes that follow it: `true` drops the write.
       * The private-mode switch purges what carries a thread's id in the same synchronous
       * step that stores the flag, so a `true` here means that purge has already run. A write
       * whose embedding, contradiction check, gate or entity extraction was still out would
       * otherwise land after it — and a stub written after the legacy row was purged is one
       * no later purge reaches, because purges find stubs through the legacy ids. Each check
       * sits directly after the await it answers; the only await between a check and its writes
       * is `store`'s own on the extraction helper, which has already made its check and
       * returned.
       */
      cancelled?: (() => boolean) | undefined;
    },
  ): Promise<KnowledgeStoreResult> {
    const trimmedText = text.trim();
    if (trimmedText.length < 5) {
      return { memoryId: '', entities: [], relations: [], contradictions: [], stored: false, deduplicated: false, created: noneCreated() };
    }

    // Provenance is DERIVED from evidence at the store boundary and persisted alongside
    // its inputs, so the tier stays a re-derivable pure function (§3). `stubEvidence`
    // threads the derived tier + its evidence into the subject-graph writers below.
    const derivedTier = deriveProvenanceTier({
      sourceChannel: options?.sourceChannel,
      sourceUntrusted: options?.sourceUntrusted,
    });
    // §1.7: the model that produced this row's vector — there is no re-embed path, so a
    // silent embedding-default change would otherwise orphan row↔space identity.
    const embeddingModel = this.embeddingProvider.model ?? this.embeddingProvider.name;
    const stubEvidence = {
      sourceRunId: options?.sourceRunId,
      sourceType: derivedTier,
      sourceToolName: options?.sourceToolName,
      sourceChannel: options?.sourceChannel,
      sourceUntrusted: options?.sourceUntrusted,
      embeddingModel,
    };

    // 1. Embed the text
    const embedding = options?.reuseEmbedding ?? await this.embeddingProvider.embed(trimmedText);
    if (options?.cancelled?.()) {
      return { memoryId: '', entities: [], relations: [], contradictions: [], stored: false, deduplicated: false, created: noneCreated() };
    }

    // 2. Dedup check — but bypass dedup when contradiction signals are present.
    // Filter by `scopeIds:[scope.id]` so a `context:acme` memory cannot dedup
    // against a `context:beta` memory with similar text (cross-project bleed).
    // Routed through _dedupRecall (S5b'-a): consults engine.db when the read cutover
    // is active, so the dedup decision matches what recall surfaces.
    const similar = this._dedupRecall(embedding, 1, DEDUP_THRESHOLD, {
      namespace, scopeTypes: [scope.type], scopeIds: [scope.id], activeOnly: true,
      // Scan the whole scope, not just the newest 100 — else an older duplicate
      // past that window is missed and the fact is stored twice.
      exhaustive: true,
    });

    if (similar.length > 0) {
      const candidate = similar[0]!;
      // If the texts contain contradictory signals (different numbers, negation,
      // state change), this is an update — not a duplicate. Skip dedup and let
      // the contradiction detector handle it. Also skip when the two texts name
      // DIFFERENT subjects (`subjectsDisagree`): at 0.95 similarity a cross-project
      // near-twin ("Orion budget 30000" vs "Vega budget 30000") would otherwise be
      // silently absorbed as a confirmation of the wrong project's fact — the same
      // subject-blind data-loss class the supersede veto guards, at the dedup gate.
      if (!hasHeuristicContradiction(trimmedText, candidate.text) && !subjectsDisagree(trimmedText, candidate.text)) {
        // Memory Foundation Wave 2 (P1b — dedup tier-RAISE): a dedup hit whose incoming
        // write is STRICTLY higher-trust than the stored row should upgrade it to the
        // protected tier (a `ui` re-assert of an `agent_inferred` fact → `user_asserted`).
        // Done via SUPERSEDE-NOT-MUTATE (store the fresh higher-trust row + retire the old)
        // so the Wave-1 write-once-evidence invariant holds and the raise is reversible —
        // NOT by overwriting the stored row's evidence. Measured under the shadow flag
        // (would-be decision, blast-radius before the flip); enforced under the trust gate.
        const existingTier = candidate.source_type as ProvenanceKind;
        const wouldRaise = provenanceRank(derivedTier) > provenanceRank(existingTier);
        this._emitWriteDecision(wouldRaise ? 'tier-raise' : 'confirm', derivedTier, existingTier, candidate.id, namespace);

        if (this.memoryWriteTrustGate && wouldRaise) {
          const raisedId = this._raiseTier(candidate, trimmedText, namespace, scope, derivedTier, embeddingModel, embedding, options);
          if (raisedId !== null) {
            return { memoryId: raisedId, entities: [], relations: [], contradictions: [], stored: true, deduplicated: true, created: noneCreated() };
          }
          // `null` = the backstop refused the retire and the raise rolled back whole (see
          // `_raiseTier`). Return here rather than falling through to the no-op-confirm
          // below: a refusal is NOT the same event as `wouldRaise === false`. That branch
          // means "an equal-or-lower re-assert of a row we agree about"; this one means the
          // two stores DISAGREE about the row's tier and the authoritative one says this
          // write ranks strictly below it. Confirming would let a write the backstop just
          // judged unentitled to retire the row still raise that row's confidence (+0.05,
          // capped at 1.0) and confirmation_count on every repeat — in both stores, since
          // `_mirrorConfidence` follows. Recall ranking reads both, so that is a foothold
          // on what gets recalled, handed to the one write we decided not to trust. Nothing
          // happens instead, which is what a refusal should mean.
          return { memoryId: candidate.id, entities: [], relations: [], contradictions: [], stored: false, deduplicated: true, created: noneCreated() };
        }

        // Wave 0 (memory_scoring_v2): a dedup hit is a PLAIN no-op — no confirm.
        // The write-time confirm was a second feeder of the self-reinforcement loop
        // (PRD §2.2). No new row is stored either way; the existing fact stands
        // unchanged (its tier is untouched here — a same-or-lower re-assert stays a
        // plain no-op-confirm; only a strictly-higher re-assert raises, above).
        if (!this.memoryScoringV2) {
          this.db.confirmMemory(candidate.id);
          // S5b recall parity: mirror the confirmation onto the engine.db stub so its
          // confirmation_count/confidence don't go stale under the read cutover. Dual-
          // write gate (subject_graph_enabled), isolated — a mirror failure never
          // affects the authoritative legacy confirm above.
          this._mirrorConfidence(candidate.id, 'confirm');
        }
        return { memoryId: candidate.id, entities: [], relations: [], contradictions: [], stored: false, deduplicated: true, created: noneCreated() };
      }
      // Fall through to contradiction detection
    }

    // 3. Contradiction detection
    let contradictions: ContradictionInfo[] = [];
    if (!options?.skipContradictionCheck) {
      contradictions = await detectContradictions(
        trimmedText, namespace, scope,
        (emb, topK, thr, f) => this._dedupRecall(emb, topK, thr, f),
        this.embeddingProvider, embedding,
      );
      if (options?.cancelled?.()) {
        return { memoryId: '', entities: [], relations: [], contradictions: [], stored: false, deduplicated: false, created: noneCreated() };
      }
    }

    // 3b. Memory Foundation Wave 2 (P1a — trust-aware conflict, DECIDED AT SOURCE).
    // Finalize each `superseded` resolution against the write-trust order ONCE, here,
    // before ANY store consumes the array — so the legacy write AND every engine.db mirror
    // (which all key on the SAME by-reference `contradictions` array) act on one already-
    // demoted decision (the RF4 divergence trap: a DB-guard that refuses on one store while
    // a mirror fires on the pre-guard decision would leave the truth invisible under the
    // read cutover). A strictly-lower-trust write is demoted `superseded → coexist` so both
    // facts survive. Measured under the shadow flag; enforced under the trust gate.
    for (const c of contradictions) {
      if (c.resolution !== 'superseded' || c.existingSourceType === undefined) continue;
      const wouldBlock = !canSupersede(derivedTier, c.existingSourceType);
      this._emitWriteDecision(wouldBlock ? 'demote-coexist' : 'supersede', derivedTier, c.existingSourceType, c.existingMemoryId, namespace);
      if (this.memoryWriteTrustGate && wouldBlock) c.resolution = 'coexist';
    }

    // 4+5. Create memory + supersede contradicted (atomic transaction)
    // Refusals are COLLECTED here and reported after the transaction returns: the sink is a
    // fire-and-forget async append, so emitting inside would record a refusal for a write
    // that a later contradiction in the same loop could still roll back — and re-record it
    // on the retry, inflating the very rate this measurement exists to establish.
    const refusedIds: string[] = [];
    const memoryId = this.db.transaction(() => {
      const id = this.db.createMemory({
        text: trimmedText, namespace, scopeType: scope.type, scopeId: scope.id,
        sourceRunId: options?.sourceRunId, sourceThreadId: options?.sourceThreadId,
        sourceType: derivedTier, sourceToolName: options?.sourceToolName,
        sourceChannel: options?.sourceChannel, sourceUntrusted: options?.sourceUntrusted,
        embeddingModel,
        provider: this.embeddingProvider.name, embedding,
      });
      for (const c of contradictions) {
        if (c.resolution === 'superseded') {
          // Backstop (defense-in-depth): the demotion above already prevents a blocked
          // pair from reaching here; this refuses a direct trust-downgrade too. Gated →
          // flag off passes trustGate:false → byte-identical.
          //
          // Its answer is CONSULTED, not discarded. The demotion above and this backstop
          // do not read the existing row's tier from the same place — the demotion takes
          // `c.existingSourceType` from the recall row (engine.db under the S5b read
          // cutover, `_dedupRecall`), this looks it up in agent-memory.db — so the two can
          // disagree and the backstop is the one holding the authoritative tier. On refusal
          // the resolution is demoted here exactly as it would have been above: writing the
          // supersedes edge anyway would claim a retire that did not happen, and leaving
          // `resolution: 'superseded'` in the array would send both engine.db mirrors
          // (`_persist*`, keyed on this SAME by-reference array) on to `markSuperseded` the
          // old stub — the RF4 divergence trap the demotion comment above describes, one
          // level down: retired on engine.db, active on legacy, the truth invisible under
          // the read cutover.
          if (!this.db.supersedMemory(c.existingMemoryId, id, { trustGate: this.memoryWriteTrustGate })) {
            c.resolution = 'coexist';
            refusedIds.push(c.existingMemoryId);
            continue;
          }
          this.db.createSupersedes(id, c.existingMemoryId, 'contradiction');
        }
      }
      return id;
    });
    for (const refusedId of refusedIds) this._emitBackstopRefusal(derivedTier, refusedId, namespace);

    // Wave 1.3b: write-side tier telemetry — one JSONL line per STORED row (post-dedup),
    // gated on the measurement flag. Lets the write distribution be tracked over time
    // (does external_unverified spike? does tool_verified ever fire?) — a retrieval-only
    // shadow log cannot see a tier that is never written. Fire-and-forget, best-effort.
    if (this.retrievalShadowLog) {
      void appendMemoryWriteLog({
        ts: Date.now(),
        sourceChannel: options?.sourceChannel ?? null,
        sourceUntrusted: options?.sourceUntrusted === true,
        sourceType: derivedTier,
        namespace,
        embeddingModel: this.embeddingProvider.model ?? this.embeddingProvider.name,
      });
    }

    // 6. Extract entities and relations (async LLM call — outside transaction).
    // Admission for the extraction call: gate BEFORE the spend so a reached daily or
    // monthly spending cap (every instance) or an exhausted/stale managed tenant
    // blocks it (extraction is best-effort enrichment, safely skipped), debit AFTER
    // with the extractor's reported cost when a host is wired. The gate fires only
    // when the extraction would call a model; a text the extractor reads with its
    // free regex step alone is not gated and keeps its entities at the cap.
    //
    // The extraction SPEND is what the gate blocks — NOT the engine.db memory STUB.
    // The stub (subject-graph mirror / authoritative write) must land on every stored
    // memory so recall (which reads engine.db under the cutover) never loses it, even
    // for a blocked/exhausted tenant. So `extractionAllowed` gates only the extractor
    // call; the stub/subject persistence always runs.
    let resolvedEntities: EntityRecord[] = [];
    let resolvedRelations: RelationRecord[] = [];
    // What this write creates in the graph, for a derived write's outcome row (660a-3).
    const created = noneCreated();
    const extractGate = this._extractionCallsModel(trimmedText, namespace)
      ? await fireBeforeRunGate(this.meteredHost, 'fast')
      : null;
    // The legacy row above is committed. If the switch flipped during the gate, its purge
    // already removed that row (it runs synchronously with the flag write); writing the
    // stub now would leave one no purge can reach — purges find stubs through legacy ids.
    if (options?.cancelled?.()) return { memoryId: '', entities: [], relations: [], contradictions: [], stored: false, deduplicated: false, created: noneCreated() };
    const extractionAllowed = !extractGate || extractGate.blockedReason === null;
    if (extractGate?.refusedWithinBalance === true) this.noteExtractionRefusedWithinBalance(memoryId);

    // Slice B (Context-Hierarchy Scoping): if this memory's source thread is anchored
    // to a subject (project/client via set_thread_context), that anchor becomes the
    // memory's PRIMARY subject, overriding the person/org extraction heuristic below.
    // Resolved ONCE here and only under the flag (both subject-write branches are
    // flag-gated) — a flag-off tenant never reads the thread; unanchored → null → heuristic.
    const threadAnchorSubjectId = this.subjectGraphEnabled
      ? this._readThreadAnchor(options?.sourceThreadId)
      : null;

    let extracted: { resolvedEntities: EntityRecord[]; resolvedRelations: RelationRecord[]; costUsd?: number | undefined; cancelled?: true };
    if (this.memoryReadsActive && this.subjectStore && this.relationshipStore && this.memoryGraphStore) {
      // S5b'-b entity write-cutover: the extraction persists to the subject graph as the
      // AUTHORITATIVE entity store — the legacy entities/mentions/relations writes are
      // dropped (their only readers — graph-expand recall, listEntities — already read
      // engine.db under the flag). The legacy MEMORY row stays dual-written (created
      // above) as the rollback anchor for vector recall; it ends at the S5b'-d legacy
      // DROP. The stub always lands (even when the extractor is gated); createdAt carries
      // the legacy row's creation time so the stub time-decays correctly.
      const createdAt = this.db.getMemoryCreatedAt(memoryId);
      // §0.1 (mirror P0): under memoryReadsActive the engine.db stub written here is
      // the recall-AUTHORITATIVE row — recall reads engine.db primary, and the legacy
      // fallback (`retrieval-engine.ts`) fires only on a `throw`, never on a row that
      // was simply never mirrored. A silent failure = a store the fleet can never
      // recall. Preserve the legacy row (already committed above — no data loss; it
      // rides backup/export) and surface a HARD, monitorable parity-loss signal so the
      // Adapter-PR reconcile can repair engine.db. This is NOT the routine best-effort
      // mirror swallow (that is correct only while legacy is the read authority).
      let stubWritten = true;
      try {
        extracted = await this._extractAndPersistToSubjects(
          trimmedText, namespace, scope, memoryId, embedding, stubEvidence, contradictions, createdAt, extractionAllowed,
          threadAnchorSubjectId, created, options?.cancelled,
        );
      } catch (err: unknown) {
        this._reportMirrorParityLoss('store', memoryId, err);
        extracted = { resolvedEntities: [], resolvedRelations: [] };
        stubWritten = false;
      }
      // Read-back parity: even without a throw, the stub MUST be present in engine.db
      // (it always lands on a successful write, even when the extractor is gated). Its
      // absence is the exact silent-loss the old swallow hid. Only checked when the
      // write did not already report a loss above (no double signal for one memory),
      // and the read-back itself is tolerated — a getStub throw must NOT escape store()
      // and defeat the preserve-and-continue intent.
      if (stubWritten && !extracted.cancelled) {
        try {
          if (!this.memoryGraphStore.getStub(memoryId)) {
            this._reportMirrorParityLoss('store', memoryId, new Error('stub absent in engine.db after write'));
          }
        } catch (err: unknown) {
          this._reportMirrorParityLoss('store', memoryId, err);
        }
      }
    } else {
      // Pre-cutover (every current tenant): legacy persist is authoritative (gated), and
      // the engine.db mirror below is an additive dual-write that runs REGARDLESS of the
      // gate so a blocked store still lands its (subject-less) stub.
      resolvedEntities = [];
      resolvedRelations = [];
      let costUsd: number | undefined;
      if (extractionAllowed) {
        const legacy = this.useV2Extractor
          && this._modelClient()
          && shouldExtractV2(trimmedText, namespace)
          ? await this._extractAndPersistV2(trimmedText, scope, memoryId, created, options?.cancelled)
          : await this._extractAndPersistV1(trimmedText, namespace, scope, memoryId, created, options?.cancelled);
        resolvedEntities = legacy.resolvedEntities;
        resolvedRelations = legacy.resolvedRelations;
        costUsd = legacy.costUsd;
        if (legacy.cancelled) {
          if (extractGate && this.meteredHost && costUsd) reportMeteredCost(this.meteredHost, extractGate.runId, costUsd, 'fast');
          return { memoryId: '', entities: [], relations: [], contradictions: [], stored: false, deduplicated: false, created: noneCreated() };
        }
      }

      // 9. Foundation Rework v2 (S1b): additively mirror the extraction into the
      // engine.db subject-graph behind the flag. Fully isolated — the legacy writes
      // above are authoritative; a mirror failure is logged and swallowed so the
      // agent's memory/retrieval path is never affected.
      if (this.subjectGraphEnabled && this.subjectStore && this.relationshipStore && this.memoryGraphStore) {
        try {
          const createdAt = this.db.getMemoryCreatedAt(memoryId);
          this._mirrorToSubjectGraph(
            memoryId, trimmedText, namespace, scope, stubEvidence,
            resolvedEntities, resolvedRelations, contradictions, embedding, createdAt,
            threadAnchorSubjectId, created,
          );
        } catch (err: unknown) {
          process.stderr.write(
            `[lynox:subject-graph] mirror failed for ${memoryId}: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
      }
      extracted = { resolvedEntities, resolvedRelations, ...(costUsd === undefined ? {} : { costUsd }) };
    }
    resolvedEntities = extracted.resolvedEntities;
    resolvedRelations = extracted.resolvedRelations;
    if (extractGate && this.meteredHost && extracted.costUsd) {
      reportMeteredCost(this.meteredHost, extractGate.runId, extracted.costUsd, 'fast');
    }
    if (extracted.cancelled) return { memoryId: '', entities: [], relations: [], contradictions: [], stored: false, deduplicated: false, created: noneCreated() };

    // 10. Publish event
    if (channels.knowledgeGraph.hasSubscribers) {
      channels.knowledgeGraph.publish({
        event: 'memory_stored', memoryId, namespace,
        entityCount: resolvedEntities.length,
        relationCount: resolvedRelations.length,
        contradictionCount: contradictions.length,
      });
    }

    return {
      memoryId, entities: resolvedEntities, relations: resolvedRelations,
      contradictions, stored: true, deduplicated: false, created,
    };
  }

  /**
   * The client extraction calls a model with, or none for the regex path. None while a saved tier
   * holds a model this engine does not know (`assertNoLockedSlot`): extraction runs on the fast
   * tier, and nothing calls a model then. The memory route writes the text either way.
   */
  private _modelClient(): Anthropic | undefined {
    // A config that cannot be read counts as locked: no model call on a question nobody answered.
    try {
      return lockedTierSlots().length > 0 ? undefined : this.anthropicClient;
    } catch {
      return undefined;
    }
  }

  /**
   * Whether extracting entities from this text calls a model — the same tests the
   * extractors make (`shouldExtractV2`, `shouldUseLLMExtraction`). A text that fails
   * them is read by the free regex step only, so there is no spend to admit.
   * `v2Possible` is false where the caller only ever runs the V1 extractor.
   */
  private _extractionCallsModel(text: string, namespace: MemoryNamespace, v2Possible = true): boolean {
    if (!this._modelClient()) return false;
    if (v2Possible && this.useV2Extractor && shouldExtractV2(text, namespace)) return true;
    return shouldUseLLMExtraction(text, namespace, []);
  }

  /** V1 extraction path — regex + optional Haiku free-text JSON. */
  private async _extractAndPersistV1(
    trimmedText: string,
    namespace: MemoryNamespace,
    scope: MemoryScopeRef,
    memoryId: string,
    /** Counted into once the transaction has committed: entities and edges inserted. */
    created: KnowledgeCreatedCounts,
    cancelled?: (() => boolean) | undefined,
  ): Promise<{ resolvedEntities: EntityRecord[]; resolvedRelations: RelationRecord[]; costUsd?: number | undefined; cancelled?: true }> {
    const extraction = await extractEntities(trimmedText, namespace, this._modelClient());
    if (cancelled?.()) return { resolvedEntities: [], resolvedRelations: [], costUsd: extraction.costUsd, cancelled: true };

    const made = noneCreated();
    const persisted = this.db.transaction(() => {
      const entities: EntityRecord[] = [];
      const entityIdMap = new Map<string, string>();

      const entityNames = extraction.entities.map(e => e.name);
      const existingEntities = this.db.findEntitiesByNames(entityNames);
      const idsToIncrement: string[] = [];

      for (const ext of extraction.entities) {
        const row = existingEntities.get(ext.name.toLowerCase());
        let entity: EntityRecord | null = null;
        if (row) {
          idsToIncrement.push(row.id);
          entity = toEntityRecord(row);
        } else {
          const id = this.db.createEntity({
            canonicalName: ext.name, entityType: ext.type,
            aliases: [ext.name], scopeType: scope.type, scopeId: scope.id,
          });
          made.entities++;
          entity = {
            id, canonicalName: ext.name, entityType: ext.type, aliases: [ext.name],
            description: '', scopeType: scope.type, scopeId: scope.id,
            mentionCount: 1, firstSeenAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
          };
        }
        entities.push(entity);
        entityIdMap.set(ext.name.toLowerCase(), entity.id);
        this.db.createMention(memoryId, entity.id);
      }

      this.db.incrementEntityMentionsBatch(idsToIncrement);

      const relations: RelationRecord[] = [];
      for (const rel of extraction.relations) {
        const fromId = entityIdMap.get(rel.from.toLowerCase());
        const toId = entityIdMap.get(rel.to.toLowerCase());
        if (fromId && toId && fromId !== toId) {
          // A plain INSERT, never an upsert: every edge it writes is new.
          this.db.createRelation(fromId, toId, rel.relationType, rel.description, memoryId);
          made.relations++;
          relations.push({
            fromEntityId: fromId, toEntityId: toId,
            relationType: rel.relationType, description: rel.description,
            confidence: 1.0, sourceMemoryId: memoryId, createdAt: new Date().toISOString(),
          });
        }
      }

      this.db.updateCooccurrencesBatch([...entityIdMap.values()]);
      return { resolvedEntities: entities, resolvedRelations: relations };
    });
    addCreated(created, made);
    return { ...persisted, costUsd: extraction.costUsd };
  }

  /** V2 extraction path — Haiku + strict tool-call schema with aliases. */
  private async _extractAndPersistV2(
    trimmedText: string,
    scope: MemoryScopeRef,
    memoryId: string,
    /** Counted into once the transaction has committed: entities and edges inserted. */
    created: KnowledgeCreatedCounts,
    cancelled?: (() => boolean) | undefined,
  ): Promise<{ resolvedEntities: EntityRecord[]; resolvedRelations: RelationRecord[]; costUsd?: number | undefined; cancelled?: true }> {
    const extraction = await extractEntitiesV2(trimmedText, this._modelClient()!);
    if (cancelled?.()) return { resolvedEntities: [], resolvedRelations: [], costUsd: extraction.costUsd, cancelled: true };

    const made = noneCreated();
    const persisted = this.db.transaction(() => {
      const entities: EntityRecord[] = [];
      const entityIdMap = new Map<string, string>();

      const canonicalNames = extraction.entities.map(e => e.canonicalName);
      const existing = this.db.findEntitiesByNames(canonicalNames);
      const idsToIncrement: string[] = [];

      for (const ext of extraction.entities) {
        const row = existing.get(ext.canonicalName.toLowerCase());
        let entity: EntityRecord;
        if (row) {
          idsToIncrement.push(row.id);
          entity = toEntityRecord(row);
          // Register any new aliases seen in this chunk
          for (const alias of ext.aliases) this.db.addEntityAlias(row.id, alias);
        } else {
          const id = this.db.createEntity({
            canonicalName: ext.canonicalName, entityType: ext.type,
            aliases: [ext.canonicalName, ...ext.aliases],
            scopeType: scope.type, scopeId: scope.id,
          });
          made.entities++;
          entity = {
            id, canonicalName: ext.canonicalName, entityType: ext.type,
            aliases: [ext.canonicalName, ...ext.aliases],
            description: '', scopeType: scope.type, scopeId: scope.id,
            mentionCount: 1, firstSeenAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
          };
        }
        entities.push(entity);
        entityIdMap.set(ext.canonicalName.toLowerCase(), entity.id);
        this.db.createMention(memoryId, entity.id);
      }

      this.db.incrementEntityMentionsBatch(idsToIncrement);

      const relations: RelationRecord[] = [];
      for (const rel of extraction.relations) {
        const fromId = entityIdMap.get(rel.subject.toLowerCase());
        const toId = entityIdMap.get(rel.object.toLowerCase());
        if (fromId && toId && fromId !== toId) {
          this.db.createRelation(fromId, toId, rel.predicate, '', memoryId);
          made.relations++;
          relations.push({
            fromEntityId: fromId, toEntityId: toId,
            relationType: rel.predicate, description: '',
            confidence: rel.confidence, sourceMemoryId: memoryId,
            createdAt: new Date().toISOString(),
          });
        }
      }

      this.db.updateCooccurrencesBatch([...entityIdMap.values()]);
      return { resolvedEntities: entities, resolvedRelations: relations };
    });
    addCreated(created, made);
    return { ...persisted, costUsd: extraction.costUsd };
  }

  /**
   * The history.db ThreadStore the anchor read and the orphan reap share — built lazily
   * over `this.runHistory`'s handle (where live `threads.primary_subject_id` lives), so a
   * layer without runHistory (tests, mock histories) never touches `getDb()`. `null` =
   * unavailable (no runHistory / build failed).
   */
  private _getAnchorThreadStore(): ThreadStore | null {
    if (!this.runHistory) return null;
    if (this._anchorThreadStore === undefined) {
      try {
        this._anchorThreadStore = new ThreadStore(this.runHistory.getDb());
      } catch {
        this._anchorThreadStore = null;
      }
    }
    return this._anchorThreadStore;
  }

  /**
   * The cross-DB half of the subject reference oracle, or `null` when it cannot
   * be answered (no history.db handle, or no record store handed over yet). `null` means
   * the reap must NOT run. Each probe answers `true` (referenced) on a read failure — e.g.
   * a pre-v46 history.db without the anchor column — so an oracle error can never fail
   * the erase or over-erase; it only keeps the subject.
   */
  private _subjectExternalRefs(): SubjectExternalRefs | null {
    // The probes themselves live in `subject-store.ts` so the operator sweep builds its
    // oracle from the same factory; what stays here is only WHERE the warning goes —
    // once per layer instance, because a permanently failing probe keeps every subject
    // forever and would otherwise be indistinguishable from a real holder.
    return makeSubjectExternalRefs(this._getAnchorThreadStore(), this._recordStore, (probe, err) => {
      if (this._oracleFailWarned) return;
      this._oracleFailWarned = true;
      process.stderr.write(
        // The record probe reads model-named collections: its SQLite error can name a collection or column,
        // and a malformed stored schema fails a JSON.parse that quotes it.
        `[lynox:subject-reap] ${probe} probe failed — subjects are KEPT while it fails: ${processErrorText(err)}\n`,
      );
    });
  }

  /**
   * The reaper {@link MemoryGraphStore} calls inside every hard memory delete.
   * Fail-closed: without the cross-DB oracle the candidates are left standing — logged once
   * per layer instance with the count, because a skipped candidate is permanent residue (the
   * deleted memory is never a candidate again) and should at least be quantifiable — never
   * guessed at. Returns the subject ids actually deleted.
   */
  private _reapOrphanSubjects(candidates: readonly string[]): readonly string[] {
    if (!this.subjectStore) return [];
    const external = this._subjectExternalRefs();
    if (!external) {
      if (!this._reapSkipWarned) {
        this._reapSkipWarned = true;
        process.stderr.write(
          `[lynox:subject-reap] skipped: cross-DB reference oracle unavailable (no history.db handle or record store) — ${candidates.length} candidate subject(s) left in place\n`,
        );
      }
      return [];
    }
    const reaped = this.subjectStore.reapOrphans(candidates, external);
    if (reaped.length > 0) {
      process.stderr.write(`[lynox:subject-reap] reaped ${reaped.length} orphan subject(s) after a memory delete\n`);
    }
    return reaped;
  }

  /**
   * Slice B — resolve the current thread's anchor subject (the project/client the
   * thread is scoped to via `set_thread_context`). Returns the thread's
   * `primary_subject_id`, or null when the thread is unanchored / unknown / the
   * store is unavailable. Reads history.db (where live threads live); memoized.
   * Only ever called under `subjectGraphEnabled`, so a flag-off layer never builds
   * a ThreadStore. Never throws — a read failure degrades to the heuristic.
   */
  private _readThreadAnchor(threadId: string | undefined): string | null {
    if (!threadId) return null;
    const threads = this._getAnchorThreadStore();
    if (!threads) return null;
    try {
      const rawAnchorId = threads.getThread(threadId)?.primary_subject_id ?? null;
      if (!rawAnchorId) return null;
      // Resolve the v7 merge redirect FORWARD: if the anchor's subject was folded into a
      // canonical (merged_into), use the canonical — so a thread anchored to a since-merged
      // dup keeps attaching memories to the LIVE subject, not the archived stub. This is the
      // read-side of the three-store merge repoint (the write side repoints the history.db
      // anchor directly; this also masks any stale id a pre-fix ledger never repointed).
      const anchorId = this.subjectStore?.resolveActiveSubject(rawAnchorId) ?? rawAnchorId;
      // Validate the cross-DB soft ref (no enforceable FK): the resolved subject must still
      // exist AND be active — a hard-deleted or archived anchor falls back to the heuristic
      // (null) rather than writing a dangling/archived memories.subject_id, which WOULD
      // FK-throw (or mis-attribute) on the authoritative cutover write.
      const subject = this.subjectStore?.getSubject(anchorId);
      if (subject && !subject.archived_at) return anchorId;
      return null;
    } catch {
      return null;
    }
  }

  /**
   * The organization to file an extracted engagement (project) under, derived from
   * the thread's anchor: an org anchor IS the parent; an engagement anchor lends its
   * OWN parent (a sibling project of the same client); anything else → unparented.
   * Passed to `findOrCreateEngagement` so extraction converges on the same
   * `(name, parent)` row `set_thread_context` would resolve.
   */
  private _engagementParent(subjects: SubjectStore, anchorId: string | null): string | null {
    if (!anchorId) return null;
    const anchor = subjects.getSubject(anchorId);
    if (!anchor) return null;
    if (anchor.kind === 'organization') return anchor.id;
    if (anchor.kind === 'engagement') return anchor.parent_id;
    return null;
  }

  /**
   * Foundation Rework v2 (S1b): additively mirror one stored memory's extraction
   * into the engine.db subject-graph. In execution order: a supersession mirror
   * (flips superseded old stubs), then entities → subjects (the converged
   * `findOrCreate` dedup, kind-mapped; concept/location/collection dropped), the
   * memory provenance stub, relations → typed relationships, subject links, and
   * pairwise co-occurrence counts. One engine.db transaction (atomic per memory).
   * Re-resolves from the extraction by name/type — it does NOT reuse the legacy
   * agent-memory.db entity ids (those stay on the legacy graph).
   */
  private _mirrorToSubjectGraph(
    memoryId: string,
    text: string,
    namespace: MemoryNamespace,
    scope: MemoryScopeRef,
    options: {
      sourceRunId?: string | undefined;
      // `sourceType` here is the DERIVED tier (store() computed it); the evidence
      // columns ride alongside so the stub persists them too (§1/§3).
      sourceType?: ProvenanceKind | undefined;
      sourceToolName?: string | undefined;
      sourceChannel?: string | undefined;
      sourceUntrusted?: boolean | undefined;
      embeddingModel?: string | undefined;
    } | undefined,
    entities: EntityRecord[],
    relations: RelationRecord[],
    contradictions: ContradictionInfo[],
    embedding: number[],
    createdAt: string | undefined,
    threadAnchorSubjectId: string | null,
    /**
     * Counted into once the transaction has committed: the subjects it minted. Not its edges.
     * Before the cutover the count of new edges is the legacy write's: every row it inserts into
     * agent-memory.db `relations`. The `relationships` this mirror upserts in engine.db, new ones
     * included, are not counted, so `new_relations` there says what the legacy graph gained.
     */
    created: KnowledgeCreatedCounts,
  ): void {
    const subjects = this.subjectStore!;
    const relationships = this.relationshipStore!;
    const memoryGraph = this.memoryGraphStore!;
    const diverged: MirrorTierDivergence[] = [];
    const made = noneCreated();

    this.engineDb!.getDb().transaction(() => {
      // 1. Supersession mirror FIRST. It only flips OLD memories' stubs and is
      //    independent of whether THIS memory resolves any subjects, so it must
      //    run even when the subject-less branch below skips the graph links —
      //    else a subject-less superseding memory would leave the old stub
      //    is_active=1, diverging from the legacy store. markSuperseded no-ops
      //    when the old memory has no stub; superseded_by is a soft column (no
      //    FK), so it may point at this memory even if it gets no stub of its own.
      for (const c of contradictions) {
        if (c.resolution !== 'superseded') continue;
        const report = memoryGraph.markSuperseded(c.existingMemoryId, memoryId, { newTier: this.memoryWriteTrustGate ? options?.sourceType : undefined });
        if (report) diverged.push({ ...report, existingId: c.existingMemoryId });
      }

      // 2. entities → subjects (kind-mapped; non-subject kinds dropped). Build an
      //    entity-id → subject-id map so relations can re-point onto subjects.
      const entityToSubject = new Map<string, string>();
      const subjectIds: string[] = [];
      let primarySubjectId: string | null = null;
      let primaryIsPersonOrg = false;

      for (const e of entities) {
        const kind = entityTypeToSubjectKind(e.entityType);
        if (!kind) continue;
        // Engagements route through the single (name, parent) resolver — filed under
        // the thread's client anchor — so extraction converges with set_thread_context
        // instead of minting a duplicate project row on every store.
        // Persons route through the subset resolver: a new surface form that is an
        // unambiguous token-subset of exactly one existing person folds in as an alias
        // ("Ada" → the existing "Dr. Ada Lovelace") instead of minting a duplicate.
        const resolution = kind === 'engagement'
          ? subjects.findOrCreateEngagement(e.canonicalName, this._engagementParent(subjects, threadAnchorSubjectId), { aliases: e.aliases })
          : kind === 'person'
            ? subjects.resolvePersonSubject(e.canonicalName, { aliases: e.aliases })
            : subjects.findOrCreate({ kind, name: e.canonicalName, aliases: e.aliases });
        // Several subjects already answer to this name, so it identifies nothing. This
        // mirror is ADDITIVE (the legacy store stays authoritative), so skipping the link
        // costs a graph edge, not the fact — while binding it to a guess would put one
        // entity's facts on another's record, silently and permanently.
        if (isAmbiguousResolution(resolution)) {
          channels.subjectAmbiguous.publish({ kind, candidateCount: resolution.candidateIds.length });
          continue;
        }
        // The resolver's own flag: an alias folded into an existing subject is not new.
        if (resolution.created) made.subjects++;
        const subjectId = resolution.id;
        entityToSubject.set(e.id, subjectId);
        subjectIds.push(subjectId);
        // primary = the first person/organization the memory concerns; else the
        // first resolved subject of any kind. Deterministic (extraction order).
        const isPersonOrg = kind === 'person' || kind === 'organization';
        if (primarySubjectId === null || (isPersonOrg && !primaryIsPersonOrg)) {
          primarySubjectId = subjectId;
          primaryIsPersonOrg = isPersonOrg;
        }
      }

      // 3. memory provenance stub — written UNCONDITIONALLY (S5a mirror-harden).
      //    A subject-less memory (subject_id nullable) is still a real memory that
      //    must land in engine.db so the S5b vector-recall cutover sees it; the old
      //    early-return dropped it, leaving engine.db recall lossy vs. the legacy
      //    store. Carries the embedding so recall has the vector. Must exist before
      //    the relationship / memory_subjects FKs (step 4-6) reference it.
      // Slice B: an anchored thread's memories take the thread's project/client as
      // their PRIMARY subject (anchor > the person/org heuristic). The anchor is
      // deliberately the primary CONTEXT only — it is NOT linked into memory_subjects
      // (which stays the set of textually-MENTIONED subjects), so memoriesMentioningSubject
      // keeps mention-true semantics; the project-scoped recall (Slice C) reads
      // memories.subject_id, not the junction. NULL anchor → the heuristic pick stands.
      memoryGraph.upsertStub({
        id: memoryId, text, namespace, scopeType: scope.type, scopeId: scope.id,
        subjectId: threadAnchorSubjectId ?? primarySubjectId,
        sourceRunId: options?.sourceRunId ?? null,
        sourceType: options?.sourceType,
        sourceToolName: options?.sourceToolName ?? null,
        sourceChannel: options?.sourceChannel ?? null,
        sourceUntrusted: options?.sourceUntrusted,
        embeddingModel: options?.embeddingModel,
        provider: this.embeddingProvider.name,
        embedding: embedToBlob(embedding),
        createdAt,
      });

      // Steps 4-6 are the subject-graph links — meaningful only when the memory
      // resolved at least one subject. A subject-less memory keeps its stub (above)
      // but contributes no edges / junction rows / co-occurrences.
      if (subjectIds.length === 0) return;

      // 4. relations → typed subject↔subject edges. Skip any endpoint that
      //    mapped to no subject (a concept/location), and any self-loop — two
      //    surface forms of one subject (V2-alias dedup) collapse to one node.
      for (const r of relations) {
        const fromSid = entityToSubject.get(r.fromEntityId);
        const toSid = entityToSubject.get(r.toEntityId);
        if (!fromSid || !toSid || fromSid === toSid) continue;
        relationships.createRelationship({
          fromSubjectId: fromSid, toSubjectId: toSid,
          kind: r.relationType, description: r.description,
          sourceMemoryId: memoryId, confidence: r.confidence,
        });
      }

      // 5. mention junction + 6. co-occurrence counts.
      memoryGraph.linkSubjects(memoryId, new Set(subjectIds));
      memoryGraph.bumpCooccurrences(subjectIds);
    })();
    addCreated(created, made);
    this._emitMirrorDivergences(diverged, namespace);
  }

  /**
   * S5b'-b entity write-cutover: the AUTHORITATIVE subject-graph persistence. Runs the
   * SAME extractor dispatch as the legacy path (only the persistence target differs),
   * then writes the extraction straight onto engine.db subjects — no legacy
   * entities/mentions/relations. Returns subject-sourced records for the `store()`
   * result (nothing consumes the ids; both callers discard the result). Used when
   * {@link memoryReadsActive}; the legacy `_extractAndPersistV1/V2` + `_mirrorToSubjectGraph`
   * pair stays for the pre-cutover path and is deleted at the S5b'-d legacy DROP.
   */
  private async _extractAndPersistToSubjects(
    trimmedText: string,
    namespace: MemoryNamespace,
    scope: MemoryScopeRef,
    memoryId: string,
    embedding: number[],
    options: {
      sourceRunId?: string | undefined;
      // `sourceType` here is the DERIVED tier (store() computed it); the evidence
      // columns ride alongside so the stub persists them too (§1/§3).
      sourceType?: ProvenanceKind | undefined;
      sourceToolName?: string | undefined;
      sourceChannel?: string | undefined;
      sourceUntrusted?: boolean | undefined;
      embeddingModel?: string | undefined;
    } | undefined,
    contradictions: ContradictionInfo[],
    createdAt: string | undefined,
    extractionAllowed: boolean,
    threadAnchorSubjectId: string | null,
    /** Counted into once the subject write has committed: subjects minted and edges inserted. */
    created: KnowledgeCreatedCounts,
    cancelled?: (() => boolean) | undefined,
  ): Promise<{ resolvedEntities: EntityRecord[]; resolvedRelations: RelationRecord[]; costUsd?: number | undefined; cancelled?: true }> {
    // Normalize both extractor shapes to one name-keyed form. The aliases carried
    // MATCH what the mirror passed to findOrCreate — V1: [name]; V2: [canonical, ...aliases].
    // When the extractor is gated off (exhausted tenant) we skip it entirely and still
    // write the (subject-less) stub below, so recall never loses the memory.
    let entities: Array<{ name: string; type: EntityType; aliases: string[] }> = [];
    let relations: Array<{ from: string; to: string; kind: string; description: string; confidence: number }> = [];
    let costUsd: number | undefined;
    if (extractionAllowed) {
      const client = this._modelClient();
      if (this.useV2Extractor && client && shouldExtractV2(trimmedText, namespace)) {
        const ex = await extractEntitiesV2(trimmedText, client);
        entities = ex.entities.map(e => ({ name: e.canonicalName, type: e.type, aliases: [e.canonicalName, ...e.aliases] }));
        relations = ex.relations.map(r => ({ from: r.subject, to: r.object, kind: r.predicate, description: '', confidence: r.confidence }));
        costUsd = ex.costUsd;
      } else {
        const ex = await extractEntities(trimmedText, namespace, client);
        entities = ex.entities.map(e => ({ name: e.name, type: e.type, aliases: [e.name] }));
        relations = ex.relations.map(r => ({ from: r.from, to: r.to, kind: r.relationType, description: r.description, confidence: 1.0 }));
        costUsd = ex.costUsd;
      }
    }
    // After the extraction call and before the first write: see `store`'s `cancelled`.
    if (cancelled?.()) return { resolvedEntities: [], resolvedRelations: [], cancelled: true, ...(costUsd === undefined ? {} : { costUsd }) };

    const { resolvedEntities, resolvedRelations } = this._writeSubjectsFromExtraction(
      memoryId, trimmedText, namespace, scope, options, entities, relations, contradictions, embedding, createdAt,
      threadAnchorSubjectId, created,
    );
    return { resolvedEntities, resolvedRelations, ...(costUsd === undefined ? {} : { costUsd }) };
  }

  /**
   * Write a normalized extraction directly onto the engine.db subject graph (one
   * atomic transaction) and return subject-sourced `EntityRecord`/`RelationRecord`s.
   * The name-keyed twin of {@link _mirrorToSubjectGraph}: identical steps
   * (supersession → subjects via findOrCreate → provenance stub → relationship edges →
   * mention junction → co-occurrences) but resolving relations by extraction NAME
   * (the authoritative path has no legacy entity ids). The two consolidate into one
   * when the legacy/mirror branch is removed at S5b'-d.
   *
   * Equivalence to the mirror is exact for a FRESH mention. On a RE-mention whose legacy
   * entity type had drifted, the mirror mapped the subject kind from the legacy STORED
   * type (via `toEntityRecord`) while this path uses the FRESH extraction type — a
   * deliberate, more-correct divergence (the latest extraction wins), not a regression.
   */
  private _writeSubjectsFromExtraction(
    memoryId: string,
    text: string,
    namespace: MemoryNamespace,
    scope: MemoryScopeRef,
    options: {
      sourceRunId?: string | undefined;
      // `sourceType` here is the DERIVED tier (store() computed it); the evidence
      // columns ride alongside so the stub persists them too (§1/§3).
      sourceType?: ProvenanceKind | undefined;
      sourceToolName?: string | undefined;
      sourceChannel?: string | undefined;
      sourceUntrusted?: boolean | undefined;
      embeddingModel?: string | undefined;
    } | undefined,
    entities: Array<{ name: string; type: EntityType; aliases: string[] }>,
    relations: Array<{ from: string; to: string; kind: string; description: string; confidence: number }>,
    contradictions: ContradictionInfo[],
    embedding: number[],
    createdAt: string | undefined,
    threadAnchorSubjectId: string | null,
    /** Counted into once the transaction has committed: subjects minted and edges inserted. */
    created: KnowledgeCreatedCounts,
  ): { resolvedEntities: EntityRecord[]; resolvedRelations: RelationRecord[] } {
    const subjects = this.subjectStore!;
    const relationships = this.relationshipStore!;
    const memoryGraph = this.memoryGraphStore!;
    const resolvedEntities: EntityRecord[] = [];
    const resolvedRelations: RelationRecord[] = [];
    const stamp = createdAt ?? new Date().toISOString();
    const diverged: MirrorTierDivergence[] = [];
    const made = noneCreated();

    this.engineDb!.getDb().transaction(() => {
      // 1. Supersession mirror FIRST (flips OLD stubs; independent of this memory's subjects).
      for (const c of contradictions) {
        if (c.resolution !== 'superseded') continue;
        const report = memoryGraph.markSuperseded(c.existingMemoryId, memoryId, { newTier: this.memoryWriteTrustGate ? options?.sourceType : undefined });
        if (report) diverged.push({ ...report, existingId: c.existingMemoryId });
      }

      // 2. entities → subjects (kind-mapped; non-subject kinds dropped). Name-keyed so
      //    relations re-point without a legacy id hop.
      const nameToSubject = new Map<string, string>();
      const subjectIds: string[] = [];
      let primarySubjectId: string | null = null;
      let primaryIsPersonOrg = false;

      for (const e of entities) {
        const kind = entityTypeToSubjectKind(e.type);
        if (!kind) continue;
        // Engagements route through the single (name, parent) resolver (see the twin
        // above) so extraction converges with set_thread_context, not a fresh row.
        // Person subset-resolver (see the twin above) so "Ada" folds into an existing
        // "Dr. Ada Lovelace" as an alias rather than a duplicate person row.
        const resolution = kind === 'engagement'
          ? subjects.findOrCreateEngagement(e.name, this._engagementParent(subjects, threadAnchorSubjectId), { aliases: e.aliases })
          : kind === 'person'
            ? subjects.resolvePersonSubject(e.name, { aliases: e.aliases })
            : subjects.findOrCreate({ kind, name: e.name, aliases: e.aliases });
        // Same decision as the twin above, but NOT the same cost, and the difference
        // matters: this path is the AUTHORITATIVE persistence (no legacy entity write
        // runs beside it), so a skipped entity is not merely an unwritten edge — that
        // entity does not enter the graph at all. It is still the right call: the
        // alternative is attaching it to one of several subjects that answer to the
        // name, which corrupts a real record instead of omitting one. The memory itself
        // is unaffected and the skip is counted.
        if (isAmbiguousResolution(resolution)) {
          channels.subjectAmbiguous.publish({ kind, candidateCount: resolution.candidateIds.length });
          continue;
        }
        if (resolution.created) made.subjects++;
        const subjectId = resolution.id;
        nameToSubject.set(e.name.toLowerCase(), subjectId);
        subjectIds.push(subjectId);
        resolvedEntities.push({
          id: subjectId, canonicalName: e.name, entityType: e.type, aliases: e.aliases,
          description: '', scopeType: scope.type, scopeId: scope.id,
          mentionCount: 1, firstSeenAt: stamp, lastSeenAt: stamp,
        });
        const isPersonOrg = kind === 'person' || kind === 'organization';
        if (primarySubjectId === null || (isPersonOrg && !primaryIsPersonOrg)) {
          primarySubjectId = subjectId;
          primaryIsPersonOrg = isPersonOrg;
        }
      }

      // 3. memory provenance stub — written UNCONDITIONALLY (subject-less memories still
      //    land so vector recall sees them). Refreshes text/embedding on a re-store.
      //    Slice B: the thread anchor (project/client) wins over the person/org heuristic
      //    for the PRIMARY subject; NULL anchor → the heuristic pick stands.
      memoryGraph.upsertStub({
        id: memoryId, text, namespace, scopeType: scope.type, scopeId: scope.id,
        subjectId: threadAnchorSubjectId ?? primarySubjectId,
        sourceRunId: options?.sourceRunId ?? null,
        sourceType: options?.sourceType,
        sourceToolName: options?.sourceToolName ?? null,
        sourceChannel: options?.sourceChannel ?? null,
        sourceUntrusted: options?.sourceUntrusted,
        embeddingModel: options?.embeddingModel,
        provider: this.embeddingProvider.name,
        embedding: embedToBlob(embedding),
        createdAt,
      });

      if (subjectIds.length === 0) return;

      // 4. relations → typed subject↔subject edges (skip unmapped endpoints + self-loops).
      for (const r of relations) {
        const fromSid = nameToSubject.get(r.from.toLowerCase());
        const toSid = nameToSubject.get(r.to.toLowerCase());
        if (!fromSid || !toSid || fromSid === toSid) continue;
        // An upsert on the triple: only an edge this call inserted is new.
        const edge = relationships.createRelationshipReporting({
          fromSubjectId: fromSid, toSubjectId: toSid,
          kind: r.kind, description: r.description,
          sourceMemoryId: memoryId, confidence: r.confidence,
        });
        if (edge.created) made.relations++;
        resolvedRelations.push({
          fromEntityId: fromSid, toEntityId: toSid, relationType: r.kind,
          description: r.description, confidence: r.confidence,
          sourceMemoryId: memoryId, createdAt: stamp,
        });
      }

      // 5. mention junction + 6. co-occurrence counts.
      memoryGraph.linkSubjects(memoryId, new Set(subjectIds));
      memoryGraph.bumpCooccurrences(subjectIds);
    })();
    addCreated(created, made);
    this._emitMirrorDivergences(diverged, namespace);

    return { resolvedEntities, resolvedRelations };
  }

  /**
   * Mark the memories written in a conversation as coming from a chat that was deleted.
   * They stay recallable; see {@link AgentMemoryDb.markThreadDeleted}. The engine.db stubs
   * carry no thread id, so there is nothing to mark there.
   */
  markThreadDeleted(threadId: string): number {
    return this.db.markThreadDeleted(threadId);
  }

  /**
   * Purge all knowledge extracted from a specific thread.
   * Deletes memories and orphaned entities (reference-counted).
   */
  purgeThread(threadId: string): number {
    // S5b'-c: ALSO reap the thread's engine.db stubs — the authoritative recall
    // store — else the purged (privacy) statement text lingers there. id-parity
    // bridge: read the thread's ids from legacy (which owns source_thread_id)
    // BEFORE the legacy purge deletes them, then delete the same stub ids from
    // engine.db (cascades reap the junction; a subject nothing else references is reaped
    // with it — a cross-thread / verb-layer subject survives).
    //
    // Gated on the STORE existing, NOT the reversible `subjectGraphEnabled` write
    // flag: stubs are durable rows, so a stub written during a flag-ON window must
    // be reaped on purge even if the flag was since toggled OFF — else it resurrects
    // on re-flip. A no-op reap (no matching stubs) is cheap.
    //
    // §0.1 (mirror P0): the reap is NOT swallowed. The whole fleet runs
    // memory_graph_reads=true, so a swallowed reap would leave the purged content
    // still recallable from engine.db — a silent privacy FAILURE. engine.db is reaped
    // FIRST, legacy LAST: on a reap failure RE-THROW before the legacy purge, so the
    // legacy ids survive and a retry re-derives them + self-heals (mirror
    // eraseByPattern), instead of the old swallow-then-purge-legacy-anyway that left
    // an orphaned, unrecoverable, still-recallable engine.db stub. Emits the
    // monitorable [lynox:mirror-parity] CRITICAL marker.
    if (this.memoryGraphStore) {
      try {
        const ids = this.db.getMemoryIdsByThread(threadId);
        this.memoryGraphStore.purgeMemories(ids);
      } catch (err: unknown) {
        this._reportMirrorParityLoss('purge', `thread ${threadId}`, err);
        throw err;
      }
    }
    return this.db.purgeByThread(threadId);
  }

  /**
   * The memories a person erasure would show, from either store: bound to the person (`subject`)
   * when engine.db attaches them to one of `subjectIds`, otherwise shown when their text
   * `matches` (`mention`). Also the legacy person entities under one of `names`, with the
   * memories that mention them: a name match in the legacy store's own graph, offered for
   * selection, never taken on its own. Either store's wording can name the person; the one that
   * does is shown, the legacy one first, and with no match the legacy text where it exists. A text this key cannot decrypt throws {@link UndecryptableTextError}, so an
   * unreadable store never reads as "nothing found".
   */
  erasureMemoryCandidates(subjectIds: ReadonlySet<string>, names: readonly string[], matches: (text: string) => boolean): {
    memories: Array<{ id: string; text: string; matchedBy: 'subject' | 'mention' }>;
    entities: Array<{ id: string; name: string; description: string; memoryIds: string[] }>;
    /** Memories with a stub that engine.db does not attach to the person: if one goes because its
     *  legacy entity was selected, its stub must go before the legacy row (see below). */
    unlinkedStubs: string[];
  } {
    const legacy = new Map(this.db.listMemoryTextsForErasure().map(r => [r.id, r.text]));
    const out: Array<{ id: string; text: string; matchedBy: 'subject' | 'mention' }> = [];
    const seen = new Set<string>();
    const unlinkedStubs: string[] = [];
    for (const stub of this.memoryGraphStore?.stubsForErasure(subjectIds) ?? []) {
      seen.add(stub.id);
      if (stub.text === null) throw new UndecryptableTextError('memories');
      // The two stores can hold different wordings; either one naming the person counts, and
      // the one that does is shown.
      const legacyText = legacy.get(stub.id);
      const named = [legacyText, stub.text].find(t => t !== undefined && matches(t));
      const text = named ?? legacyText ?? stub.text;
      if (stub.linked) out.push({ id: stub.id, text, matchedBy: 'subject' });
      else {
        unlinkedStubs.push(stub.id);
        if (named !== undefined) out.push({ id: stub.id, text, matchedBy: 'mention' });
      }
    }
    for (const [id, text] of legacy) {
      if (!seen.has(id) && matches(text)) out.push({ id, text, matchedBy: 'mention' });
    }
    return { memories: out, entities: this.db.personEntitiesForErasure(names), unlinkedStubs };
  }

  /**
   * A person erasure's memory steps. The rule is {@link eraseByPattern}'s: the store a memory's
   * id is derived from goes last, so a failed step leaves what a retry needs. For most memories
   * that is engine.db (the subject link, the junction, and its text is searched too), so legacy
   * goes first. A memory reached only through a selected legacy entity is the exception: the
   * entity's mentions go with the legacy row, so its stub goes first, inside the legacy step.
   */
  purgeLegacyMemoriesForErasure(ids: string[], entityIds: readonly string[]): number {
    return this.db.eraseForPerson(ids, entityIds);
  }

  /** See {@link purgeLegacyMemoriesForErasure}. */
  purgeMemoryStubsForErasure(ids: string[]): number {
    return this.memoryGraphStore ? this.memoryGraphStore.purgeMemories(ids) : 0;
  }

  // === Retrieve ===

  async retrieve(
    query: string,
    scopes: MemoryScopeRef[],
    options?: RetrievalOptions,
  ): Promise<KnowledgeRetrievalResult> {
    return this.retrievalEngine.retrieve(query, scopes, options);
  }

  /**
   * List the most-recent active memories for a namespace+scope set, ordered
   * by `created_at DESC`. Used by `memory_recall` for the no-query path (the
   * query path uses vector retrieval via `retrieve()`). Returns a thin
   * `KnowledgeRetrievalResult.memories`-shaped slice so the caller can format
   * uniformly with ranked recall — `finalScore` is left at 0 (recency-ordered,
   * not similarity-ranked) and `source` is `'vector'` as a placeholder.
   */
  listRecentActive(
    namespace: MemoryNamespace,
    scopes: MemoryScopeRef[],
    limit = 20,
  ): KnowledgeRetrievalResult['memories'] {
    const scopeFilters = scopes.map(s => ({ type: s.type, id: s.id }));
    // S5b: the no-query recency path re-points onto engine.db when both flags are
    // on; a read throw falls back to legacy (the write authority through S5b').
    let rows: MemoryRow[];
    if (this.memoryGraphReads && this.subjectGraphEnabled && this.memoryGraphStore) {
      try {
        rows = this.memoryGraphStore.listRecentActiveRecall(namespace, scopeFilters, limit);
      } catch (err: unknown) {
        this._logReadFallback('listRecentActive', err);
        rows = this.db.listActiveMemories(namespace, scopeFilters, limit);
      }
    } else {
      rows = this.db.listActiveMemories(namespace, scopeFilters, limit);
    }
    return rows.map(r => ({
      id: r.id,
      text: r.text,
      namespace: r.namespace as MemoryNamespace,
      scopeType: r.scope_type as MemoryScopeRef['type'],
      scopeId: r.scope_id,
      score: r.confidence,
      finalScore: 0,
      source: 'recency' as const,
      sourceType: r.source_type as ProvenanceKind,
      sourceToolName: r.source_tool_name,
      confidence: r.confidence,
      createdAt: r.created_at,
    }));
  }

  formatRetrievalContext(
    result: KnowledgeRetrievalResult,
    maxChars?: number | undefined,
    _query?: string | undefined,
  ): string {
    return this.retrievalEngine.formatContext(result, maxChars);
  }

  /** {@link formatRetrievalContext}, with the memories the text still holds and whether it holds
   *  the knowledge graph (`formatContextShown`). */
  formatRetrievalContextShown(
    result: KnowledgeRetrievalResult,
    maxChars?: number | undefined,
  ): ReturnType<RetrievalEngine['formatContextShown']> {
    return this.retrievalEngine.formatContextShown(result, maxChars);
  }

  // === Entity Operations ===

  /**
   * The next page of entities after `after`, by key, for a walk over every entity (the data export).
   * With the subject graph on it reads the subjects; when that read fails (counted as a read
   * fallback) the answer is `null` and the caller pages with {@link listEntities} instead, which
   * keeps one walk from mixing the keys of two stores. With it off it reads agent-memory.db by key.
   */
  async listEntitiesAfter(after: string | null, limit: number): Promise<EntityRecord[] | null> {
    if (this.subjectGraphEnabled && this.subjectStore) {
      try { return listSubjectEntitiesAfterOn(this.subjectStore, after, limit); }
      catch (err: unknown) { this._logReadFallback('listEntitiesAfter', err); return null; }
    }
    return this.db.listEntitiesAfter(after, limit).map(toEntityRecord);
  }

  async listEntities(opts?: { type?: string; limit?: number; offset?: number }): Promise<EntityRecord[]> {
    if (this.subjectGraphEnabled && this.subjectStore) {
      try { return this._listSubjectEntities(opts); }
      catch (err: unknown) { this._logReadFallback('listEntities', err); }
    }
    return this.db.listEntities(opts).map(toEntityRecord);
  }

  /**
   * The connected subgraph for the graph visualization: the most-recent N
   * relationships (edges) plus exactly the subjects they touch (nodes) — so the
   * client always gets edges whose BOTH endpoints are present. This is what the
   * `/api/kg/graph` view needs; the recency-ordered `listEntities` returned mostly
   * orphan nodes whose partners fell outside the page, so no edges could draw.
   */
  async getGraph(limit: number): Promise<{ nodes: EntityRecord[]; edges: RelationRecord[] }> {
    if (this.subjectGraphEnabled && this.subjectStore && this.relationshipStore) {
      try {
        const relRows = this.relationshipStore.listRecent(limit);
        const edges = relRows.map(r => this._relRowToRelationRecord(r));
        const ids = new Set<string>();
        for (const e of edges) { ids.add(e.fromEntityId); ids.add(e.toEntityId); }
        const store = this.subjectStore;
        const counts = store.getMentionCounts([...ids]);
        const nodes: EntityRecord[] = [];
        for (const id of ids) {
          const row = store.getSubject(id);
          if (!row || row.archived_at) continue;
          const rec = this._subjectRowToEntityRecord(row, counts.get(id) ?? 0);
          if (rec) nodes.push(rec);
        }
        // Drop edges whose endpoint was archived/missing (node filtered out), then
        // prune any node left with no surviving edge — keep "exactly the nodes the
        // surviving edges touch" so an archived partner can't leave an orphan node.
        const present = new Set(nodes.map(n => n.id));
        const survivingEdges = edges.filter(e => present.has(e.fromEntityId) && present.has(e.toEntityId));
        const referenced = new Set<string>();
        for (const e of survivingEdges) { referenced.add(e.fromEntityId); referenced.add(e.toEntityId); }
        return { nodes: nodes.filter(n => referenced.has(n.id)), edges: survivingEdges };
      } catch (err: unknown) { this._logReadFallback('getGraph', err); }
    }
    // Legacy fallback (flag-off): top entities by mention + their relations.
    const ents = this.db.listEntities({ limit }).map(toEntityRecord);
    const ids = new Set(ents.map(e => e.id));
    const edges: RelationRecord[] = [];
    for (const e of ents) {
      for (const r of this.db.getEntityRelations(e.id, 50)) {
        if (ids.has(r.from_entity_id) && ids.has(r.to_entity_id)) {
          edges.push({ fromEntityId: r.from_entity_id, toEntityId: r.to_entity_id, relationType: r.relation_type, description: r.description, confidence: r.confidence, sourceMemoryId: r.source_memory_id ?? '', createdAt: r.created_at });
        }
      }
    }
    return { nodes: ents, edges };
  }

  /**
   * Entity browse-search (the `/api/kg/entities?q=` path). When the subject-graph
   * read path is active this is a case-insensitive name/alias substring match over
   * subjects (no semantic search over subjects yet — substring is predictable for a
   * "find by name" browse box); otherwise the legacy semantic `retrieve`. Kept
   * ID-coherent with {@link listEntities}/{@link getEntity} so a searched entity
   * resolves through `/api/kg/entities/:id`.
   */
  async searchEntities(query: string, limit: number): Promise<EntityRecord[]> {
    if (this.subjectGraphEnabled && this.subjectStore) {
      try { return this._listSubjectEntities({ q: query, limit }); }
      catch (err: unknown) { this._logReadFallback('searchEntities', err); }
    }
    const result = await this.retrieve(query, [{ type: 'global', id: 'global' }], { topK: limit });
    return result.entities ?? [];
  }

  async getEntity(id: string): Promise<EntityRecord | null> {
    if (this.subjectGraphEnabled && this.subjectStore) {
      try {
        const row = this.subjectStore.getSubject(id);
        if (!row) return null;
        const count = this.subjectStore.getMentionCounts([id]).get(id) ?? 0;
        return this._subjectRowToEntityRecord(row, count);
      } catch (err: unknown) { this._logReadFallback('getEntity', err); }
    }
    const row = this.db.getEntity(id);
    return row ? toEntityRecord(row) : null;
  }

  async resolveEntity(name: string, scopes: MemoryScopeRef[]): Promise<EntityRecord | null> {
    return this.entityResolver.resolve(name, 'concept', scopes, { createIfMissing: false });
  }

  async getEntityRelations(entityId: string, depth?: number | undefined): Promise<RelationRecord[]> {
    // The legacy `depth` arg is really a row LIMIT (db.getEntityRelations(id, limit), newest-first,
    // clamped [1,200]). Mirror the same bound + ORDER on the subject path so a hub entity can't return
    // unbounded edges (the export loops this over 200 entities) and the cap returns the SAME newest-N as legacy.
    const limit = Math.max(1, Math.min(depth === undefined ? 50 : depth * 20, 200));
    if (this.subjectGraphEnabled && this.relationshipStore) {
      try {
        return this.relationshipStore.getRelationshipsForSubject(entityId, limit).map(r => this._relRowToRelationRecord(r));
      } catch (err: unknown) { this._logReadFallback('getEntityRelations', err); }
    }
    const rows = this.db.getEntityRelations(entityId, limit);
    return rows.map(r => ({
      fromEntityId: r.from_entity_id,
      toEntityId: r.to_entity_id,
      relationType: r.relation_type,
      description: r.description,
      confidence: r.confidence,
      sourceMemoryId: r.source_memory_id ?? '',
      createdAt: r.created_at,
    }));
  }

  /**
   * {@link getEntityRelations} for the data export: the relations of a deleted
   * source memory are included and marked `sourceDeleted`, since what is still
   * stored belongs in the export until the reap removes it. Same store choice and cap.
   */
  async getEntityRelationsForExport(entityId: string): Promise<Array<RelationRecord & { sourceDeleted: boolean }>> {
    const limit = EXPORT_RELATIONS_PER_ENTITY;
    if (this.subjectGraphEnabled && this.relationshipStore) {
      try {
        return this.relationshipStore.getRelationshipsForSubjectForExport(entityId, limit)
          .map(r => ({ ...this._relRowToRelationRecord(r), sourceDeleted: r.source_deleted === 1 }));
      } catch (err: unknown) { this._logReadFallback('getEntityRelationsForExport', err); }
    }
    return this.db.getEntityRelationsForExport(entityId, limit).map(legacyRelationForExport);
  }

  // === Subject-graph read mappers (S1d — flag-gated, additive) ===

  /**
   * A subject-graph READ that throws (closed/corrupt engine.db) must never crash the
   * API — it falls back to the legacy store (the read authority through S1) and logs
   * for observability, mirroring the S1b mirror-WRITE isolation. A by-id fallback
   * degrades to "not found" (subject ids don't resolve legacy rows) rather than
   * returning wrong data.
   */
  /**
   * How many subject-graph reads fell back to the legacy store since boot. A reader that needs
   * the whole set (the data export) compares it before and after: a fallback read answers from
   * another store, by-id reads degrade to "not found", so the result may be partial.
   */
  get readFallbackCount(): number {
    return this._readFallbacks;
  }

  /**
   * Whether this layer reads the subject graph: the setting as it was when the layer started.
   * A later config reload does not rebuild the layer, so a reader that must agree with what the
   * layer returns takes the setting from here, not from the current config.
   */
  get readsSubjectGraph(): boolean {
    return this.subjectGraphEnabled;
  }

  /**
   * The subject graph is switched on but its store is missing (engine.db did not open at boot).
   * Every read then answers from the legacy store alone, without a fallback being logged, and
   * what only engine.db holds is not in it.
   */
  get subjectGraphUnavailable(): boolean {
    return this.subjectGraphEnabled && this.subjectStore === null;
  }

  private _readFallbacks = 0;

  private _logReadFallback(method: string, err: unknown): void {
    this._readFallbacks += 1;
    process.stderr.write(
      `[lynox:subject-graph] read ${method} fell back to legacy: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }

  /**
   * §0.1 — surface an engine.db recall-parity LOSS as a HARD, monitorable signal,
   * deliberately distinct from the routine `[lynox:subject-graph] … failed` best-effort
   * logs (which are correct to swallow only while legacy is the read authority). Under
   * `memoryReadsActive` recall reads engine.db PRIMARY, so a stub that was never written
   * (store) or never reaped (deactivate) diverges silently from legacy: silent memory
   * loss one way, silent erasure failure the other, neither self-healing. The distinct
   * `mirror-parity` marker is greppable for alerting; the caller decides the recovery
   * posture — store PRESERVES the legacy row and continues; deactivate and erase
   * RE-THROW so a half-completed erasure is never reported as done.
   */
  private _reportMirrorParityLoss(op: 'store' | 'deactivate' | 'supersede' | 'erase' | 'purge', ref: string, err: unknown): void {
    process.stderr.write(
      `[lynox:mirror-parity] CRITICAL ${op} ${ref}: engine.db diverged from legacy under memory_graph_reads — ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }

  /** The subject-graph read of the entity list ({@link listSubjectEntitiesOn}) on this layer's store. */
  private _listSubjectEntities(
    opts?: { type?: string | undefined; q?: string | undefined; limit?: number | undefined; offset?: number | undefined },
  ): EntityRecord[] {
    return this.subjectStore ? listSubjectEntitiesOn(this.subjectStore, opts) : [];
  }

  private _subjectRowToEntityRecord(row: SubjectRow, mentionCount = 0): EntityRecord | null {
    return subjectRowToEntityRecord(row, mentionCount);
  }

  private _relRowToRelationRecord(r: RelationshipRow): RelationRecord {
    return relRowToRelationRecord(r);
  }


  async mergeEntities(sourceId: string, targetId: string): Promise<void> {
    return this.entityResolver.merge(sourceId, targetId);
  }

  async findPath(fromEntityId: string, toEntityId: string, maxHops?: number | undefined): Promise<RelationRecord[]> {
    const rows = this.db.findPath(fromEntityId, toEntityId, maxHops);
    return rows.map(r => ({
      fromEntityId: r.from_entity_id, toEntityId: r.to_entity_id,
      relationType: r.relation_type, description: r.description,
      confidence: r.confidence, sourceMemoryId: r.source_memory_id ?? '',
      createdAt: r.created_at,
    }));
  }

  async getNeighborhood(entityId: string, hops?: number | undefined): Promise<{
    entities: EntityRecord[];
    relations: RelationRecord[];
  }> {
    const result = this.db.getNeighborhood(entityId, hops);
    return {
      entities: result.entities.map(toEntityRecord),
      relations: result.relations.map(r => ({
        fromEntityId: r.from_entity_id, toEntityId: r.to_entity_id,
        relationType: r.relation_type, description: r.description,
        confidence: r.confidence, sourceMemoryId: r.source_memory_id ?? '',
        createdAt: r.created_at,
      })),
    };
  }

  // === Update/Delete ===

  async checkContradictions(text: string, namespace: MemoryNamespace, scope: MemoryScopeRef): Promise<ContradictionInfo[]> {
    return detectContradictions(
      text, namespace, scope,
      (emb, topK, thr, f) => this._dedupRecall(emb, topK, thr, f),
      this.embeddingProvider,
    );
  }

  /**
   * Whether the active memories matching `pattern` were written untrusted (or at the
   * `external_unverified` tier): `null` when none match, so the caller cannot tell and
   * treats the text as untrusted. Read before a move or a replacement, so the new row keeps
   * the mark of the row it comes from.
   */
  sourceUntrustedOf(pattern: string, namespace: MemoryNamespace, scope?: MemoryScopeRef | undefined): boolean | null {
    const r = this.db.sourceOfPattern(pattern, namespace, scope);
    return r.found ? r.untrusted : null;
  }

  /** The texts of the active memories in `namespace` written untrusted (or at the
   *  `external_unverified` tier), for a read path that marks the lines found in them. */
  untrustedTextsIn(namespace: MemoryNamespace): string[] {
    return this.db.untrustedTexts(namespace);
  }

  /** Record the keys of flat lines of `namespace` that carry the untrusted mark (`untrustedLineKey`). */
  markUntrustedLines(namespace: MemoryNamespace, keys: readonly string[]): void {
    this.db.addUntrustedLineKeys(namespace, keys);
  }

  /** The keys of the flat lines of `namespace` that carry the untrusted mark. */
  untrustedLineKeysIn(namespace: MemoryNamespace): ReadonlySet<string> {
    return this.db.untrustedLineKeys(namespace);
  }

  /** Drop the marks of erased lines; without `namespace`, in every namespace. */
  forgetUntrustedLines(namespace: MemoryNamespace | undefined, keys: readonly string[]): number {
    return this.db.removeUntrustedLineKeys(namespace, keys);
  }

  /**
   * Retire the original of a move (`memory_promote`): the memories matching `pattern`
   * in `scope` are deactivated now, like {@link deactivateByPattern}, and their ids
   * returned so {@link markMoved} can name the copy as their successor once it is
   * stored. Until then — or for good, if no copy is stored — they read as removed.
   */
  async retireForMove(pattern: string, namespace: MemoryNamespace, scope: MemoryScopeRef): Promise<string[]> {
    const ids = this.db.deactivateMemoriesByPatternInScope(pattern, namespace, scope.type, scope.id);
    if (this.memoryGraphStore) {
      try {
        this.memoryGraphStore.deactivateByIds(ids);
      } catch (err: unknown) {
        this._reportMirrorParityLoss('deactivate', `${ids.length} id(s) for a move`, err);
        throw err;
      }
    }
    return ids;
  }

  /**
   * Name the stored copy as the successor of a move's retired original, in both
   * stores, so the original reads as replaced rather than removed. The lineage is
   * recorded whatever the copy's tier: the retirement itself was decided by the move,
   * this only says where the fact went.
   */
  markMoved(ids: string[], successorId: string): void {
    this.db.markReplaced(ids, successorId);
    if (this.memoryGraphStore) {
      const memoryGraph = this.memoryGraphStore;
      try {
        this.engineDb!.getDb().transaction(() => {
          // The copy may have no stub (the subject graph was off, or its mirror failed); the
          // originals' edges need one to move to, so it is carried from the legacy row first.
          if (!memoryGraph.getStub(successorId) && ids.some(id => memoryGraph.getStub(id) !== null)) {
            const copy = this.db.getMemory(successorId);
            if (copy) memoryGraph.ensureStubFrom(copy);
          }
          memoryGraph.markReplaced(ids, successorId);
        })();
      } catch (err: unknown) {
        this._reportMirrorParityLoss('supersede', `${ids.length} id(s) for a move`, err);
        throw err;
      }
    }
  }

  async deactivateByPattern(pattern: string, namespace?: MemoryNamespace | undefined): Promise<number> {
    const ids = this.db.deactivateMemoriesByPattern(pattern, namespace);
    // S5b'-c: mirror the deactivation onto the engine.db stubs (the authoritative
    // recall store under the read cutover) so the deleted content stops surfacing
    // there too — else `memory_delete` leaves the statement recallable via
    // engine.db, breaking the "deleted means gone" privacy promise. id-parity
    // bridge: the pattern is matched on legacy (plaintext), then the SAME ids are
    // reaped in engine.db (encrypted text can't be LIKE-matched). Gated on the
    // STORE existing (NOT the reversible subjectGraphEnabled write flag) — stubs are
    // durable, so a soft-delete must reap them whenever the store exists, else a stub
    // written during a flag-ON window resurrects on re-flip (matching purgeThread /
    // eraseByPattern).
    //
    // §0.1 (mirror P0): the reap is NOT swallowed. The whole fleet runs
    // memory_graph_reads=true (the canary instances and one customer instance since 2026-07-08), so a swallowed reap
    // leaves the "deleted" content still recallable from engine.db — a silent erasure
    // FAILURE, and not self-healing (a re-run finds the legacy rows already inactive
    // → ids=[] → the stub is never revisited). So a failed reap: (1) emits a hard,
    // monitorable [lynox:mirror-parity] CRITICAL marker (ops can alert on a silent
    // reap NOW), and (2) RE-THROWS so a caller that awaits can surface it.
    //
    // NOTE — this is loud only for a caller that AWAITS + propagates. As of the erasure
    // PR: `memory_delete` (the agent's SOFT curation path) awaits this and surfaces a
    // partial failure; the hard GDPR erase (MemoryFacade.delete) uses eraseByPattern, not
    // this method. A promotion retires its original through `retireForMove`, which keeps
    // the same posture: promotion is a MOVE (the fact survives at the target scope), so
    // its caller swallows a failure — a lingering old-scope stub is a duplicate, never a
    // privacy leak, and no half-erasure is falsely reported as done.
    if (this.memoryGraphStore) {
      try {
        this.memoryGraphStore.deactivateByIds(ids);
      } catch (err: unknown) {
        this._reportMirrorParityLoss('deactivate', `${ids.length} id(s) for pattern`, err);
        throw err;
      }
    }
    return ids.length;
  }

  /**
   * Records that the entity extraction for `memoryId` was refused only because a run held the
   * balance: the memory is stored, its graph entities are not, and nothing extracts them later
   * unless the memory is edited. One `metrics` row per memory (`metric_name` =
   * {@link KG_EXTRACTION_REFUSED_METRIC}, `scope_type` 'memory', `scope_id` the memory id,
   * `value` how often), so the gap can be counted and found again. No text is written.
   * Best-effort: a failed write never affects the memory write.
   */
  noteExtractionRefusedWithinBalance(memoryId: string): void {
    if (!memoryId) return;
    try {
      const prior = this.db.getMetric(KG_EXTRACTION_REFUSED_METRIC, 'memory', memoryId);
      const count = (prior?.value ?? 0) + 1;
      this.db.upsertMetric({ metricName: KG_EXTRACTION_REFUSED_METRIC, value: count, sampleCount: count, scopeType: 'memory', scopeId: memoryId });
    } catch { /* best-effort record */ }
  }

  /**
   * Erasure PR — PHYSICALLY delete every memory whose text matches `pattern`, in
   * BOTH stores (GDPR Art. 17 hard-delete). This is the terminal end of the Validity
   * axis: {@link deactivateByPattern} is the SOFT state (`is_active = 0` — the row,
   * its text and embedding persist and ride backup/migration-export); erase is the
   * TERMINAL state (the row is gone). `memory_delete` and the UI delete route here;
   * a supersede/re-scope (memory_update, memory_promote, a bulk-doc reconcile) stays
   * soft.
   *
   * Matching is by pattern + namespace ONLY — deliberately NOT scope-filtered. On the
   * live corpus 863/893 rows sit under the degenerate `context:http-api` transport
   * scope, so a scope-filtered erase would match zero rows and silently fail to forget
   * exactly the content it must (scope-aware erase waits on the Wave-3 namespace fix).
   * {@link AgentMemoryDb.findMemoryIdsByPattern} also matches `is_active = 0` rows, so a
   * previously soft-deleted fact's residue is caught too.
   *
   * The engine.db recall mirror is reaped FIRST, legacy (the plaintext id source) LAST —
   * the order is load-bearing for recoverability. The ids can only be re-derived from
   * the legacy PLAINTEXT (`findMemoryIdsByPattern` LIKE-matches text; engine.db text is
   * encrypted). If legacy were purged first and the engine.db reap then threw, a retry's
   * pattern match would find the legacy rows already gone (ids=[]) and NEVER revisit the
   * surviving — still recallable, on the read-flipped fleet — engine.db stub: a permanent,
   * silent GDPR failure. Reaping engine.db first means a failure leaves legacy intact, so
   * a retry re-derives the same ids and self-heals; it also clears the recall-authoritative
   * store (what `memory_graph_reads=true` reads) before the backup-only legacy store. On a
   * failed engine.db reap it reuses §0.1's loud contract — a monitorable
   * `[lynox:mirror-parity] CRITICAL` marker (with the ids, for reconciliation) + a
   * RE-THROW, so an awaiting caller fails the delete instead of reporting a false success.
   * The legacy purge cascade reaps mentions, relations, supersedes and orphan entities.
   *
   * engine.db residue, closed: `purgeMemories` reaps the relationships SOURCED
   * from the erased memories in the same step, and — inside the same transaction — hands
   * every subject they were linked to the orphan-subject reaper installed in the
   * constructor, which deletes the ones NOTHING else references (verb layer, knowledge
   * entries, thread anchor, records, detail rows — `SubjectStore.referenceReason`). So the
   * plaintext `name` a minted subject carried goes with the memory that minted it, while a
   * subject anything else still holds survives. A reaper failure aborts the whole engine.db
   * step, which this method's re-throw contract below already makes retryable.
   *
   * Returns the number of memories matched + erased.
   */
  async eraseByPattern(pattern: string, namespace?: MemoryNamespace | undefined): Promise<number> {
    const ids = this.db.findMemoryIdsByPattern(pattern, namespace);
    if (ids.length === 0) return 0;

    if (this.memoryGraphStore) {
      try {
        this.memoryGraphStore.purgeMemories(ids);
      } catch (err: unknown) {
        // Legacy is still intact here (not yet purged), so this is fully retryable.
        const sample = ids.slice(0, 20).join(',');
        this._reportMirrorParityLoss('erase', `${ids.length} id(s): ${sample}${ids.length > 20 ? ',…' : ''}`, err);
        throw err;
      }
    }
    this.db.purgeMemoriesByIds(ids);
    return ids.length;
  }

  async updateMemoryText(
    oldText: string, newText: string, namespace: MemoryNamespace, scope: MemoryScopeRef,
  ): Promise<boolean> {
    return (await this.updateMemoryTextReporting(oldText, newText, namespace, scope)).changed;
  }

  /**
   * {@link updateMemoryText}, with what its re-extraction created: the count a derived write's
   * outcome row carries (`derived#memory_update`, 660a-3).
   */
  async updateMemoryTextReporting(
    oldText: string, newText: string, namespace: MemoryNamespace, scope: MemoryScopeRef,
  ): Promise<{ changed: boolean; created: KnowledgeCreatedCounts }> {
    const created = noneCreated();
    // Re-embed the new text so the persisted vector matches it. Without this the
    // memory keeps embed(oldText) while its text is new, so `findSimilarMemories`
    // scores the changed memory against a stale vector (recall silently wrong).
    const embedding = await this.embeddingProvider.embed(newText);
    const id = this.db.updateMemoryText(oldText, newText, namespace, embedding);
    if (!id) return { changed: false, created };

    // Privacy/recall parity: refresh the engine.db stub's text + embedding under the
    // WRITE flag (subject_graph_enabled) — NOT the read flag — so a correction/redaction
    // made during the dual-write window (write-on, read-off, e.g. cat's soak) is present
    // in engine.db when reads flip on, instead of recall serving the stale pre-edit text
    // (the same divergence the deactivate/consolidate mirrors close). No-op when the memory
    // has no stub; isolated so a mirror failure never fails the legacy edit.
    if (this.subjectGraphEnabled && this.memoryGraphStore) {
      try {
        this.memoryGraphStore.updateStubText(id, newText, embedToBlob(embedding));
      } catch (err: unknown) {
        process.stderr.write(
          `[lynox:subject-graph] text-edit mirror failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }

    // Re-extract for the corrected text. Under the read cutover (S5b'-b) the re-extraction
    // re-resolves the subject linkage and re-upserts the stub; pre-cutover: the legacy
    // mention path, unchanged. The stub's TEXT is already refreshed above under the write
    // flag, independent of this read-gated (cost-bearing) re-extraction.
    // The re-extraction is a metered LLM call on the (managed pool) key — gate it and
    // debit its cost exactly like store(). Previously it ran unconditionally: an undebited
    // managed spend that survived credit exhaustion and was injection-loopable via the
    // `update_memory` tool. The text update itself (above) is local + always applies; only
    // the LLM re-extraction is credit-gated, so an exhausted tenant's edit still lands.
    // Under the read cutover the re-extraction may run V2; before it, only V1.
    const cutover = this.memoryReadsActive && this.subjectStore !== null && this.relationshipStore !== null && this.memoryGraphStore !== null;
    const extractGate = this._extractionCallsModel(newText, namespace, cutover)
      ? await fireBeforeRunGate(this.meteredHost, 'fast')
      : null;
    const extractionAllowed = !extractGate || extractGate.blockedReason === null;
    if (extractGate?.refusedWithinBalance === true) this.noteExtractionRefusedWithinBalance(id);
    if (this.memoryReadsActive && this.subjectStore && this.relationshipStore && this.memoryGraphStore) {
      const createdAt = this.db.getMemoryCreatedAt(id);
      // Slice B: keep the memory's project/client anchor across a text edit — resolve
      // its SOURCE thread's anchor (not the current thread; this is an edit, not a new
      // write) so re-extraction doesn't silently revert the primary subject to the heuristic.
      const threadAnchorSubjectId = this._readThreadAnchor(this.db.getMemorySourceThread(id));
      const extracted = await this._extractAndPersistToSubjects(newText, namespace, scope, id, embedding, undefined, [], createdAt, extractionAllowed, threadAnchorSubjectId, created);
      if (extractGate && this.meteredHost && extracted.costUsd) {
        reportMeteredCost(this.meteredHost, extractGate.runId, extracted.costUsd, 'fast');
      }
    } else if (extractionAllowed) {
      const extraction = await extractEntities(newText, namespace, this._modelClient());
      if (extractGate && this.meteredHost && extraction.costUsd) {
        reportMeteredCost(this.meteredHost, extractGate.runId, extraction.costUsd, 'fast');
      }
      for (const ext of extraction.entities) {
        const entity = await this.entityResolver.resolve(ext.name, ext.type, [scope], { createIfMissing: true, onCreate: () => { created.entities++; } });
        if (entity) this.db.createMention(id, entity.id);
      }
    }

    return { changed: true, created };
  }

  // === Maintenance ===

  async gc(options?: { dryRun?: boolean | undefined }): Promise<KnowledgeGcResult> {
    const result = this.db.gc(options?.dryRun ?? false);
    // S5b'-c: under the MIRROR flag, also GC the engine.db stub store (the recall
    // authority) so superseded/dead stubs don't linger in recall. Real GC only
    // (dry-run touches nothing). Isolated — a mirror failure never fails legacy GC.
    if (!options?.dryRun && this.subjectGraphEnabled && this.memoryGraphStore) {
      try {
        this.memoryGraphStore.gcInactiveStubs();
      } catch (err: unknown) {
        process.stderr.write(
          `[lynox:subject-graph] gc mirror failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }
    return result;
  }

  async stats(): Promise<KnowledgeGraphStats> {
    if (this.subjectGraphEnabled && this.subjectStore && this.relationshipStore) {
      try {
        return {
          // Entities + relations are mirrored into the subject-graph (S1b/S1c), so
          // they count from there. MEMORIES are NOT migrated in S1 — the engine.db
          // `memories` table holds only a provenance STUB, and only for memories that
          // resolved a subject (knowledge-layer store(): no subject → no stub). Counting
          // it would undercount + skew the legacy memory-gc consolidation trigger, so
          // memoryCount stays on the legacy authority until the memory sprint.
          memoryCount: this.db.getActiveMemoryCount(),
          entityCount: this.subjectStore.count({ kinds: ENTITY_MAPPABLE_SUBJECT_KINDS }),
          relationCount: this.relationshipStore.count(),
          communityCount: 0,
        };
      } catch (err: unknown) { this._logReadFallback('stats', err); }
    }
    return {
      memoryCount: this.db.getActiveMemoryCount(),
      entityCount: this.db.getEntityCount(),
      relationCount: this.db.getRelationCount(),
      communityCount: 0,
    };
  }

  // === Metrics ===

  getMetrics(metricName?: string | undefined, window?: MetricWindow | undefined): MetricRecord[] {
    // S5b'-c: KPI metrics now live on history.db (RunHistory), moved off the legacy
    // agent-memory.db. A null runHistory (no-history KnowledgeLayer / older tests)
    // means no KPI engine ran, so there are no metrics to read.
    if (!this.runHistory) return [];
    return this.runHistory.getMetrics(metricName, window).map(r => ({
      id: r.id, metricName: r.metric_name,
      scopeType: r.scope_type, scopeId: r.scope_id,
      value: r.value, sampleCount: r.sample_count,
      window: r.window as MetricWindow, computedAt: r.computed_at,
    }));
  }

  // === Intelligence Layer ===

  /** Run KPI computation. Called periodically by engine. */
  runIntelligence(): void {
    if (!this.kpiEngine) return;
    try {
      this.kpiEngine.computeKPIs();
    } catch { /* non-critical */ }
  }

  /** Provide feedback on retrieved memories. */
  feedbackOnRetrieval(memoryIds: string[], signal: 'useful' | 'wrong'): void {
    // Wave 0 (memory_scoring_v2): the auto-confirm loop is the self-reinforcement
    // engine — session.ts fires this with a hard-coded 'useful' on every run
    // success, relevance-blind (PRD §2.2). Suppress the confirm side entirely; the
    // 'wrong'/penalize side (a genuine correction, which only lowers) stays live.
    if (this.memoryScoringV2 && signal === 'useful') return;
    for (const id of memoryIds) {
      if (signal === 'useful') this.db.confirmMemory(id);
      else this.db.penalizeMemory(id);
      // S5b recall parity: mirror the confidence delta onto the engine.db stub.
      this._mirrorConfidence(id, signal === 'useful' ? 'confirm' : 'penalize');
    }
  }

  /**
   * Mirror a confidence-affecting mutation (dedup confirm / retrieval feedback) onto
   * the engine.db memory stub so recall (S5b) scores the SAME confirmation_count /
   * confidence as legacy. Gated on the dual-write mirror flag (subject_graph_enabled)
   * — NOT the read flag — so the history is present when reads flip on. Fully
   * isolated: a mirror failure is swallowed (legacy stays authoritative). Heavy
   * dedup/consolidation/gc write-porting stays legacy through S5b'.
   */
  private _mirrorConfidence(memoryId: string, kind: 'confirm' | 'penalize'): void {
    if (!this.subjectGraphEnabled || !this.memoryGraphStore) return;
    try {
      if (kind === 'confirm') this.memoryGraphStore.bumpConfirmation(memoryId);
      else this.memoryGraphStore.penalizeConfidence(memoryId);
    } catch (err: unknown) {
      process.stderr.write(
        `[lynox:subject-graph] confidence mirror (${kind}) failed for ${memoryId}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  /**
   * Memory Foundation Wave 2 — emit one write-trust DECISION to the shadow sink, gated on
   * the measurement flag (`retrievalShadowLog`) INDEPENDENTLY of enforcement, so the gate's
   * blast-radius is measurable before the enforcement flag flips (shadow-first). Fire-and-
   * forget, text-free (opaque row id + tiers only — the emit sites sit next to PII-bearing
   * memory text; see `memory-write-decision-log.ts`).
   */
  private _emitWriteDecision(
    decision: WriteDecision,
    newTier: ProvenanceKind,
    existingTier: ProvenanceKind,
    existingId: string,
    namespace: MemoryNamespace,
  ): void {
    if (!this.retrievalShadowLog) return;
    void appendMemoryWriteDecisionLog({
      ts: Date.now(), decision, newTier, existingTier,
      enforced: this.memoryWriteTrustGate, existingId, namespace,
    });
  }

  /**
   * Report that `AgentMemoryDb.supersedMemory` REFUSED a retire the caller's own decision
   * had already cleared — the observable of a legacy/engine.db tier disagreement.
   *
   * `existingTier` is deliberately the tier the BACKSTOP compared (read from
   * agent-memory.db), not the one the decision used. The decision's side is already on
   * record: a refusal is by construction preceded by this write's `supersede`/`tier-raise`
   * line for the same `existingId`, and that line carries the recall row's tier. Emitting
   * the same side twice would log the disagreement as an agreement, which is what the first
   * cut of this did. Reading it back is one indexed lookup on a path that only runs when the
   * two stores have already disagreed.
   *
   * Emits nothing if the row cannot be read: the backstop's own guard needs BOTH rows to
   * exist before it can refuse, so an unreadable row means something else changed underneath
   * us, and a fabricated tier is worse than a missing line in a sink whose only job is to
   * count. There is no honest placeholder — every `ProvenanceKind` asserts a trust level.
   */
  private _emitBackstopRefusal(newTier: ProvenanceKind, existingId: string, namespace: MemoryNamespace): void {
    const authoritative = this.db.getMemory(existingId)?.source_type;
    if (authoritative === undefined) return;
    this._emitWriteDecision('backstop-refused', newTier, authoritative as ProvenanceKind, existingId, namespace);
  }

  /**
   * Report the tier disagreements a supersession mirror COMPARED AND SAW — the runtime
   * observable that used to be missing, where the mirror refused with a bare `return` and
   * told no one.
   *
   * "Compared" is the limit, and it is narrower than "every mirror": the consolidation mirror
   * in {@link consolidateMemories} passes no `newTier` at all, so it runs no comparison and
   * can report nothing. Its keeper-sort ranks tiers inside agent-memory.db, which is exactly
   * the store a stub can drift from — so that path is a known blind spot, not a covered one.
   *
   * Reporting is ALL this does. The retire went through (see
   * {@link MemoryGraphStore.markSuperseded} for why a mirror cannot be a gate), so unlike
   * {@link _emitBackstopRefusal} there is no write here that was stopped — which is exactly
   * why the two get different decision names. Takes the tiers from the store's own return
   * rather than re-reading the stub: the read would happen after the retire and after the
   * transaction, so it could only ever agree with itself.
   */
  private _emitMirrorDivergences(diverged: readonly MirrorTierDivergence[], namespace: MemoryNamespace): void {
    for (const d of diverged) {
      this._emitWriteDecision('mirror-tier-diverged', d.newTier, d.stubTier, d.existingId, namespace);
    }
  }

  /**
   * P1b — raise a deduped row's trust tier via SUPERSEDE-NOT-MUTATE. Stores the fresh
   * higher-trust row (write-once evidence intact), retires the old lower-trust one
   * (`canSupersede(new, old)` holds → the backstop passes), and carries forward the old
   * row's confirmation_count so the raise doesn't drop accumulated confirmations vs today's
   * no-op-confirm (`createMemory` hardcodes 0). Skips contradiction detection (a near-dup of
   * the retired row). Reversible pre-GC (un-retire the tombstone until `gc()` reaps it — the
   * same soft-delete semantics as every supersede here); NO evidence overwrite → the
   * Wave-1 re-derivable-tier invariant holds. Done inline (not via `store()` recursion, which
   * would re-enter dedup and re-find the same ≥0.95 row).
   *
   * Returns the fresh row's id, or **null when the backstop refused the retire** — in which
   * case NOTHING happened: the transaction is rolled back, no row, no edge, no confirmation
   * transfer, no mirror. The caller then takes the plain dedup no-op path, which is the same
   * outcome as `wouldRaise === false`.
   *
   * The refusal is REACHABLE, and the parenthetical above ("`canSupersede(new, old)` holds →
   * the backstop passes") is exactly why it must be handled rather than assumed away: the
   * caller computes `wouldRaise` from `candidate.source_type` as the RECALL returned it —
   * engine.db under the S5b read cutover — while the backstop reads the tier of the same id
   * from agent-memory.db. When the two stores disagree about a row's tier, so do the two
   * checks. Half-applying the raise then leaves two active rows of one fact, a supersedes
   * edge claiming a retire that never ran, the old row's confirmations copied onto a row that
   * did not replace it, and `_mirrorTierRaise` retiring the engine.db stub whose legacy twin
   * is still active. All-or-nothing is the only shape with no wrong intermediate state.
   */
  private _raiseTier(
    candidate: ScoredMemoryRow,
    text: string,
    namespace: MemoryNamespace,
    scope: MemoryScopeRef,
    derivedTier: ProvenanceKind,
    embeddingModel: string,
    embedding: number[],
    options: {
      sourceRunId?: string | undefined;
      sourceThreadId?: string | undefined;
      sourceChannel?: string | undefined;
      sourceUntrusted?: boolean | undefined;
      sourceToolName?: string | undefined;
    } | undefined,
  ): string | null {
    let newId: string;
    try {
      newId = this.db.transaction(() => {
        const id = this.db.createMemory({
          text, namespace, scopeType: scope.type, scopeId: scope.id,
          sourceRunId: options?.sourceRunId, sourceThreadId: options?.sourceThreadId,
          sourceType: derivedTier, sourceToolName: options?.sourceToolName,
          sourceChannel: options?.sourceChannel, sourceUntrusted: options?.sourceUntrusted,
          embeddingModel, provider: this.embeddingProvider.name, embedding,
        });
        // The new row must exist BEFORE this call: the backstop looks both tiers up by id and
        // short-circuits (`existing && incoming`) when either row is missing, so retiring
        // first would make it silently pass. Order is load-bearing, not stylistic.
        if (!this.db.supersedMemory(candidate.id, id, { trustGate: true })) throw TIER_RAISE_REFUSED;
        this.db.repointRelations(candidate.id, id);
        this.db.createSupersedes(id, candidate.id, 'tier-raise');
        this.db.addConfirmations(id, candidate.confirmation_count);
        return id;
      });
    } catch (err: unknown) {
      if (err !== TIER_RAISE_REFUSED) throw err;
      this._emitBackstopRefusal(derivedTier, candidate.id, namespace);
      return null;
    }
    this._mirrorTierRaise(candidate, newId, text, namespace, scope, derivedTier, embeddingModel, embedding, options);
    return newId;
  }

  /**
   * Mirror a P1b tier-raise onto engine.db (dual-write gate): retire the old stub + insert
   * the fresh stub carrying the old row's subject linkage + confirmation count, so recall
   * under the S5b cutover sees the RAISED row and not the retired one. Isolated — a mirror
   * failure never affects the authoritative legacy raise (already committed).
   */
  private _mirrorTierRaise(
    candidate: ScoredMemoryRow,
    newId: string,
    text: string,
    namespace: MemoryNamespace,
    scope: MemoryScopeRef,
    derivedTier: ProvenanceKind,
    embeddingModel: string,
    embedding: number[],
    options: {
      sourceRunId?: string | undefined;
      sourceChannel?: string | undefined;
      sourceUntrusted?: boolean | undefined;
      sourceToolName?: string | undefined;
    } | undefined,
  ): void {
    if (!this.subjectGraphEnabled || !this.memoryGraphStore) return;
    const memoryGraph = this.memoryGraphStore;
    const diverged: MirrorTierDivergence[] = [];
    try {
      const oldSubject = memoryGraph.getStub(candidate.id)?.subject_id ?? null;
      const oldMentions = memoryGraph.getLinkedSubjectIds(candidate.id);
      this.engineDb!.getDb().transaction(() => {
        const report = memoryGraph.markSuperseded(candidate.id, newId, { newTier: derivedTier });
        if (report) diverged.push({ ...report, existingId: candidate.id });
        memoryGraph.upsertStub({
          id: newId, text, namespace, scopeType: scope.type, scopeId: scope.id,
          subjectId: oldSubject,
          sourceRunId: options?.sourceRunId ?? null,
          sourceType: derivedTier,
          sourceToolName: options?.sourceToolName ?? null,
          sourceChannel: options?.sourceChannel ?? null,
          sourceUntrusted: options?.sourceUntrusted,
          embeddingModel,
          provider: this.embeddingProvider.name,
          embedding: embedToBlob(embedding),
          confirmationCount: candidate.confirmation_count,
        });
        if (oldMentions.length > 0) memoryGraph.linkSubjects(newId, oldMentions);
        // After the new stub exists: the relationships' source is a foreign key to it.
        memoryGraph.repointRelationships(candidate.id, newId);
      })();
      this._emitMirrorDivergences(diverged, namespace);
    } catch (err: unknown) {
      process.stderr.write(
        `[lynox:subject-graph] tier-raise mirror failed for ${newId}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  /** Consolidate similar memories within a scope. Returns count merged. */
  consolidateMemories(namespace: MemoryNamespace, scopeType: string, scopeId: string): number {
    // Inject the subject-agreement veto so the clusterer never merges two projects'
    // facts (cross-subject data loss — the same guard M1 added to supersede/dedup).
    // Pass the set-level primitives so each row is tokenized once, not per pair;
    // `undefined` keeps the DB method's default threshold.
    // Wave 0 (memory_scoring_v2): consolidation still MERGES duplicates (supersede),
    // but stops TRANSFERRING the victims' confirmation counts to the keeper — the
    // third confirmation-count feeder (PRD §2.2). `transferConfirmations=false`
    // skips the inline UPDATE and zeroes `victimConfirmations`, so the engine.db
    // `addConfirmations` mirror below is a natural no-op.
    const pairs = this.db.consolidateMemories(
      namespace, scopeType, scopeId, undefined,
      { tokenize: properNounTokens, disagree: subjectTokensDisagree },
      !this.memoryScoringV2,
      // Wave 2: tier-first keeper-sort so a low-trust duplicate can't win the merge and
      // retire a user truth. Flag off → legacy confirmation-count-then-length sort.
      this.memoryWriteTrustGate,
    );
    // S5b'-c: mirror every consolidation supersede + confirmation transfer onto the
    // engine.db stubs (the authoritative recall store under the cutover), else the
    // two stores diverge on the first GC — a consolidated-away duplicate stays
    // recallable from engine.db, and the keeper's confidence lags. Gated on
    // subjectGraphEnabled (the mirror writes stubs whenever it's on); one engine.db
    // transaction for atomicity; isolated so a mirror failure leaves the legacy
    // consolidation (already committed) standing. (Reads-flip reconcile residual as
    // in deactivateByPattern/purgeThread.)
    if (this.subjectGraphEnabled && this.memoryGraphStore && pairs.length > 0) {
      const memoryGraph = this.memoryGraphStore;
      try {
        this.engineDb!.getDb().transaction(() => {
          // A keeper written before the subject graph has no stub; the duplicate's edges need one
          // to move to. It is carried from the legacy row, whose confirmation count already holds
          // every transfer of this run, so a stub written here takes no further additions.
          const written = new Set<string>();
          for (const p of pairs) {
            if (memoryGraph.getStub(p.victimId) && !memoryGraph.getStub(p.keeperId)) {
              const keeper = this.db.getMemory(p.keeperId);
              if (keeper && memoryGraph.ensureStubFrom(keeper)) written.add(p.keeperId);
            }
            memoryGraph.markSuperseded(p.victimId, p.keeperId, { carryRelationships: true });
            if (!written.has(p.keeperId)) memoryGraph.addConfirmations(p.keeperId, p.victimConfirmations);
          }
        })();
      } catch (err: unknown) {
        process.stderr.write(
          `[lynox:subject-graph] consolidation mirror failed: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }
    return pairs.length;
  }
}

// ── Subject-graph read mappers, on any store ────────────────────
// Module functions so a reader without a layer (the data export while the graph is switched
// off) maps the subject graph exactly as the layer does.

/**
 * The subject-graph read of the entity list: maps Subjects back to the stable
 * `EntityRecord` DTO, dropping kinds with no KG equivalent (service/other).
 * Without `q` the store cuts the page (`listSubjectPage`), so no page builds every subject in
 * memory; SQLite still orders all rows of the kinds for each page, so a walk over every entity
 * uses {@link listSubjectEntitiesAfterOn} instead. With `q` the match runs here, on all rows of
 * the kind, since the name and alias match is case-insensitive beyond ASCII, which the query
 * cannot do.
 * Filter order: kind (`type`) → name/alias substring (`q`) → offset/limit slice → mention-count
 * backfill. Rows come `updated_at DESC`, ties by `id`;
 * the legacy path orders by `mention_count DESC`, so browse ORDER still differs from
 * legacy, but `mentionCount` is now the real memory_subjects link count (batched via
 * {@link SubjectStore.getMentionCounts}), not a hardcoded 0.
 */
export function listSubjectEntitiesOn(
  store: SubjectStore,
  opts?: { type?: string | undefined; q?: string | undefined; limit?: number | undefined; offset?: number | undefined },
): EntityRecord[] {
  // A `type` from the legacy KG vocabulary maps to a subject kind; one that maps
  // to nothing (concept/location/collection) yields no rows.
  const kindFilter = opts?.type ? entityTypeToSubjectKind(opts.type) : null;
  if (opts?.type && !kindFilter) return [];
  const offset = Math.max(opts?.offset ?? 0, 0);
  const q = opts?.q?.trim().toLowerCase();
  let page: EntityRecord[];
  if (!q && opts?.limit !== undefined) {
    const kinds = kindFilter ? [kindFilter] : ENTITY_MAPPABLE_SUBJECT_KINDS;
    page = store.listSubjectPage({ kinds, limit: opts.limit, offset })
      .map(r => subjectRowToEntityRecord(r))
      .filter((e): e is EntityRecord => e !== null);
  } else {
    const rows = store.listSubjects(kindFilter ? { kind: kindFilter } : undefined);
    let mapped = rows
      .map(r => subjectRowToEntityRecord(r))
      .filter((e): e is EntityRecord => e !== null);
    if (q) {
      mapped = mapped.filter(e =>
        e.canonicalName.toLowerCase().includes(q) ||
        e.aliases.some(a => a.toLowerCase().includes(q)),
      );
    }
    const limit = opts?.limit ?? mapped.length;
    page = mapped.slice(offset, offset + limit);
  }
  // Populate the real mention count (memory_subjects links) — the subject path
  // otherwise reports 0 for every entity (the "0× Erwähnungen" bug). Counted for
  // the returned page ONLY: bounded against the SQLite variable cap on a large
  // graph, and no wasted counting of rows we slice away.
  const counts = store.getMentionCounts(page.map(e => e.id));
  for (const e of page) e.mentionCount = counts.get(e.id) ?? 0;
  return page;
}

/**
 * The subject-graph entities after the entity `after` (by id; `null` starts at the first), `limit`
 * at most, with their mention counts: the walk the data export takes over every entity. Each call
 * reads one page by key, so the walk is linear in the number of subjects.
 */
export function listSubjectEntitiesAfterOn(store: SubjectStore, after: string | null, limit: number): EntityRecord[] {
  const page = store.listSubjectsAfter({ kinds: ENTITY_MAPPABLE_SUBJECT_KINDS, after, limit })
    .map(r => subjectRowToEntityRecord(r))
    .filter((e): e is EntityRecord => e !== null);
  const counts = store.getMentionCounts(page.map(e => e.id));
  for (const e of page) e.mentionCount = counts.get(e.id) ?? 0;
  return page;
}

/** Map a Subject row to the stable `EntityRecord` DTO, or null when the kind has no KG equivalent. */
export function subjectRowToEntityRecord(row: SubjectListRow, mentionCount = 0): EntityRecord | null {
  const entityType = subjectKindToEntityType(row.kind);
  if (!entityType) return null;
  let aliases: string[];
  try {
    const parsed: unknown = JSON.parse(row.aliases || '[]');
    aliases = Array.isArray(parsed) ? parsed.filter((a): a is string => typeof a === 'string') : [];
  } catch {
    aliases = [];
  }
  return {
    id: row.id,
    canonicalName: row.name,
    entityType,
    aliases,
    description: '',
    scopeType: 'global',
    scopeId: 'global',
    mentionCount,
    firstSeenAt: row.created_at,
    lastSeenAt: row.updated_at,
  };
}

/** Map a relationship row to the stable `RelationRecord` DTO. */
export function relRowToRelationRecord(r: RelationshipRow): RelationRecord {
  return {
    fromEntityId: r.from_subject_id,
    toEntityId: r.to_subject_id,
    relationType: r.kind,
    description: r.description,
    confidence: r.confidence,
    sourceMemoryId: r.source_memory_id ?? '',
    createdAt: r.created_at,
  };
}

/** Map a legacy relation row read for the data export to the `RelationRecord` DTO, its retired-source mark kept. */
export function legacyRelationForExport(r: RelationRow & { source_deleted: 0 | 1 }): RelationRecord & { sourceDeleted: boolean } {
  return {
    fromEntityId: r.from_entity_id,
    toEntityId: r.to_entity_id,
    relationType: r.relation_type,
    description: r.description,
    confidence: r.confidence,
    sourceMemoryId: r.source_memory_id ?? '',
    createdAt: r.created_at,
    sourceDeleted: r.source_deleted === 1,
  };
}
