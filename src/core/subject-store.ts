import { randomUUID } from 'node:crypto';
import { channels } from './observability.js';
import type Database from 'better-sqlite3';
import type { EngineDb } from './engine-db.js';
import { UndecryptableTextError } from './engine-db.js';
import type { EntityType } from '../types/index.js';

/**
 * SubjectStore — the S1 write/read layer over the engine.db subject graph
 * (Foundation Rework v2). It owns `subjects` + the person/organization detail
 * tables, and is the converged `findOrCreate` dedup entry point for that graph
 * (`idx_subjects_canonical` is the structural backstop). S1b uses it as the
 * target of an ADDITIVE mirror of the KnowledgeLayer extraction — the legacy
 * `agent-memory.db` inline find-or-create and the standalone `EntityResolver`
 * still run and stay AUTHORITATIVE; converging/retiring those two divergent
 * legacy dedup paths onto this one is deferred to the read-migration (S1d) +
 * the data migration (S2).
 *
 * Encryption boundary (S0 D2/D4): `subjects.name` stays PLAINTEXT — the canonical
 * dedup index is on `LOWER(name)`, so GCM ciphertext would defeat dedup. The
 * sensitive detail columns `people.email`/`people.phone` go through
 * `EngineDb.enc()`/`dec()` (a net-new at-rest protection — the legacy
 * agent-memory.db/datastore.db stores are plaintext today).
 *
 * S1a ships these classes UNWIRED — nothing calls them in the live path yet; the
 * flag-gated wiring lands in S1b.
 */

export const KNOWN_SUBJECT_KINDS = [
  'person', 'organization', 'engagement', 'product', 'service', 'other',
] as const;
export type SubjectKind = (typeof KNOWN_SUBJECT_KINDS)[number];

/**
 * The three faces of the DataStore ⇄ subject-graph bridge for a `subject`-typed
 * column (Record-on-spine). One cohesive dependency the engine injects:
 *  - `resolve` (WRITE)   — create-or-get: a row's name → a real `subject_id`, via
 *    the graph's converged `findOrCreate` dedup. Used on insert (R1).
 *  - `find`    (FILTER)  — get-ONLY: an existing `subject_id` for a name, or null.
 *    Translates a name filter operand → id WITHOUT minting a subject (R1.5).
 *  - `name`    (DISPLAY) — a `subject_id` → its display name, or null when purged.
 *    Hydrates query results back to names instead of raw UUIDs (R1.5).
 *
 * An arbitrary kind string is narrowed against {@link KNOWN_SUBJECT_KINDS} with a
 * defensive floor to `person` (the tool contract already restricts a column's
 * subjectKind to the name-deduped set). `resolve`/`find` share the graph's default
 * owner scope so the filter side finds exactly what the write side created.
 * Exported as a tiny factory so the wiring is unit-testable without booting the
 * engine; the engine only ever `setSubjectBridge(makeSubjectColumnBridge(store))`.
 */
/**
 * What {@link SubjectStore.findOrCreate} can answer. A discriminated union on purpose:
 * under `strictest` every caller must narrow, so adding the ambiguous arm made the
 * compiler enumerate the call sites instead of leaving them to be found by hand.
 *
 * The `ambiguous` arm is not an error and not a miss. It says the surface form does not
 * identify anything — several subjects legitimately answer to it — which is a fact about
 * the NAME, not a failure of the lookup. What to do about it is the caller's to decide,
 * because only the caller knows whether it can ask a human, skip a link, or fail.
 */
export type SubjectResolution =
  | { ambiguous: false; id: string; created: boolean }
  | { ambiguous: true; candidateIds: readonly string[] };

/**
 * The error a NON-interactive caller throws or logs. It carries NO names: several callers
 * write `err.message` to stderr under an explicit data-minimisation promise (`crm.ts`:
 * "Contact name omitted from the log — it is plaintext PII"), and a message naming the
 * colliding contacts breaks exactly that promise. The count diagnoses; the names belong
 * only where a human is being asked to choose.
 */
export function ambiguityError(kind: string, candidateIds: readonly string[]): Error {
  return new Error(`this name matches ${String(candidateIds.length)} ${kind} entries — it does not identify one`);
}

/**
 * Narrows any of the three resolvers' returns to the ambiguous arm. A shared guard rather
 * than an inline `'ambiguous' in r` at each call site, because the three return DIFFERENT
 * shapes (`findOrCreateEngagement` has no ambiguous arm at all — an engagement's identity
 * is provider×client×period, not its name) and a structural check that works for one does
 * not narrow the others.
 */
export function isAmbiguousResolution(r: unknown): r is { ambiguous: true; candidateIds: readonly string[] } {
  return typeof r === 'object' && r !== null
    && 'ambiguous' in r && (r as { ambiguous: unknown }).ambiguous === true;
}

/**
 * The sentence shown when a human or an agent is being asked to disambiguate. This one
 * NAMES the candidates, because that is the point: a bare "ambiguous" leaves the asker
 * guessing which two things collided. Use it where the text is DISPLAYED, never on a path
 * that logs — see {@link ambiguityError}.
 *
 * Names are KG-extracted from untrusted content, so each is stripped of Unicode
 * format/invisible characters and whitespace-collapsed before display — the same
 * treatment the merge tool's approval prompt applies, and for the same reason: this text
 * is read by a model and a human, and a crafted name must not be able to inject into it.
 */
export function describeAmbiguity(store: SubjectStore, name: string, candidateIds: readonly string[]): string {
  const clip = (n: string): string => n.replace(/\p{Cf}/gu, '').replace(/\s+/gu, ' ').trim().slice(0, 60);
  const names = candidateIds
    .map(id => store.getSubject(id)?.name)
    .filter((n): n is string => typeof n === 'string')
    .map(clip);
  const list = names.length > 0 ? names.join(', ') : `${String(candidateIds.length)} entries`;
  return `"${clip(name)}" matches more than one entry (${list}). Use the full name to say which one.`;
}

export interface SubjectColumnBridge {
  resolve(name: string, kind: string): string | null;
  /**
   * EVERY subject id this name could mean: `[]` (nobody carries it), `[id]`
   * (unambiguous), or several (the name is shared). Deliberately a set rather than
   * one id — see {@link makeSubjectColumnBridge}.
   */
  findAll(name: string, kind: string): string[];
  /**
   * The subject {@link resolve} would bind this name to, without creating one: the read half of
   * the same lookup (`SubjectStore.resolveForCreate`), its normalized fallback included. `null`
   * when `resolve` would create a subject or the name is ambiguous. Absent on a bridge that has
   * no such lookup; the caller then falls back to {@link findAll}.
   */
  existing?(name: string, kind: string): string | null;
  name(id: string): string | null;
}

export function makeSubjectColumnBridge(subjectStore: SubjectStore): SubjectColumnBridge {
  const narrow = (kind: string): SubjectKind =>
    (KNOWN_SUBJECT_KINDS as readonly string[]).includes(kind) ? (kind as SubjectKind) : 'person';
  return {
    // WRITE path. An ambiguous name binds NOTHING — but it returns null rather than
    // throwing, because this module already states what a resolve failure means and the
    // call site is written for exactly that: "a resolve FAILURE → store null (unlinked),
    // NOT the raw name". Throwing loses the WHOLE RECORD instead of just the link, since
    // `insertRecords` catches per record — measured: two records in, one landed, the
    // other's unrelated columns gone with it. The record keeps its data and carries no
    // subject edge, which is the honest outcome when no identity is known, and the skip
    // is counted so it is not silent.
    resolve: (name, kind) => {
      const k = narrow(kind);
      const r = subjectStore.findOrCreate({ kind: k, name });
      if (r.ambiguous) {
        channels.subjectAmbiguous.publish({ kind: k, candidateCount: r.candidateIds.length });
        return null;
      }
      return r.id;
    },
    // A SET, because a single id cannot express what an ambiguous name means and every
    // single-value encoding of it is wrong in one polarity or the other. Collapsing an
    // ambiguous name to `null` let the caller substitute a sentinel that matches nothing:
    // right under `$eq`, but under `$neq`/`$nin` it reads "not equal to a thing that does
    // not exist" and matches EVERY row, so an exclusion silently stopped excluding.
    // Refusing outright is not the answer either — it fires for the polarity that was
    // already correct, and inside an `$or` one shared name fails the whole query.
    // The candidate set says exactly what is known: the caller filters to "any of these"
    // for the positive polarity and "none of these" for the negative, both faithful.
    findAll: (name, kind) => {
      const k = narrow(kind);
      const canonical = subjectStore.findCanonical(name, k);
      if (canonical) return [canonical.id];
      return subjectStore.findByAliasResolved(name, k).ids;
    },
    existing: (name, kind) => {
      const r = subjectStore.resolveForCreate({ kind: narrow(kind), name });
      return r.ambiguous ? null : r.row?.id ?? null;
    },
    name: (id) => subjectStore.getSubject(id)?.name ?? null,
  };
}

/**
 * Map a legacy KG `entity_type` to a Subject kind, or `null` when the entity is
 * NOT a subject. The S1b extraction mirror uses this to decide which extracted
 * entities become subjects: a `concept`/`location`/`collection` is knowledge-graph
 * metadata (a topic, a place, a data table) — not an actor/record the user shapes
 * — so it is dropped. Defensive on unknown inputs (the extractor is the boundary):
 *   person → person · organization → organization ·
 *   project → engagement (a scoped piece of work) · product → product ·
 *   concept | location | collection | unknown → null
 * Note: no KG `entity_type` maps to `service`, so this mirror never mints a
 * `service` subject — service name-dedup (NAME_DEDUP_KINDS) is forward-ready for
 * other producers (e.g. CRM in S1c), not exercised by the extraction path.
 */
export function entityTypeToSubjectKind(entityType: string): SubjectKind | null {
  switch (entityType) {
    case 'person': return 'person';
    case 'organization': return 'organization';
    case 'project': return 'engagement';
    case 'product': return 'product';
    default: return null;
  }
}

/**
 * Reverse of {@link entityTypeToSubjectKind} for the S1d read path: map a Subject
 * kind back to the legacy KG `entity_type` the `EntityRecord` DTO expects, or `null`
 * when the kind has no KG equivalent (`service`/`other` were never knowledge-graph
 * entities). `engagement → project` inverts the forward `project → engagement`. The
 * return type is tied to `EntityType` so a rename of its members breaks here.
 */
export function subjectKindToEntityType(
  kind: string,
): Extract<EntityType, 'person' | 'organization' | 'project' | 'product'> | null {
  switch (kind) {
    case 'person': return 'person';
    case 'organization': return 'organization';
    case 'engagement': return 'project';
    case 'product': return 'product';
    default: return null;
  }
}

/**
 * The subject kinds that map back to a legacy KG `entity_type` — the S1d read
 * surface. DERIVED from {@link subjectKindToEntityType} (single source of truth) so
 * the count predicate in `stats()` can never drift from the list-path's null-filter.
 */
export const ENTITY_MAPPABLE_SUBJECT_KINDS: readonly SubjectKind[] =
  KNOWN_SUBJECT_KINDS.filter(k => subjectKindToEntityType(k) !== null);

/**
 * The kinds the canonical-UNIQUE dedup guard covers (per `idx_subjects_canonical`).
 * MUST stay in sync with the index DDL predicate (engine-db.ts) + findCanonical's
 * kind-IN list. `engagement` (identity = provider×client×period) and `other`
 * (unstructured) are deliberately excluded — they are not name-identified.
 *
 * This is ALSO the set of kinds a name-resolved carrier may use: a DataStore
 * `subject` column resolves rows BY NAME (Record-on-spine R1), so it can only
 * offer kinds that dedup by name — offering `engagement`/`other` would mint a
 * fresh subject on every insert of the same name (the "same name → same id"
 * promise silently breaks). `data_store_create` derives its allowed subjectKinds
 * from this array; keep it as the single runtime source of truth.
 */
export const NAME_DEDUPED_SUBJECT_KINDS = ['person', 'organization', 'product', 'service'] as const;
const NAME_DEDUP_KINDS: ReadonlySet<string> = new Set(NAME_DEDUPED_SUBJECT_KINDS);

/** The kinds {@link SubjectStore.findByNameAnyKind} probes by default: every kind a
 *  name can identify — the dedup kinds plus exact-name `engagement`; `other` is
 *  unstructured and stays out. */
const ANY_KIND_RESOLUTION_KINDS: readonly SubjectKind[] =
  [...NAME_DEDUPED_SUBJECT_KINDS, 'engagement'];

/** Leading generic project word (+ separator) stripped from an engagement name. */
const ENGAGEMENT_LEADING_GENERIC_RE = /^(?:projekt|project|projet)[\s:]+/iu;

/**
 * Canonicalize a subject name for dedup matching: trim, collapse internal
 * whitespace, strip trailing punctuation. For `engagement`, additionally strip a
 * leading generic project word so "Projekt Orion" and "Orion" resolve to the same
 * canonical (the original surface form is preserved separately as an alias). Pure
 * + deterministic; never returns empty (falls back to the trimmed input).
 */
export function normalizeSubjectName(kind: string, name: string): string {
  let n = name.trim().replace(/\s+/g, ' ').replace(/[.,;:!?]+$/u, '').trim();
  if (kind === 'engagement') {
    const stripped = n.replace(ENGAGEMENT_LEADING_GENERIC_RE, '').trim();
    if (stripped) n = stripped;   // keep "Projekt" alone (→empty) as-is
  }
  return n || name.trim();
}

export interface SubjectRow {
  id: string;
  kind: string;
  name: string;
  aliases: string;          // JSON array
  is_self: number;
  parent_id: string | null;
  status: string | null;
  owner_user_id: string;
  embedding: Buffer | null;
  archived_at: string | null;
  merged_into: string | null;   // v7: redirect pointer set by mergeSubjects on the duplicate
  created_at: string;
  updated_at: string;
}

/** A subject row as a list reads it: every column but the embedding. */
export type SubjectListRow = Omit<SubjectRow, 'embedding'>;

const SUBJECT_LIST_COLUMNS = 'id, kind, name, aliases, is_self, parent_id, status, owner_user_id, archived_at, merged_into, created_at, updated_at';

/** A row count or position as SQLite takes it: a whole number from 0 to the largest exact integer. */
function boundedCount(n: number): number {
  if (!Number.isFinite(n)) return n > 0 ? Number.MAX_SAFE_INTEGER : 0;
  return Math.min(Math.max(Math.trunc(n), 0), Number.MAX_SAFE_INTEGER);
}

export interface PersonDetail {
  email?: string | undefined;
  phone?: string | undefined;
  role?: string | undefined;
  type?: string | undefined;   // customer | lead | partner | employee | contact | other
}

export interface OrganizationDetail {
  domain?: string | undefined;
  vat_id?: string | undefined;
  country?: string | undefined;
  type?: string | undefined;   // customer | lead | partner | vendor | other
}

const DEFAULT_OWNER = 'system';

/**
 * Display name of the reserved self-person subject (the operator themselves).
 * The self-IDENTITY is the `is_self` flag on a `kind='person'` row — NOT this name
 * — so the reverse read (`taskDbRowToRecord`) maps any `is_self` assignee back to
 * the legacy sentinel `'user'` regardless of what this reads. The name only ever
 * shows in a subject listing; it is deliberately generic. See {@link SubjectStore.findSelfPerson}.
 */
export const SELF_PERSON_NAME = 'Me';

/**
 * Reserved owner scope for the singleton self-person, DISTINCT from {@link DEFAULT_OWNER}.
 * The canonical-dedup index keys on `(LOWER(name), kind, owner_user_id)` and ignores
 * `is_self`, so a self-person sharing an owner with the user's people would (a) collide
 * on the UNIQUE index against a same-named person and (b) let a named assignee merge into
 * the operator. Isolating the self node in its own owner scope structurally prevents both:
 * a person the user names 'Me' (DEFAULT_OWNER) and the operator-self (`SELF_OWNER`) are
 * separate rows, and a task assigned to that named 'Me' reads back as its name, not 'user'.
 */
const SELF_OWNER = '__self__';

// ── Retroactive merge (PR-C dedup) ────────────────────────────────
//
// Every engine.db column that holds a PLAIN (non-PK) subject_id FK — the ones a
// merge repoints wholesale from the duplicate onto the canonical. The 1:1 detail
// tables (people/organizations/… where subject_id IS the PK) are handled separately
// (COALESCE-merge), as are the junction tables (memory_subjects / subject_cooccurrences,
// composite PKs) whose repoint can collide. Table + column names here are STATIC
// literals. A merge ledger stores a copy of them, and that copy is read back from a
// file, so {@link isRepointTarget} holds it to this list before it reaches SQL.
interface RepointTarget { table: string; pkCol: string; column: string }
const REPOINT_TARGETS: readonly RepointTarget[] = [
  { table: 'memories',      pkCol: 'id',         column: 'subject_id' },
  // Durable Knowledge Substrate (DK.1): a subject merge repoints authored entries onto the
  // canonical + the merge ledger/rollback covers them. The v9 table always exists (engine.db
  // migrates unconditionally); when durable memory is off it is empty, so the repoint selects
  // zero rows and is a no-op — harmless, never pushed to the ledger.
  { table: 'knowledge_entries', pkCol: 'id',     column: 'subject_id' },
  { table: 'tasks',         pkCol: 'id',         column: 'subject_id' },
  { table: 'tasks',         pkCol: 'id',         column: 'assignee_subject_id' },
  { table: 'triggers',      pkCol: 'id',         column: 'subject_id' },
  { table: 'connections',   pkCol: 'id',         column: 'subject_id' },
  { table: 'artifacts',     pkCol: 'id',         column: 'subject_id' },
  { table: 'threads',       pkCol: 'id',         column: 'primary_subject_id' },
  { table: 'relationships', pkCol: 'id',         column: 'from_subject_id' },
  { table: 'relationships', pkCol: 'id',         column: 'to_subject_id' },
  { table: 'engagements',   pkCol: 'subject_id', column: 'provider_subject_id' },
  { table: 'engagements',   pkCol: 'subject_id', column: 'client_subject_id' },
  // subjects.parent_id is repointed too (children of the dup re-hang under canonical),
  // but the canonical's OWN parent_id === dup case is handled specially (self-parent
  // guard) via `canonicalParentWasDup`, so canonical is EXCLUDED from these pks.
  { table: 'subjects',      pkCol: 'id',         column: 'parent_id' },
];

/**
 * Whether a repoint a merge ledger names is one a merge makes. The literals above are
 * static, but a ledger carries a COPY of them: the rollback reads it back from a file,
 * and `executeMerge`, which is public, takes whatever entry it is handed. Both check
 * the copy against this list before building a statement from it.
 */
export function isRepointTarget(t: { table: unknown; pkCol: unknown; column: unknown }): boolean {
  return REPOINT_TARGETS.some(r => r.table === t.table && r.pkCol === t.pkCol && r.column === t.column);
}

const FOREIGN_REPOINT_REASON = 'names a reference that this version of the merge never moves — nothing was changed';

/** The 1:1 detail table per kind (subject_id PK) + its non-PK columns for COALESCE-merge. */
const DETAIL_TABLE: Record<string, { table: string; cols: readonly string[] }> = {
  person:       { table: 'people',        cols: ['email', 'phone', 'role', 'type'] },
  organization: { table: 'organizations', cols: ['domain', 'vat_id', 'country', 'type'] },
  engagement:   { table: 'engagements',   cols: ['provider_subject_id', 'client_subject_id', 'started_at', 'ended_at', 'budget_cents', 'currency', 'billing_model'] },
  product:      { table: 'products',      cols: ['sku', 'price_cents', 'currency'] },
  service:      { table: 'services',      cols: ['hourly_rate_cents', 'currency'] },
};

/** (amount, currency) columns that must merge as a UNIT: a per-column COALESCE would stitch a
 *  dup's amount onto the canonical's currency (e.g. 5000 EUR → 5000 "USD"). The currency
 *  follows its amount's owner — see the detail-merge in {@link SubjectStore.executeMerge}. */
const DETAIL_MONEY_PAIRS: Record<string, { amount: string; currency: string }> = {
  engagement: { amount: 'budget_cents',      currency: 'currency' },
  product:    { amount: 'price_cents',       currency: 'currency' },
  service:    { amount: 'hourly_rate_cents', currency: 'currency' },
};

/**
 * The alias union a merge (and every `findOrCreate` fold) writes: `forms` that are not yet in
 * the list, case-insensitively, appended in order. Pure, so the rollback can recompute what a
 * merge added from the ledger's before-image and take out exactly that. `json` is the stored
 * string verbatim when nothing was added — the store never rewrites an unchanged list.
 */
export function unionAliases(existingJson: string, forms: readonly string[]): { json: string; added: string[] } {
  let list: string[];
  try {
    const v: unknown = JSON.parse(existingJson);
    list = Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    list = [];
  }
  const seen = new Set(list.map(a => a.toLowerCase()));
  const added: string[] = [];
  for (const f of forms) {
    const key = f.toLowerCase();
    if (!f || seen.has(key)) continue;
    list.push(f);
    seen.add(key);
    added.push(f);
  }
  return { json: added.length > 0 ? JSON.stringify(list) : existingJson, added };
}

/** A column set with its money pair completed: an edited amount carries its currency and the
 *  other way round, so the two never part (see {@link restoreDetailColumns}). */
function withMoneyPair(kind: string, cols: string[]): string[] {
  const pair = DETAIL_MONEY_PAIRS[kind];
  if (!pair || !(cols.includes(pair.amount) || cols.includes(pair.currency))) return cols;
  return [...cols, ...[pair.amount, pair.currency].filter(c => !cols.includes(c))];
}

/** `list` without `forms`, case-insensitively — the inverse of one {@link unionAliases}. */
function withoutForms(list: readonly string[], forms: readonly string[]): string[] {
  const drop = new Set(forms.map(f => f.toLowerCase()));
  return list.filter(a => !drop.has(a.toLowerCase()));
}

/** Two detail cells are the same stored value (`undefined` and `null` both mean "no value"). */
function sameCell(a: unknown, b: unknown): boolean {
  return (a ?? null) === (b ?? null);
}

/** How two cells of one detail column are compared: `sameCell` on the stored value, or through
 *  the cipher for a column encrypted at rest (see {@link SubjectStore.rollbackMerge}). */
type SameDetailCell = (col: string, a: unknown, b: unknown) => boolean;

/**
 * The detail columns written through `EngineDb.enc` (`setPersonDetail`, `setOrganizationDetail`).
 * The cipher takes a fresh IV per write, so the same plaintext saved twice is two different
 * stored strings: "edited since the merge" has to be judged on the plaintext there, or a value
 * merely re-asserted after a merge would count as an edit and the rollback would keep it.
 */
const DETAIL_ENCRYPTED_COLS: Record<string, ReadonlySet<string>> = {
  people:        new Set(['email', 'phone']),
  organizations: new Set(['vat_id']),
};

/**
 * The detail row a merge leaves on the canonical, computed from the two before-images the
 * way `executeMerge`'s SQL computes it: per column the canonical's value, the dup's where the
 * canonical had none — except a money pair's currency, which follows its amount's owner. The
 * rollback compares the live row against this to tell "still the merge's result" from
 * "edited since".
 */
export function coalesceDetailRow(
  kind: string, cols: readonly string[], canonicalRow: Record<string, unknown>, dupRow: Record<string, unknown>,
): Record<string, unknown> {
  const pair = DETAIL_MONEY_PAIRS[kind];
  const out: Record<string, unknown> = {};
  for (const c of cols) {
    out[c] = pair && c === pair.currency
      ? ((canonicalRow[pair.amount] ?? null) === null ? dupRow[c] ?? null : canonicalRow[c] ?? null)
      : canonicalRow[c] ?? dupRow[c] ?? null;
  }
  return out;
}

/**
 * What the rollback writes back on the canonical's detail row: the before-image for every
 * column that still holds the merge's result, the live value for every column edited since. A
 * money pair is decided as one — an amount edited after the merge keeps its currency too.
 */
export function restoreDetailColumns(
  kind: string, cols: readonly string[], rowNow: Record<string, unknown>, afterMerge: Record<string, unknown>, before: Record<string, unknown>,
  same: SameDetailCell = (_c, a, b) => sameCell(a, b),
): Record<string, unknown> {
  const pair = DETAIL_MONEY_PAIRS[kind];
  const edited = (c: string): boolean => !same(c, rowNow[c], afterMerge[c]);
  const out: Record<string, unknown> = {};
  for (const c of cols) {
    const keep = pair && (c === pair.amount || c === pair.currency)
      ? edited(pair.amount) || edited(pair.currency)
      : edited(c);
    out[c] = keep ? rowNow[c] ?? null : before[c] ?? null;
  }
  return out;
}

/**
 * When does a 1:1 detail row carry SUBSTANTIVE data — data that makes the subject a record
 * in its own right, so the orphan reap must keep it even with no memory left?
 * Not every non-NULL column qualifies: `people.type` / `organizations.type` are NOT NULL
 * with a default ('contact' / 'other'), so a bare row minted by an ingest has them set
 * without anyone having said anything; they count only when set to a NON-default value (a
 * deliberate classification). `currency` pairs with its amount and says nothing alone.
 * Static SQL fragments over static column names (never input) — same injection argument as
 * REPOINT_TARGETS. `src/scripts/subject-sweep.ts` `blockReason` carries a narrower hand copy
 * of this idea (email/phone/domain/vat_id/sku/price/rate).
 */
const DETAIL_SUBSTANTIVE_PREDICATE: Record<string, string> = {
  person:       "email IS NOT NULL OR phone IS NOT NULL OR role IS NOT NULL OR type <> 'contact'",
  organization: "domain IS NOT NULL OR vat_id IS NOT NULL OR country IS NOT NULL OR type <> 'other'",
  engagement:   'provider_subject_id IS NOT NULL OR client_subject_id IS NOT NULL OR started_at IS NOT NULL OR ended_at IS NOT NULL OR budget_cents IS NOT NULL OR billing_model IS NOT NULL',
  product:      'sku IS NOT NULL OR price_cents IS NOT NULL',
  service:      'hourly_rate_cents IS NOT NULL',
};

/**
 * Every engine.db column that points at `subjects(id)`, partitioned by how the orphan reap
 * treats it — exported so a schema sweep (`PRAGMA foreign_key_list` over every table) can
 * fail the build the day a new FK column onto `subjects(id)` appears that none of the three
 * lists knows. Without that guard the next such column would be invisible to the reap and the
 * subject it holds would be over-erased. (A soft pointer declared WITHOUT `REFERENCES` is
 * outside what `PRAGMA foreign_key_list` can see — those are the cross-DB seams in
 * {@link SubjectExternalRefs}, kept by hand.)
 *  - `counted`: a row here is a reference ({@link SubjectStore.referenceReason} keeps the subject).
 *  - `detail`:  the 1:1 kind-detail rows (PK = subject_id) — part of the subject itself; a
 *               reference when they carry substantive data (`DETAIL_SUBSTANTIVE_PREDICATE`),
 *               or — for a kind the predicate map does not know — whenever a row exists.
 *  - `derived`: recomputable materializations that must NOT count (cooccurrences).
 *  - `detailKindsMissingPredicate`: detail kinds that would fall back to row-exists; the
 *               sweep asserts this is empty so the fallback never fires on today's schema.
 */
export function subjectReferenceCoverage(): {
  counted: string[]; detail: string[]; derived: string[]; detailKindsMissingPredicate: string[];
} {
  return {
    counted: [
      ...REPOINT_TARGETS.map(t => `${t.table}.${t.column}`),
      'memory_subjects.subject_id',
      'subjects.merged_into',
    ],
    detail: Object.values(DETAIL_TABLE).map(d => `${d.table}.subject_id`),
    derived: ['subject_cooccurrences.subject_a_id', 'subject_cooccurrences.subject_b_id'],
    detailKindsMissingPredicate: Object.keys(DETAIL_TABLE).filter(k => !Object.hasOwn(DETAIL_SUBSTANTIVE_PREDICATE, k)),
  };
}

/**
 * Cross-database soft references to a subject that engine.db's own FKs cannot see — both
 * are LIVE user data outside engine.db: the history.db thread anchor
 * (`threads.primary_subject_id`; engine.db's `threads` mirror is empty pre-S2) and
 * datastore.db `subject`-typed cells (record-on-spine). The orphan reap consults them
 * through this seam so a subject a thread or a table still points at is never erased out
 * from under its owner. An implementation that cannot answer MUST say `true` (referenced):
 * keeping a name is today's state, erasing a live anchor would be new damage.
 */
export interface SubjectExternalRefs {
  /** Is `subjectId` the `primary_subject_id` of ANY history.db thread? */
  isThreadAnchor(subjectId: string): boolean;
  /** Does ANY datastore.db record link `subjectId` through a `subject`-typed column? */
  hasRecords(subjectId: string): boolean;
}

/** The one method {@link makeSubjectExternalRefs} needs from a history.db thread store. */
export interface ThreadAnchorProbe { listBySubjectId(subjectId: string, limit?: number): readonly unknown[] }
/** The one method {@link makeSubjectExternalRefs} needs from a datastore.db record store. */
export interface RecordProbe { hasRecordsForSubject(subjectId: string): boolean }

/**
 * Build the cross-DB half of the reference oracle from the two live stores, or `null` when
 * either is missing — `null` means the caller must NOT reap (fail-closed: a missing probe is
 * not an absent reference). Structural parameter types on purpose: `SubjectStore` sits BELOW
 * `ThreadStore`/`DataStore`, so naming those classes here would invert the layering. The engine
 * erase path (`src/core/knowledge-layer.ts`) and the operator sweep's orphan report
 * (`src/scripts/subject-sweep.ts --orphans`) both build their oracle HERE — the fail-closed rule
 * below is security logic, and a second copy of it is exactly the drift this factory exists to
 * prevent. The sweep's ARCHIVE phase deliberately does not: it asks a different question and
 * keeps its own guardrail list, partitioned against this oracle by `SWEEP_REFERENCE_PARTITION`.
 *
 * A probe that THROWS answers `true` (referenced) and reports once via `onProbeFailure`: a
 * permanently failing probe (a pre-v46 history.db without the anchor column, a locked
 * datastore) keeps every subject forever, which is indistinguishable from a real holder unless
 * it is said out loud. Keeping a name is today's state; erasing a live anchor is new damage.
 */
export function makeSubjectExternalRefs(
  threads: ThreadAnchorProbe | null,
  records: RecordProbe | null,
  onProbeFailure?: (probe: string, err: unknown) => void,
): SubjectExternalRefs | null {
  if (!threads || !records) return null;
  const keptOnFailure = (probe: string, err: unknown): true => { onProbeFailure?.(probe, err); return true; };
  return {
    isThreadAnchor: (id) => { try { return threads.listBySubjectId(id, 1).length > 0; } catch (err: unknown) { return keptOnFailure('thread-anchor', err); } },
    hasRecords: (id) => { try { return records.hasRecordsForSubject(id); } catch (err: unknown) { return keptOnFailure('record', err); } },
  };
}

/**
 * The complete before-image of ONE merge — enough to reverse it byte-for-byte.
 * Captured read-only by {@link SubjectStore.planMerge} BEFORE any mutation, so the
 * caller can persist it FIRST (same crash-safety discipline as the archive sweep:
 * a mutate-then-crash-before-persist would otherwise be irreversible).
 */
export interface MergeLedgerEntry {
  dupId: string;
  canonicalId: string;
  kind: string;
  ownerUserId: string;
  dupArchivedAtWas: string | null;
  dupMergedIntoWas: string | null;
  canonicalAliasesWas: string;                                  // exact JSON string, restored verbatim
  canonicalParentWasDup: boolean;                               // canonical.parent_id === dup (self-parent guard)
  repoints: Array<{ table: string; pkCol: string; column: string; pks: string[] }>;
  memorySubjects: {
    dupRows: Array<{ memory_id: string; mention_type: string; created_at: string }>;
    canonicalMemoryIdsBefore: string[];                          // to know which canonical links to DROP on rollback
  };
  cooccurrences: Array<{ a: string; b: string; count: number; last_seen_at: string }>;
  detail: { table: string; dupRow: Record<string, unknown> | null; canonicalRow: Record<string, unknown> | null } | null;
}

export type MergeResult =
  | { ok: true; entry: MergeLedgerEntry }
  | { ok: false; reason: string };

/**
 * Title tokens stripped before a person-name subset comparison, so "Dr. Ada
 * Lovelace" ⊃ "Ada". Dotless (punctuation is replaced with spaces first).
 */
const PERSON_TITLE_TOKENS: ReadonlySet<string> = new Set([
  'dr', 'herr', 'frau', 'mr', 'ms', 'mrs', 'miss', 'prof', 'dipl', 'ing', 'mag', 'herrn',
]);

/** Lowercase content tokens of a person name (titles + punctuation stripped). */
export function personNameTokens(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[.,;:!?"'()]/gu, ' ')
    .split(/\s+/u)
    .map(t => t.trim())
    .filter(t => t.length > 0 && !PERSON_TITLE_TOKENS.has(t));
}

/** True when `sub` is a STRICT token subset of `sup` (every token present AND sup has more). */
export function isProperTokenSubset(sub: readonly string[], sup: readonly string[]): boolean {
  if (sub.length === 0 || sup.length <= sub.length) return false;
  const supSet = new Set(sup);
  return sub.every(t => supSet.has(t));
}

/** Generational suffixes are IDENTITY-bearing, not honorifics: "John Smith" and
 *  "John Smith Jr" are a father and son, NOT the same person a subset-fold may merge. */
const GENERATIONAL_SUFFIX_TOKENS: ReadonlySet<string> = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'junior', 'senior']);

/**
 * Person-name subset fold, but a difference that is (or includes) a GENERATIONAL SUFFIX is
 * NOT a subset — "John Smith" ⊄ "John Smith Jr" (distinct people). Used at both the write-time
 * resolver and the retroactive sweep so neither ever folds a father into his son.
 */
export function isPersonSubsetSafe(sub: readonly string[], sup: readonly string[]): boolean {
  if (!isProperTokenSubset(sub, sup)) return false;
  const subSet = new Set(sub);
  // The tokens sup has beyond sub are what "distinguish" them; a generational suffix among
  // them means a different generation, so it is not the same person.
  return !sup.some(t => GENERATIONAL_SUFFIX_TOKENS.has(t) && !subSet.has(t));
}

/** Sorted content-token key for a person name (titles stripped): "Dr. Ada Lovelace" and
 *  "Ada Lovelace" share the key "ada lovelace", so a title-only variant can be deduped. */
export function personTokenKey(name: string): string {
  return personNameTokens(name).slice().sort().join(' ');
}

export class SubjectStore {
  private readonly db: Database.Database;

  constructor(private readonly engine: EngineDb) {
    this.db = engine.getDb();
  }

  // ── Dedup-converged write ─────────────────────────────────────

  /**
   * The single converged find-or-create. For the identity-by-name kinds
   * (person/organization/product/service) it resolves an existing subject by
   * canonical name (case-insensitive, per-kind, per-owner) then by alias, and
   * inserts only when neither matches (the `idx_subjects_canonical` UNIQUE index is
   * the structural backstop). `engagement` (identity = provider×client×period) and
   * `other` (unstructured) are NOT name-deduped — the lookup is skipped and every
   * call inserts a new subject.
   */
  findOrCreate(params: {
    kind: SubjectKind;
    name: string;
    aliases?: string[] | undefined;
    ownerUserId?: string | undefined;
    isSelf?: boolean | undefined;
    parentId?: string | undefined;
    status?: string | undefined;
    embedding?: Buffer | undefined;
  }): SubjectResolution {
    const found = this.resolveForCreate(params);
    if (found.ambiguous) return { ambiguous: true, candidateIds: found.candidateIds };
    if (found.row) {
      // Fold the caller's surface forms into the existing subject's aliases
      // (case-insensitive — case-variants of an existing alias are no-ops).
      this._mergeAliases(found.row, [params.name, ...(params.aliases ?? [])]);
      return { ambiguous: false, id: found.row.id, created: false };
    }
    return { ambiguous: false, id: this.createSubject(params), created: true };
  }

  /**
   * The READ half of {@link findOrCreate}: WHICH existing subject a create-call would
   * fold into, or `null` when it would insert. Side-effect free — no alias merge, no
   * insert.
   *
   * Extracted so a caller that needs to know the OUTCOME without causing it resolves
   * through the same code instead of a second, slightly-different copy of the rule. That
   * second copy is not hypothetical: the review queue's approve preview first reproduced
   * the lookup with `findByNameAnyKind`, which has no normalized fallback, so a hint of
   * `"Meridian AG."` previewed as "will be created" while the approval quietly folded it
   * into the existing `Meridian AG`. The preview was a wrong promise on a consent
   * surface, and nothing could catch it while the rule lived in two places.
   *
   * Non-deduped kinds (`engagement`, `other`) resolve to `null` — a create-call there
   * always inserts, which is the correct answer to "what would this fold into".
   */
  resolveForCreate(params: { kind: SubjectKind; name: string; ownerUserId?: string | undefined }):
    | { ambiguous: false; row: SubjectRow | null }
    | { ambiguous: true; candidateIds: readonly string[] } {
    const owner = params.ownerUserId ?? DEFAULT_OWNER;
    if (!NAME_DEDUP_KINDS.has(params.kind)) return { ambiguous: false, row: null };
    // Exact canonical/alias hit first; then a normalized fallback so a punctuated /
    // doubled-whitespace variant converges onto an already-stored CLEAN name (e.g.
    // "Meridian AG." finds a prior "Meridian AG"). One-directional: it matches the
    // normalized query against stored raw names, so the clean form must have been
    // stored first — full symmetry would need a stored normalized-name column.
    const normalized = normalizeSubjectName(params.kind, params.name);
    const canonical = this.findCanonical(params.name, params.kind, owner);
    const aliasHit = canonical ? null : this.findByAliasResolved(params.name, params.kind, owner);
    // AMBIGUOUS → hand the question back, and stop looking. Two subjects already carry
    // this name, so there is no right answer to fold into, and every step below is a
    // wider matcher than the one that just declined. This store does NOT invent an
    // identity here: it once returned whichever row SQLite yielded first (a silent
    // wrong bind), and a later attempt collected such mentions on a row named after the
    // name itself — which then won `findCanonical` and could only ever be un-done by a
    // BULK repoint that reassigns every collected fact to ONE of the candidates,
    // reproducing the original defect later and in bulk. Both invented an answer to a
    // question the store cannot answer. The caller gets the candidates instead.
    if (aliasHit?.ambiguous) return { ambiguous: true, candidateIds: aliasHit.ids };
    const existing = canonical
      ?? aliasHit?.row
      ?? (normalized !== params.name ? this.findCanonical(normalized, params.kind, owner) : null);
    return { ambiguous: false, row: existing ?? null };
  }

  /**
   * Resolve or create an ENGAGEMENT (project) by `(normalized-name, parent)`. This
   * is the single engagement resolver — the extraction path and the
   * `set_thread_context` tool both route through it, so they converge on ONE row
   * per real project instead of minting duplicates.
   *
   * Engagements are NOT name-deduped in {@link findOrCreate} (identity is
   * provider×client×period, not name): two clients can each have a "Website" project
   * and they MUST stay distinct rows. So the key is the composite `(name, parent)`,
   * matched on the NORMALIZED name ("Projekt Orion" ≡ "Orion") with the original
   * surface form preserved as an alias. Never merges across parents — the isolation
   * guard. Orphan-adopt: a same-named project not yet filed under any client is
   * adopted under the given parent (the pre-anchor extraction created it unparented).
   */
  findOrCreateEngagement(
    name: string,
    parentId: string | null,
    opts?: {
      ownerUserId?: string | undefined;
      aliases?: string[] | undefined;
      // When no parent is given AND no unparented match exists, may we reuse a
      // same-named project that lives under SOME client? That is a GUESS at the
      // client — safe ONLY when a human confirms it (the set_thread_context handler
      // names the resolved client back to the user). The extraction path has no such
      // gate, so it must NOT silently attribute a memory to an arbitrary client;
      // it leaves this false and gets a fresh unparented row instead.
      allowParentedReuseOnNullParent?: boolean | undefined;
    },
  ): { id: string; created: boolean } {
    const owner = opts?.ownerUserId ?? DEFAULT_OWNER;
    const canonical = normalizeSubjectName('engagement', name);
    const wanted = canonical.toLowerCase();
    const surfaceForms = [canonical, name, ...(opts?.aliases ?? [])];
    const matches = this.listSubjects({ kind: 'engagement', ownerUserId: owner })
      .filter(s => normalizeSubjectName('engagement', s.name).toLowerCase() === wanted);

    const reuse = (row: SubjectRow): { id: string; created: boolean } => {
      this._mergeAliases(row, surfaceForms);
      return { id: row.id, created: false };
    };
    const create = (parent: string | null): { id: string; created: boolean } => ({
      id: this.createSubject({ kind: 'engagement', name: canonical, aliases: surfaceForms, parentId: parent ?? undefined, ownerUserId: owner }),
      created: true,
    });

    if (parentId) {
      const underParent = matches.find(s => s.parent_id === parentId);
      if (underParent) return reuse(underParent);
      // A same-named project not yet filed under any client → adopt it here.
      const orphan = matches.find(s => s.parent_id === null);
      if (orphan) { this.setParent(orphan.id, parentId); return reuse(orphan); }
      // Only matches under OTHER clients exist → this is a distinct project.
      return create(parentId);
    }
    // No client given → prefer a client-agnostic (unparented) same-named project.
    const orphan = matches.find(s => s.parent_id === null);
    if (orphan) return reuse(orphan);
    // No unparented match. Reusing a client-parented row here guesses the client —
    // only the human-confirmed tool path opts in (listSubjects is updated_at DESC, so
    // matches[0] is the most-recent). Extraction gets a fresh unparented row so a bare
    // mention is never silently attributed to an arbitrary client (isolation guard).
    if (opts?.allowParentedReuseOnNullParent && matches[0]) return reuse(matches[0]);
    return create(null);
  }

  /** Raw insert (no dedup) — callers should prefer {@link findOrCreate}. */
  createSubject(params: {
    id?: string | undefined;
    kind: SubjectKind;
    name: string;
    aliases?: string[] | undefined;
    ownerUserId?: string | undefined;
    isSelf?: boolean | undefined;
    parentId?: string | undefined;
    status?: string | undefined;
    embedding?: Buffer | undefined;
  }): string {
    const id = params.id ?? randomUUID();
    const aliases = params.aliases ?? [params.name];
    this.db.prepare(`
      INSERT INTO subjects (id, kind, name, aliases, is_self, parent_id, status, owner_user_id, embedding)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, params.kind, params.name, JSON.stringify(aliases),
      params.isSelf ? 1 : 0, params.parentId ?? null, params.status ?? null,
      params.ownerUserId ?? DEFAULT_OWNER, params.embedding ?? null,
    );
    return id;
  }

  /**
   * Canonical lookup against the `idx_subjects_canonical` index. Meaningful only
   * for the identity-by-name kinds (person/organization/product/service) — the
   * other kinds carry no name-uniqueness and this returns null for them.
   *
   * The WHERE is shaped to make the planner USE the partial expression index
   * (verified via EXPLAIN QUERY PLAN — a naive `name = ? COLLATE NOCASE AND kind = ?`
   * full-scans): `LOWER(name)` matches the `LOWER(name)` expression index, and the
   * literal kind-IN list matches the index's partial predicate (a bound `kind = ?`
   * alone cannot satisfy it). The trailing `kind = ?` still selects the specific
   * kind. This IN list MUST stay in sync with `NAME_DEDUP_KINDS` + the index DDL.
   */
  findCanonical(name: string, kind: string, ownerUserId = DEFAULT_OWNER): SubjectRow | null {
    return this.db.prepare(`
      SELECT * FROM subjects
      WHERE LOWER(name) = LOWER(?) AND kind IN ('person','organization','product','service') AND kind = ?
        AND owner_user_id = ? AND archived_at IS NULL
      LIMIT 1
    `).get(name, kind, ownerUserId) as SubjectRow | undefined ?? null;
  }

  /**
   * Alias lookup that reports WHY it found nothing: the row when exactly ONE active
   * subject of this kind+owner carries the alias, else `ambiguous` to distinguish
   * "several carry it" from "none does".
   *
   * That distinction is load-bearing. A bare `null` for both reads as a safe refusal,
   * but several callers legitimately treat a miss as *keep looking* or *exclude
   * nothing* — so collapsing the two trades one silent wrong answer for quieter ones:
   * `resolvePersonSubject` falls through to its token-subset scan and can bind the
   * name to a THIRD person; the kind chains fall from an ambiguous organization into
   * the person namespace; the DataStore subject filter turns it into a sentinel id,
   * which is right for `$eq` (matches nothing) and inverts under `$neq`/`$nin`, where
   * "not equal to a thing that does not exist" matches EVERY row. An ambiguous alias
   * is not a miss — it is a question this store cannot answer, and each caller has to
   * say what it does about that.
   *
   * NO `aliases LIKE` PREFILTER, deliberately. SQLite folds case for ASCII only —
   * `lower('MÜLLER')` is `'mÜller'` and `'MÜLLER' = 'müller' COLLATE NOCASE` is false —
   * while the JS post-filter folds full Unicode. A prefilter therefore drops rows the
   * post-filter would have matched, so a second subject differing only in the case of
   * a non-ASCII character never reaches the count and the lookup returns a confident
   * single hit. On a German-first product that is the common case, not an edge, and it
   * would defeat the very guarantee this function exists to make. Folding in SQL does
   * NOT fix it (same ASCII-only `lower()`); scanning the kind+owner range and folding
   * in JS does, with no side condition.
   *
   * IT IS NOT FREE, and an earlier version of this comment claimed it was. `EXPLAIN
   * QUERY PLAN` is `SEARCH subjects USING INDEX idx_subjects_kind` either way — the LIKE
   * was a row filter, never an index lookup — but the plan is not the cost: the LIKE
   * matched 0-1 rows, so `SELECT *` materialised 0-1 embedding BLOBs anyway and the
   * narrower projection has almost nothing to save, while this pays a `JSON.parse` and a
   * fold per row of the kind. Measured 1.2-3.2x SLOWER, growing with subject count.
   * That is the price of a guarantee that holds on non-ASCII names, and it is worth it —
   * but it is a price, and it grows with the subject count.
   *
   * KNOWN LIMIT, pre-existing and symmetric: `toLowerCase()` does not normalise, so an
   * NFD "ü" and an NFC "ü" neither match nor register as ambiguous. Unlike the
   * ASCII-folding gap above this cannot produce a confident wrong hit — it is a missed
   * match on both sides — so it is out of this change's scope.
   */
  findByAliasResolved(
    alias: string,
    kind: string,
    ownerUserId = DEFAULT_OWNER,
  ): { row: SubjectRow | null; ambiguous: boolean; ids: string[] } {
    const lower = alias.toLowerCase();
    const candidates = this.db.prepare(
      'SELECT id, aliases FROM subjects WHERE kind = ? AND owner_user_id = ? AND archived_at IS NULL',
    ).all(kind, ownerUserId) as Array<{ id: string; aliases: string }>;
    const hits = candidates.filter(c => this._parseAliases(c.aliases).some(a => a.toLowerCase() === lower));
    const ids = hits.map(h => h.id);
    if (hits.length !== 1) return { row: null, ambiguous: hits.length > 1, ids };
    return { row: this.getSubject(hits[0]!.id), ambiguous: false, ids };
  }

  /**
   * Row when exactly one subject carries the alias, else null — for the callers where
   * an ambiguous alias and an unknown one genuinely warrant the same answer (a read
   * filter returning no rows, a lookup that reports "not found"). Anything that would
   * KEEP LOOKING or INVERT on a null must use {@link findByAliasResolved} instead.
   */
  findByAlias(alias: string, kind: string, ownerUserId = DEFAULT_OWNER): SubjectRow | null {
    return this.findByAliasResolved(alias, kind, ownerUserId).row;
  }

  /**
   * Resolve a name across KINDS — for callers that carry no kind at all (the durable
   * `remember`/recall surface names a subject, never its kind). A kind-scoped
   * find-or-create there mints a same-named twin under its default kind whenever the
   * graph already knows the name under a DIFFERENT kind (measured live: 3 of 573
   * subjects on the first audited instance were exactly such product/organization
   * twins) — and a kind-scoped read leaves every entry linked outside its two probed
   * kinds unreachable by name.
   *
   * Same contract as {@link findOrCreate}'s ambiguous arm: one candidate is an answer,
   * several are a question handed back to the caller, never a pick. Candidates are the
   * UNION over the probed kinds of the canonical hit (or, per kind, the alias hits when
   * no canonical exists — mirroring the canonical-shadows-alias order inside each kind).
   * `engagement` matches by exact name only and may itself contribute several rows (two
   * clients each have a "Website" project — identity is (name, parent), so a bare name
   * over multiple engagements is genuinely ambiguous). `other` is unstructured and
   * never probed.
   */
  findByNameAnyKind(
    name: string,
    opts?: { kinds?: readonly SubjectKind[] | undefined; ownerUserId?: string | undefined },
  ): { ambiguous: false; row: SubjectRow | null } | { ambiguous: true; candidateIds: readonly string[] } {
    const owner = opts?.ownerUserId ?? DEFAULT_OWNER;
    const kinds = opts?.kinds ?? ANY_KIND_RESOLUTION_KINDS;
    const ids = new Set<string>();
    for (const kind of kinds) {
      if (NAME_DEDUP_KINDS.has(kind)) {
        const canonical = this.findCanonical(name, kind, owner);
        if (canonical) { ids.add(canonical.id); continue; }
        for (const id of this.findByAliasResolved(name, kind, owner).ids) ids.add(id);
      } else if (kind === 'engagement') {
        // Engagements created through `findOrCreateEngagement` store the NORMALIZED
        // name ("Projekt Orion" → "Orion", the surface form kept as an alias) — but
        // backfilled rows carry the RAW legacy name, so BOTH sides are normalized
        // here (a raw comparison subsumes into this: normalize is idempotent on an
        // already-normalized name). Aliases are folded in JS, never SQL `lower()`
        // (ASCII-only — the `findByAliasResolved` trap).
        const probe = normalizeSubjectName('engagement', name).toLowerCase();
        const rawLower = name.toLowerCase();
        const rows = this.db.prepare(
          `SELECT id, name, aliases FROM subjects WHERE kind = 'engagement' AND owner_user_id = ? AND archived_at IS NULL`,
        ).all(owner) as Array<{ id: string; name: string; aliases: string }>;
        for (const r of rows) {
          const stored = normalizeSubjectName('engagement', r.name).toLowerCase();
          if (stored === probe
            || this._parseAliases(r.aliases).some(a => a.toLowerCase() === rawLower)) {
            ids.add(r.id);
          }
        }
      }
    }
    if (ids.size > 1) return { ambiguous: true, candidateIds: [...ids] };
    const only = [...ids][0];
    return { ambiguous: false, row: only !== undefined ? this.getSubject(only) : null };
  }

  /**
   * Fold a surface form to the key two spellings of the SAME entity share.
   *
   * Strips a public domain suffix and all non-alphanumerics, then lowercases — so
   * "n8n"/"n8n.io", "Smart Bidding"/"Smart-Bidding" and "claude-opus-4-8"/"Claude Opus 4.8"
   * each collapse to one key.
   *
   * IT DOES NOT FOLD A SUFFIX WRITTEN AS A WORD: "mistral.ai" → `mistral` but "Mistral AI"
   * → `mistralai`, so those two do NOT match. (An earlier version of this comment used
   * that very pair as its example; a review caught that the example was false.) The fix
   * would be to strip a trailing `ai`/`io`/`cloud` TOKEN as well, and it is deliberately
   * not made: that also turns "Google Cloud" into `google`, folding a product into its
   * vendor. A missed fold costs a duplicate a human can merge; a wrong fold attributes
   * facts to the wrong entity, so the rule stays on the side that under-matches.
   *
   * DIGITS ARE KEPT, and that is the whole reason this is a normalisation and not a
   * similarity score. The duplicates measured on the canary instance sit next to a class
   * that must NOT merge — "Opus 4.6"/"Opus 4.7", "GPT-4.1"/"GPT-5", "Sonnet 4.6"/"Sonnet 5"
   * are seven pairs of genuinely different things whose names differ only in a number.
   * Any embedding or edit-distance measure scores those as near-identical; keeping the
   * digits in the key separates them exactly, with no threshold to tune.
   */
  static brandKey(name: string): string {
    return name
      .trim()
      .toLowerCase()
      .replace(/^www\./, '')
      .replace(/\.(ch|com|io|ai|de|net|org|app|co|eu|dev|cloud)$/, '')
      .replace(/[^\p{L}\p{N}]/gu, '');
  }

  /**
   * Resolve a name to an existing subject that differs only in domain suffix, case or
   * punctuation. The last lookup before a mint, never the first: it is strictly weaker
   * than the canonical and alias paths, and running it earlier would let a loose match
   * outrank an exact one.
   *
   * Returns `ambiguous` on several hits rather than picking — the same contract as
   * {@link findByNameAnyKind}, and for the same reason: two subjects sharing a brand key
   * is a question, not a licence to choose. Short keys are refused outright, where a
   * collision between unrelated entities stops being unlikely.
   */
  findByBrandKey(
    name: string,
    opts?: { kinds?: readonly SubjectKind[] | undefined; ownerUserId?: string | undefined },
  ): { ambiguous: false; row: SubjectRow | null } | { ambiguous: true; candidateIds: readonly string[] } {
    const key = SubjectStore.brandKey(name);
    if (key.length < 3) return { ambiguous: false, row: null };
    const owner = opts?.ownerUserId ?? DEFAULT_OWNER;
    const kinds = opts?.kinds ?? ANY_KIND_RESOLUTION_KINDS;
    // Folded in JS, not SQL: SQLite's `lower()` is ASCII-only, so an SQL-side comparison
    // would silently miss every non-ASCII pair — the trap `findByAliasResolved` documents.
    const rows = this.db.prepare(
      `SELECT id, name, kind FROM subjects WHERE owner_user_id = ? AND archived_at IS NULL AND merged_into IS NULL`,
    ).all(owner) as Array<{ id: string; name: string; kind: SubjectKind }>;
    const ids = new Set<string>();
    let personShares = false;
    for (const r of rows) {
      if (SubjectStore.brandKey(r.name) !== key) continue;
      // The kind filter selects BINDING TARGETS. It deliberately runs after the person
      // check below, because a person's role here is to VOTE, and a vote must not depend on
      // whether the caller happened to ask about people: today the sole caller takes the
      // default set (which includes `person`), but a caller passing
      // `kinds: ['organization']` would otherwise lose the ambiguity signal precisely where
      // a person/org name collision is the thing to catch.
      if (r.kind === 'person') { personShares = true; continue; }
      if (!kinds.includes(r.kind)) continue;
      ids.add(r.id);
    }
    // A PERSON is never a fold TARGET — person identity has its own rule (`personTokenKey`:
    // title-stripping, token-order-insensitive), because names vary in ways brands do not,
    // and a fact about a company filed against a person is worse than a duplicate.
    //
    // But it VOTES. Skipping people outright — the first cut of this fix — was
    // one-directional while its own comment claimed "in both directions", and dropping
    // people from the scan also removed them from the AMBIGUITY signal, so the one safe
    // answer became unreachable exactly where it was most needed. A person sharing the key
    // now forces `ambiguous`: the name is a question, and this store's contract is to ask
    // it, not to pick.
    //
    // The reachable case is a name that canonically matches NEITHER subject — "peterhuber"
    // or "Peter-Huber" against a person "Peter Huber" and an org "peterhuber.ch". An
    // earlier version of this comment used "Peter Huber" itself as the example and was
    // measurably wrong: that name hits the canonical person lookup first and never reaches
    // this function at all. The fix is real; the example was not, and it came in from a
    // reviewer's reproduction that I adopted without re-running it.
    if (personShares && ids.size > 0) return { ambiguous: true, candidateIds: [...ids] };
    if (ids.size > 1) return { ambiguous: true, candidateIds: [...ids] };
    const only = [...ids][0];
    return { ambiguous: false, row: only !== undefined ? this.getSubject(only) : null };
  }

  // ── Self-person + assignee resolution (S4a task-cutover) ──────

  /**
   * The operator's reserved self-person subject (`is_self=1`, `kind='person'`), in
   * the {@link SELF_OWNER} scope. The person-level analog of an `is_self` FIRM: both
   * flag "the operator's OWN side of the graph" vs an external counterparty. A global
   * singleton — {@link findOrCreateSelfPerson} enforces it. Oldest-first so a
   * duplicate (never expected) resolves deterministically.
   */
  findSelfPerson(): SubjectRow | null {
    return this.db.prepare(`
      SELECT * FROM subjects
      WHERE is_self = 1 AND kind = 'person' AND owner_user_id = ? AND archived_at IS NULL
      ORDER BY created_at ASC LIMIT 1
    `).get(SELF_OWNER) as SubjectRow | undefined ?? null;
  }

  /**
   * Find-or-seed the reserved self-person (idempotent singleton, {@link SELF_OWNER}
   * scope). Created via {@link createSubject} — NOT {@link findOrCreate} — and in its
   * OWN owner scope, so the seed can neither collide on the canonical UNIQUE index
   * nor merge into a same-named user person (self-identity is the flag + the reserved
   * scope, not the name). This lazy seed IS the S4a self-subject bootstrap — the first
   * 'user'-assigned task (live write or backfill) mints it, and nothing mints it
   * otherwise (anti-manie: no self-person until a task needs one).
   */
  findOrCreateSelfPerson(): string {
    const existing = this.findSelfPerson();
    if (existing) return existing.id;
    return this.createSubject({ kind: 'person', name: SELF_PERSON_NAME, isSelf: true, ownerUserId: SELF_OWNER });
  }

  /**
   * WRITE-path resolution of a task's free-text `assignee` to an `assignee_subject_id`:
   *   null/'' → null · 'user' → the reserved self-person · else → a person subject
   *   (canonical-deduped via {@link findOrCreate}).
   * ('lynox' never reaches here — an assignee='lynox' row is a TRIGGER, not a task,
   * split off at `task-manager.ts` `willBeTrigger`.) MAY create subjects (self-person
   * / a named person) — the caller gates this on `subject_graph_enabled` so a flag-OFF
   * engine.db stays subject-free.
   */
  resolveAssigneeToSubjectId(assignee: string | null | undefined, ownerUserId = DEFAULT_OWNER): string | null {
    const a = assignee?.trim();
    if (!a) return null;
    if (a === 'user') return this.findOrCreateSelfPerson();
    // An ambiguous assignee gets no subject link, the same answer this method already
    // gives for an empty one. Nothing is lost by it: `TaskStore` is an ADDITIVE mirror and
    // the legacy `history.db` row stays authoritative, so the free-text assignee survives
    // there and the task stays findable by it. Only the graph EDGE is withheld — two
    // people answer to that name, and picking one puts a task on the wrong person's list.
    const r = this.findOrCreate({ kind: 'person', name: a, ownerUserId });
    return r.ambiguous ? null : r.id;
  }

  /**
   * READ-FILTER resolution of an assignee value to a subject id WITHOUT creating
   * (a read must never write): 'user' → the existing self-person (null if unseeded),
   * else → the canonical/alias person match (null if none). A null result means the
   * caller returns NO rows — faithful to the legacy string-exact filter, which also
   * matched nothing for an assignee no task carries.
   *
   * DELIBERATE divergence from the legacy string-exact filter: because names dedupe to
   * ONE subject case-/alias-insensitively on write, a filter on any surface form of a
   * person (`'Bob'`/`'bob'`/an alias) resolves to that one subject and returns ALL of
   * their tasks — identity-based, not string-literal. This is the intended, more
   * correct behaviour (they are the same person); it never crosses the scope filter.
   */
  resolveAssigneeFilter(assignee: string, ownerUserId = DEFAULT_OWNER): string | null {
    const a = assignee.trim();
    if (!a) return null;
    if (a === 'user') return this.findSelfPerson()?.id ?? null;
    return (this.findCanonical(a, 'person', ownerUserId) ?? this.findByAlias(a, 'person', ownerUserId))?.id ?? null;
  }

  // ── Reads ─────────────────────────────────────────────────────

  getSubject(id: string): SubjectRow | null {
    return this.db.prepare('SELECT * FROM subjects WHERE id = ?').get(id) as SubjectRow | undefined ?? null;
  }

  listSubjects(opts?: { kind?: string | undefined; ownerUserId?: string | undefined; includeArchived?: boolean | undefined }): SubjectRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (opts?.kind) { where.push('kind = ?'); args.push(opts.kind); }
    if (opts?.ownerUserId) { where.push('owner_user_id = ?'); args.push(opts.ownerUserId); }
    if (!opts?.includeArchived) where.push('archived_at IS NULL');
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM subjects ${clause} ORDER BY updated_at DESC, id ASC`).all(...args) as SubjectRow[];
  }

  /**
   * One page of active subjects of the given kinds, newest change first, without the embedding.
   * The page is cut in the query, so a caller paging through every subject reads each row once.
   * `id` breaks ties in `updated_at`, so pages do not overlap or skip rows that share a timestamp.
   */
  listSubjectPage(opts: { kinds: readonly string[]; limit: number; offset: number }): SubjectListRow[] {
    const limit = boundedCount(opts.limit);
    if (opts.kinds.length === 0 || limit === 0) return [];
    const kinds = opts.kinds.map(() => '?').join(', ');
    return this.db.prepare(
      `SELECT ${SUBJECT_LIST_COLUMNS} FROM subjects WHERE kind IN (${kinds}) AND archived_at IS NULL `
      + 'ORDER BY updated_at DESC, id ASC LIMIT ? OFFSET ?',
    ).all(...opts.kinds, limit, boundedCount(opts.offset)) as SubjectListRow[];
  }

  /**
   * The next `limit` active subjects of the given kinds after the subject `after` (by id, ascending;
   * `null` starts at the first), without the embedding. A caller walking every subject passes the
   * last id it got, so each call reads one page through the primary-key index and the whole walk is
   * linear in the number of subjects, where an OFFSET re-reads and re-sorts every row before it.
   */
  listSubjectsAfter(opts: { kinds: readonly string[]; after: string | null; limit: number }): SubjectListRow[] {
    const limit = boundedCount(opts.limit);
    if (opts.kinds.length === 0 || limit === 0) return [];
    const kinds = opts.kinds.map(() => '?').join(', ');
    // The unary `+` keeps SQLite off the kind and archived indexes: walking the primary key in
    // order is what makes each page a range read; with either index it sorts every row per page.
    const where = `+kind IN (${kinds}) AND +archived_at IS NULL${opts.after === null ? '' : ' AND id > ?'}`;
    const args: unknown[] = [...opts.kinds];
    if (opts.after !== null) args.push(opts.after);
    return this.db.prepare(
      `SELECT ${SUBJECT_LIST_COLUMNS} FROM subjects WHERE ${where} ORDER BY id ASC LIMIT ?`,
    ).all(...args, limit) as SubjectListRow[];
  }

  /**
   * The next `limit` subjects after the subject `after` (by id, ascending; `null` starts at the
   * first), of every kind, archived and merged ones included, without the embedding. For the data
   * export, which carries every stored subject: a walk by key reads each row once.
   */
  listEverySubjectAfter(after: string | null, limit: number): SubjectListRow[] {
    const n = boundedCount(limit);
    if (n === 0) return [];
    return this.db.prepare(
      `SELECT ${SUBJECT_LIST_COLUMNS} FROM subjects${after === null ? '' : ' WHERE id > ?'} ORDER BY id ASC LIMIT ?`,
    ).all(...(after === null ? [] : [after]), n) as SubjectListRow[];
  }

  /** Count subjects, optionally restricted to a set of kinds. Active only unless `includeArchived`. */
  count(opts?: { kinds?: readonly string[] | undefined; includeArchived?: boolean | undefined }): number {
    const where: string[] = [];
    const args: unknown[] = [];
    if (opts?.kinds && opts.kinds.length > 0) {
      where.push(`kind IN (${opts.kinds.map(() => '?').join(', ')})`);
      args.push(...opts.kinds);
    }
    if (!opts?.includeArchived) where.push('archived_at IS NULL');
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM subjects ${clause}`).get(...args) as { n: number }).n;
  }

  /**
   * memory_subjects link counts for a set of subjects — the KG "mention count"
   * proxy (how many memories reference each subject). One GROUP BY, not N+1.
   */
  getMentionCounts(subjectIds: string[]): Map<string, number> {
    const counts = new Map<string, number>();
    if (subjectIds.length === 0) return counts;
    const placeholders = subjectIds.map(() => '?').join(', ');
    const rows = this.db.prepare(
      `SELECT subject_id AS id, COUNT(*) AS n FROM memory_subjects WHERE subject_id IN (${placeholders}) GROUP BY subject_id`,
    ).all(...subjectIds) as { id: string; n: number }[];
    for (const r of rows) counts.set(r.id, r.n);
    return counts;
  }

  // ── Orphan-subject reap ────────────────────────────

  /**
   * Why (if at all) a subject is still REFERENCED — the single reference oracle behind the
   * orphan-subject reap. Returns a short reason, `'missing'` for an unknown id, or `null`
   * when NOTHING holds the row: then its only content is its plaintext `name`, and an
   * erasure that just deleted the memories which minted it may delete the subject too.
   *
   * What counts as a reference — every column {@link REPOINT_TARGETS} lists (the same list
   * a merge repoints, so the two never drift apart), the `memory_subjects` junction, a
   * `merged_into` redirect onto it, the operator self, the cross-DB anchors the caller
   * supplies via {@link SubjectExternalRefs}, and a 1:1 detail row carrying substantive data
   * (a CRM contact with an email is a record in its own right, memory or not).
   *
   * What deliberately does NOT count: `subject_cooccurrences`. It is a DERIVED
   * materialization of the junction ({@link MemoryGraphStore.rebuildCooccurrences}
   * recomputes it from scratch); counting it would keep every once-co-mentioned subject
   * alive forever, and on a real corpus the reap would never fire (our own instance's engine.db:
   * 1171 cooccurrence rows over 574 subjects). `archived_at` is not a reference either —
   * an archived row still carries the name.
   */
  referenceReason(subjectId: string, external: SubjectExternalRefs): string | null {
    const row = this.getSubject(subjectId);
    if (!row) return 'missing';
    if (row.is_self === 1) return 'is_self';
    // engine.db probes first — all indexed, same connection, and the junction alone settles
    // the common case; the two cross-DB probes (separate handles, a schema scan on the
    // datastore side) come last so they run only for a subject nothing local holds.
    if (this.db.prepare('SELECT 1 FROM memory_subjects WHERE subject_id = ? LIMIT 1').get(subjectId)) {
      return 'referenced-by-memory_subjects';
    }
    for (const t of REPOINT_TARGETS) {
      // Table/column names are the STATIC literals above, never input — same injection
      // argument as the merge repoint. A relationship whose two ends are the SAME subject
      // is the self-loop `executeMerge` leaves when two directly related subjects are
      // folded (A→B becomes canon→canon): it describes nothing but the subject itself, so
      // it is not a holder — counting it would make every such canonical unreapable.
      const selfLoop = t.table === 'relationships' ? ' AND from_subject_id <> to_subject_id' : '';
      if (this.db.prepare(`SELECT 1 FROM "${t.table}" WHERE "${t.column}" = ?${selfLoop} LIMIT 1`).get(subjectId)) {
        return `referenced-by-${t.table}.${t.column}`;
      }
    }
    // `Object.hasOwn`: `kind` is a checked enum on every write path, but a row written
    // straight into the DB with a prototype key (`constructor`) would otherwise make the
    // lookup truthy and the SQL below unparseable — which aborts the erase.
    const detail = Object.hasOwn(DETAIL_TABLE, row.kind) ? DETAIL_TABLE[row.kind] : undefined;
    if (detail) {
      // A detail kind WITHOUT a substantive predicate is treated as held by any row at all:
      // fail-closed, so forgetting the predicate for a new kind keeps subjects rather than
      // reaping CRM data. The coverage sweep asserts the map is complete for today's kinds.
      const substantive = Object.hasOwn(DETAIL_SUBSTANTIVE_PREDICATE, row.kind) ? DETAIL_SUBSTANTIVE_PREDICATE[row.kind] : undefined;
      const where = substantive ? `subject_id = ? AND (${substantive})` : 'subject_id = ?';
      if (this.db.prepare(`SELECT 1 FROM "${detail.table}" WHERE ${where} LIMIT 1`).get(subjectId)) {
        return 'has-detail';
      }
    }
    if (external.isThreadAnchor(subjectId)) return 'thread-anchor';
    if (external.hasRecords(subjectId)) return 'record';
    // LAST, deliberately: `merge-target` must mean "nothing else holds this canonical —
    // only the archived shells of the duplicates it absorbed still point at it". Returned
    // earlier, it would hide a CRM detail row, a thread anchor or a record on the canonical
    // (a merge moves all of those onto it), and `reapOrphans`' closure branch — which only
    // inspects the shells — would reap a canonical something real still holds.
    if (this.db.prepare('SELECT 1 FROM subjects WHERE merged_into = ? LIMIT 1').get(subjectId)) return 'merge-target';
    return null;
  }

  /**
   * The transitive set of merged-away duplicates redirecting (via `merged_into`) onto
   * `canonicalId` — the archived shells {@link executeMerge} leaves behind, whose own
   * links were all repointed onto the canonical. A BFS so a chain (A→B→C) is one closure.
   */
  private _mergeDupClosure(canonicalId: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>([canonicalId]);
    const queue = [canonicalId];
    const dupsOf = this.db.prepare('SELECT id FROM subjects WHERE merged_into = ?');
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const { id } of dupsOf.all(cur) as Array<{ id: string }>) {
        if (seen.has(id)) continue;
        seen.add(id);
        out.push(id);
        queue.push(id);
      }
    }
    return out;
  }

  /**
   * For a canonical whose {@link referenceReason} is `merge-target`: the archived shell closure
   * that would be reaped TOGETHER with it, or `null` when a shell is still held by something
   * real (a thread anchor a failed repoint left on a dup id keeps the canonical too).
   *
   * Extracted so the decision has ONE home: {@link reapOrphans} executes it, and the operator
   * report (`src/scripts/subject-sweep.ts --orphans`) shows the same unit. A report that listed
   * the shell alone, or hid the canonical behind its own redirect, would not describe what an
   * apply actually takes — and that report is what the operator decides on.
   */
  mergeTargetClosure(canonicalId: string, external: SubjectExternalRefs): string[] | null {
    const closure = this._mergeDupClosure(canonicalId);
    const shellHeld = closure.some(dup => {
      const r = this.referenceReason(dup, external);
      return r !== null && r !== 'merge-target';
    });
    return shellHeld ? null : closure;
  }

  /**
   * Hard-delete every candidate {@link referenceReason} finds unreferenced — the
   * orphan-subject reap an erasure owes (after a GDPR erase the `subjects` row
   * survived with its plaintext name). Runs to a FIXPOINT: deleting one candidate can
   * release another (a parent whose only child was itself a candidate), and the outcome
   * must not depend on iteration order. Bounded by the candidate count per pass.
   *
   * The CALLER owns the transaction — `purgeMemories` runs this INSIDE the memory delete, so
   * a failure there rolls the whole erase back (and the erase's re-throw contract makes it
   * retryable); `gcInactiveStubs` opens one around the reap alone, so a mid-closure failure
   * leaves no half-reaped shells either way. The DELETE
   * cascades through the schema (detail row, junction, cooccurrences, relationships) and
   * SET-NULLs the soft pointers — by construction none of those exist for an unreferenced
   * subject except the derived cooccurrence rows, which is exactly the residue that should
   * go with it. Returns the ids actually deleted.
   */
  reapOrphans(candidateIds: Iterable<string>, external: SubjectExternalRefs): string[] {
    const pending = new Set(candidateIds);
    const reaped: string[] = [];
    const del = this.db.prepare('DELETE FROM subjects WHERE id = ?');
    let progressed = true;
    while (progressed && pending.size > 0) {
      progressed = false;
      for (const id of [...pending]) {
        const reason = this.referenceReason(id, external);
        if (reason === 'missing') { pending.delete(id); continue; }
        if (reason === 'merge-target') {
          // A canonical that absorbed duplicates is pointed at by their archived shells
          // (`merged_into`) forever — the shells' own links were all repointed onto it, so
          // they never become candidates themselves. Read literally, `merge-target` would
          // make every once-merged subject unreapable and keep BOTH plaintext names. So a
          // canonical goes together with its whole shell closure when nothing but that
          // closure holds any of them; a shell something else still holds (a thread anchor
          // a failed repoint left on the dup id) keeps the canonical too. Rolling the merge
          // back is moot once the canonical itself is erased.
          const closure = this.mergeTargetClosure(id, external);
          if (closure === null) continue;
          for (const dup of closure) if (del.run(dup).changes > 0) reaped.push(dup);
          if (del.run(id).changes > 0) reaped.push(id);
          pending.delete(id);
          progressed = true;
          continue;
        }
        if (reason !== null) continue;
        if (del.run(id).changes > 0) reaped.push(id);
        pending.delete(id);
        progressed = true;
      }
    }
    return reaped;
  }

  /**
   * The person's email as a search form for an erasure, or null when none is stored. Throws
   * {@link UndecryptableTextError} when it cannot be decrypted: {@link getPersonDetail} would hand
   * back the ciphertext, and a search for that finds nothing without saying so.
   */
  personEmailForErasure(subjectId: string): string | null {
    const row = this.db.prepare('SELECT email FROM people WHERE subject_id = ?').get(subjectId) as { email: string | null } | undefined;
    if (!row?.email) return null;
    const email = this.engine.tryDec(row.email);
    if (email === null) throw new UndecryptableTextError('contact details');
    return email;
  }

  /** The archived shells merged (transitively) into `canonicalId`; see {@link eraseSubject}. */
  mergedShellIds(canonicalId: string): string[] {
    return this._mergeDupClosure(canonicalId);
  }

  /**
   * Hard-delete one subject and the archived shells merged into it, whatever still points at
   * it — the last step of erasing one person ({@link reapOrphans} keeps a subject anything
   * holds, which is the opposite of what an erasure request asks for). The schema does the
   * rest: the detail row (`people`: email, phone), relationships, the memory junction and
   * cooccurrences cascade; tasks, triggers, connections and artifacts keep their rows with the
   * pointer set to NULL. Cross-database pointers (a history.db thread anchor, a datastore cell)
   * are not reached and are left pointing at an id that no longer exists.
   *
   * The owner's own subject is refused. Returns the ids deleted, empty when it is already gone,
   * so a retry after a later failure is a no-op here.
   */
  eraseSubject(canonicalId: string): string[] {
    return this.db.transaction(() => {
      const row = this.getSubject(canonicalId);
      if (!row) return [];
      if (row.is_self === 1) throw new SelfSubjectErasureError();
      const doomed = [...this._mergeDupClosure(canonicalId), canonicalId];
      const del = this.db.prepare('DELETE FROM subjects WHERE id = ?');
      return doomed.filter(id => del.run(id).changes > 0);
    }).immediate();
  }

  /** Soft-archive (queries default to active; cascades remain via FK ON DELETE on hard purge). */
  archiveSubject(id: string): void {
    this.db.prepare("UPDATE subjects SET archived_at = datetime('now'), updated_at = datetime('now') WHERE id = ? AND archived_at IS NULL").run(id);
  }

  /**
   * Set (string) or clear (null) a subject's parent — the hierarchy edge the
   * context-scoping walk-up ascends (Projekt→Kunde→…). `findOrCreate`/`createSubject`
   * accept `parentId` at insert; this is the only mutator for an EXISTING subject.
   * Rejects the 1-cycle (self-parent); deeper cycle-safety is the walk-up's job
   * ({@link getAncestors}'s visited-set/depth cap — a cycle can form across several
   * setParent calls, so it is caught on the read side, not here).
   */
  setParent(subjectId: string, parentId: string | null): void {
    if (parentId === subjectId) {
      throw new Error(`setParent: a subject cannot be its own parent (${subjectId})`);
    }
    this.db.prepare(
      "UPDATE subjects SET parent_id = ?, updated_at = datetime('now') WHERE id = ?",
    ).run(parentId, subjectId);
  }

  /**
   * Walk the `parent_id` chain UP from `subjectId` to the root, returning the STRICT
   * ancestors nearest-first (parent, grandparent, …) — the subject itself is excluded.
   * This is the context-scoping walk-up (Slice C): a thread anchored to a project
   * ascends Projekt→Kunde→… so recall can weight the whole hierarchy.
   *
   * Cycle-safe by construction — the deferred safety {@link setParent} names. An
   * iterative walk with an EXPLICIT visited-set terminates a `parent_id` loop (which
   * can form across several setParent calls — the 1-cycle guard alone cannot prevent
   * it), and a hard `maxDepth` cap bounds a pathological chain. Chosen over a bare
   * `WITH RECURSIVE` (getScopeTree-style): SQLite's recursive CTE cannot carry a
   * visited-set cheaply, so a cyclic edge would re-enumerate to the cap; the chain is
   * short (Kunde→Projekt = depth 1-2), so the per-hop PK lookups are negligible and
   * page-cached. A dangling `parent_id` (soft cross-ref to a purged subject) simply
   * ends the walk. Archived ancestors ARE included — the hierarchy edge is structural,
   * independent of a soft-archive.
   */
  getAncestors(subjectId: string, maxDepth = 32): SubjectRow[] {
    const out: SubjectRow[] = [];
    const visited = new Set<string>([subjectId]);
    let current = this.getSubject(subjectId);
    let depth = 0;
    while (current?.parent_id && depth < maxDepth) {
      if (visited.has(current.parent_id)) break; // cycle guard
      const parent = this.getSubject(current.parent_id);
      if (!parent) break; // dangling parent ref (purged ancestor)
      out.push(parent);
      visited.add(parent.id);
      current = parent;
      depth++;
    }
    return out;
  }

  // ── Detail tables (enc boundary lives here) ───────────────────

  /**
   * Upsert person detail — MERGE semantics: an omitted field preserves the
   * stored value (a later `{role}` call does not wipe a prior `{email}`). To set
   * a field, pass it. email/phone are encrypted at rest; name stays on `subjects`
   * (plaintext).
   */
  setPersonDetail(subjectId: string, d: PersonDetail): void {
    // `type` re-binds the raw param in DO UPDATE (NOT excluded.type) — the VALUES
    // COALESCE(?, 'contact') defaults a fresh insert, but that default would leak
    // through excluded.type and clobber a stored value on a bare update.
    this.db.prepare(`
      INSERT INTO people (subject_id, email, phone, role, type)
      VALUES (?, ?, ?, ?, COALESCE(?, 'contact'))
      ON CONFLICT(subject_id) DO UPDATE SET
        email = COALESCE(excluded.email, email),
        phone = COALESCE(excluded.phone, phone),
        role  = COALESCE(excluded.role, role),
        type  = COALESCE(?, type)
    `).run(
      subjectId,
      d.email ? this.engine.enc(d.email) : null,
      d.phone ? this.engine.enc(d.phone) : null,
      d.role ?? null,
      d.type ?? null,
      d.type ?? null,
    );
  }

  getPersonDetail(subjectId: string): (PersonDetail & { subject_id: string }) | null {
    const row = this.db.prepare('SELECT * FROM people WHERE subject_id = ?').get(subjectId) as
      { subject_id: string; email: string | null; phone: string | null; role: string | null; type: string } | undefined;
    if (!row) return null;
    return {
      subject_id: row.subject_id,
      email: row.email ? this.engine.dec(row.email) : undefined,
      phone: row.phone ? this.engine.dec(row.phone) : undefined,
      role: row.role ?? undefined,
      type: row.type,
    };
  }

  /**
   * Upsert organization detail — MERGE semantics (see {@link setPersonDetail}).
   * `vat_id` is a tax identifier (PII for sole proprietors) → encrypted at rest;
   * `domain` stays plaintext (often public + a future lookup key). Neither is
   * indexed, so encrypting vat_id breaks no query.
   */
  setOrganizationDetail(subjectId: string, d: OrganizationDetail): void {
    this.db.prepare(`
      INSERT INTO organizations (subject_id, domain, vat_id, country, type)
      VALUES (?, ?, ?, ?, COALESCE(?, 'other'))
      ON CONFLICT(subject_id) DO UPDATE SET
        domain  = COALESCE(excluded.domain, domain),
        vat_id  = COALESCE(excluded.vat_id, vat_id),
        country = COALESCE(excluded.country, country),
        type    = COALESCE(?, type)
    `).run(
      subjectId,
      d.domain ?? null,
      d.vat_id ? this.engine.enc(d.vat_id) : null,
      d.country ?? null,
      d.type ?? null,
      d.type ?? null,
    );
  }

  getOrganizationDetail(subjectId: string): (OrganizationDetail & { subject_id: string }) | null {
    const row = this.db.prepare('SELECT * FROM organizations WHERE subject_id = ?').get(subjectId) as
      { subject_id: string; domain: string | null; vat_id: string | null; country: string | null; type: string } | undefined;
    if (!row) return null;
    return {
      subject_id: row.subject_id,
      domain: row.domain ?? undefined,
      vat_id: row.vat_id ? this.engine.dec(row.vat_id) : undefined,
      country: row.country ?? undefined,
      type: row.type,
    };
  }

  // ── Retroactive merge + redirect (PR-C dedup) ─────────────────

  /**
   * Chase the `merged_into` redirect chain from `id` to its TERMINAL (the canonical a
   * duplicate was folded into). Returns `id` unchanged when it was never merged. Any stale
   * id still held somewhere (a soft cross-file ref, a cached UI id, a DataStore cell not yet
   * repointed) resolves forward through this instead of dangling on an archived stub.
   * NOTE: the terminal is normally active, but this only follows `merged_into` — it does NOT
   * assert liveness, so a canonical archived AFTER the merge yields an archived terminal; a
   * caller that needs an active subject must check `archived_at` itself. Cycle-safe
   * (visited-set + hop cap, like {@link getAncestors}); a dangling redirect ends the walk at
   * the last known id.
   */
  resolveActiveSubject(id: string, maxHops = 16): string {
    const seen = new Set<string>([id]);
    let current = this.getSubject(id);
    let hops = 0;
    while (current?.merged_into && hops < maxHops) {
      if (seen.has(current.merged_into)) break;      // cycle guard
      const next = this.getSubject(current.merged_into);
      if (!next) break;                              // dangling redirect → last known id
      seen.add(next.id);
      current = next;
      hops++;
    }
    return current?.id ?? id;
  }

  /**
   * Person-only WRITE-time subset resolver (the "Ada ⊂ Dr. Ada Lovelace" dedup
   * at the source). Tries, in order: exact canonical → alias → an UNAMBIGUOUS token
   * subset of exactly ONE active person in the owner scope (titles stripped) — folding
   * the surface form in as an ALIAS of that person rather than minting a duplicate.
   * Ambiguous (0 or ≥2 supersets — e.g. "Alan" under both "Alan Turing" and
   * "Alan Kay") falls through to a fresh subject: aliasing a mention is safe,
   * GUESSING which of two people is not. Person-only + name-cased by design (same
   * conservatism as the extractor person-shape gate).
   */
  resolvePersonSubject(
    name: string,
    opts?: { aliases?: string[] | undefined; ownerUserId?: string | undefined },
  ): { id: string; created: boolean; resolved: 'canonical' | 'alias' | 'subset' | 'created' }
    | { ambiguous: true; candidateIds: readonly string[] } {
    const owner = opts?.ownerUserId ?? DEFAULT_OWNER;
    const surfaceForms = [name, ...(opts?.aliases ?? [])];
    const canonical = this.findCanonical(name, 'person', owner);
    if (canonical) { this._mergeAliases(canonical, surfaceForms); return { id: canonical.id, created: false, resolved: 'canonical' }; }
    const aliasHit = this.findByAliasResolved(name, 'person', owner);
    if (aliasHit.row) { this._mergeAliases(aliasHit.row, surfaceForms); return { id: aliasHit.row.id, created: false, resolved: 'alias' }; }
    // AMBIGUOUS alias → hand the question back, do NOT continue. The steps below
    // (normalized fallback, token-equal fold, subset scan) are progressively LOOSER
    // matchers, so falling through on "two people already carry this name" could bind it
    // to a THIRD person who carried neither — worse than the behaviour being fixed, which
    // at least picked one of the two real candidates. A fail-closed that routes into a
    // looser matcher is not fail-closed. Minting is equally wrong here: a fresh person
    // row named after a name two people answer to is an identity this store invented.
    if (aliasHit.ambiguous) return { ambiguous: true, candidateIds: aliasHit.ids };
    // Normalized fallback (mirrors findOrCreate): a punctuation/collapsed-whitespace variant
    // of an already-stored clean name converges — token-equal forms differ only by trailing
    // "." or doubled spaces, which findCanonical misses and the subset scan (STRICT superset)
    // won't catch, so without this a "Ada Lovelace." would mint a duplicate of "Ada Lovelace".
    const normalized = normalizeSubjectName('person', name);
    if (normalized !== name) {
      const normHit = this.findCanonical(normalized, 'person', owner);
      if (normHit) { this._mergeAliases(normHit, surfaceForms); return { id: normHit.id, created: false, resolved: 'canonical' }; }
    }

    const tokens = personNameTokens(name);
    if (tokens.length > 0) {
      // Projected id+name only (NOT listSubjects, which SELECT *s the embedding BLOB +
      // filesorts): this is the write path once wired (PR-C2), one scan per new person
      // surface form. No sort needed — we only test each candidate's token superset.
      const rows = this.db.prepare(
        "SELECT id, name FROM subjects WHERE kind = 'person' AND owner_user_id = ? AND archived_at IS NULL",
      ).all(owner) as Array<{ id: string; name: string }>;
      // (a) Title-stripped token-EQUAL fold: "Dr. Ada Lovelace" vs stored "Ada Lovelace" share
      // the SAME content tokens, so findCanonical + the normalized fallback miss (honorific /
      // punctuation differ) and the STRICT subset scan rejects equal sets — a permanent dup.
      // Fold the variant in as an alias when the match is UNAMBIGUOUS (exactly one).
      const key = tokens.slice().sort().join(' ');
      const equal = rows.filter(s => personTokenKey(s.name) === key);
      if (equal.length === 1) {
        const target = this.getSubject(equal[0]!.id)!;
        this._mergeAliases(target, surfaceForms);
        return { id: target.id, created: false, resolved: 'canonical' };
      }
      // (b) STRICT subset fold — but a generational suffix (Jr/Sr/II) is identity-bearing, so
      // "John Smith" is NOT folded into "John Smith Jr" (a father into his son).
      if (equal.length === 0) {
        const supersets = rows.filter(s => isPersonSubsetSafe(tokens, personNameTokens(s.name)));
        if (supersets.length === 1) {
          const target = this.getSubject(supersets[0]!.id)!;
          this._mergeAliases(target, surfaceForms);
          return { id: target.id, created: false, resolved: 'subset' };
        }
      }
      // ambiguous (0/≥2 equal-key, or 0/≥2 supersets) → mint a fresh subject (never guess).
    }
    const id = this.createSubject({ kind: 'person', name, aliases: surfaceForms, ownerUserId: owner });
    return { id, created: true, resolved: 'created' };
  }

  /**
   * Validate a merge + capture its complete before-image, READ-ONLY (no mutation).
   * The caller persists the returned entry BEFORE calling {@link executeMerge} — a
   * merge repoints/deletes rows the ledger is the only record of, so a
   * mutate-then-crash-before-persist would be irreversible (the archive-sweep lesson).
   *
   * Refuses (returns `{ok:false}`, never throws) on: unknown id, same subject, a KIND
   * mismatch, an OWNER mismatch (NEVER crosses `owner_user_id`), either side being the
   * operator self, or either side already merged / the canonical archived. `dup` MAY be
   * already archived (a swept junk row folded into a real one) — its archive state is
   * captured + restored on rollback.
   */
  planMerge(dupId: string, canonicalId: string): MergeResult {
    const dup = this.getSubject(dupId);
    const canonical = this.getSubject(canonicalId);
    if (!dup) return { ok: false, reason: `dup subject not found: ${dupId}` };
    if (!canonical) return { ok: false, reason: `canonical subject not found: ${canonicalId}` };
    if (dup.id === canonical.id) return { ok: false, reason: 'cannot merge a subject into itself' };
    if (dup.kind !== canonical.kind) return { ok: false, reason: `kind mismatch: ${dup.kind} ≠ ${canonical.kind}` };
    if (dup.owner_user_id !== canonical.owner_user_id) return { ok: false, reason: 'owner_user_id mismatch — a merge never crosses owners' };
    if (dup.is_self === 1 || canonical.is_self === 1) return { ok: false, reason: 'cannot merge the operator self-subject' };
    if (dup.merged_into) return { ok: false, reason: `dup already merged into ${dup.merged_into}` };
    if (canonical.merged_into) return { ok: false, reason: `canonical is itself merged into ${canonical.merged_into}` };
    if (canonical.archived_at) return { ok: false, reason: 'canonical is archived' };

    const db = this.db;
    const repoints: MergeLedgerEntry['repoints'] = [];
    for (const t of REPOINT_TARGETS) {
      const rows = db.prepare(`SELECT "${t.pkCol}" AS pk FROM "${t.table}" WHERE "${t.column}" = ?`).all(dupId) as Array<{ pk: string }>;
      let pks = rows.map(r => r.pk);
      // subjects.parent_id: exclude the canonical itself (self-parent handled separately).
      if (t.table === 'subjects' && t.column === 'parent_id') pks = pks.filter(pk => pk !== canonicalId);
      if (pks.length > 0) repoints.push({ table: t.table, pkCol: t.pkCol, column: t.column, pks });
    }

    const dupMs = db.prepare('SELECT memory_id, mention_type, created_at FROM memory_subjects WHERE subject_id = ?')
      .all(dupId) as Array<{ memory_id: string; mention_type: string; created_at: string }>;
    const canonicalMs = db.prepare('SELECT memory_id FROM memory_subjects WHERE subject_id = ?')
      .all(canonicalId) as Array<{ memory_id: string }>;

    const cooccurrences = db.prepare(
      'SELECT subject_a_id AS a, subject_b_id AS b, count, last_seen_at FROM subject_cooccurrences WHERE subject_a_id = ? OR subject_b_id = ?',
    ).all(dupId, dupId) as MergeLedgerEntry['cooccurrences'];

    const detailDef = DETAIL_TABLE[dup.kind];
    const detail = detailDef
      ? {
          table: detailDef.table,
          dupRow: (db.prepare(`SELECT * FROM "${detailDef.table}" WHERE subject_id = ?`).get(dupId) as Record<string, unknown> | undefined) ?? null,
          canonicalRow: (db.prepare(`SELECT * FROM "${detailDef.table}" WHERE subject_id = ?`).get(canonicalId) as Record<string, unknown> | undefined) ?? null,
        }
      : null;

    return {
      ok: true,
      entry: {
        dupId, canonicalId, kind: dup.kind, ownerUserId: dup.owner_user_id,
        dupArchivedAtWas: dup.archived_at,
        dupMergedIntoWas: dup.merged_into,
        canonicalAliasesWas: canonical.aliases,
        canonicalParentWasDup: canonical.parent_id === dupId,
        repoints,
        memorySubjects: { dupRows: dupMs, canonicalMemoryIdsBefore: canonicalMs.map(r => r.memory_id) },
        cooccurrences,
        detail,
      },
    };
  }

  /**
   * Apply a merge from its {@link planMerge} entry, in ONE atomic transaction:
   * repoint every plain FK dup→canonical, collision-safe-repoint memory_subjects,
   * drop the dup's derived co-occurrence rows, COALESCE-merge the 1:1 detail row
   * (canonical wins, dup fills its nulls), union the dup's name+aliases onto canonical,
   * then soft-archive the dup + stamp `merged_into`. A resulting relationship self-loop
   * (canonical↔canonical, only if the two were directly related) is left as harmless
   * noise — reads skip self-loops; deleting it would break the pure-repoint symmetry
   * the rollback relies on.
   */
  executeMerge(entry: MergeLedgerEntry): void {
    const db = this.db;
    const { dupId, canonicalId } = entry;
    // Defense-in-depth: executeMerge is public (the planMerge→persist→executeMerge split
    // is what makes the ledger crash-safe), so re-assert the boundary planMerge checked —
    // a stale or hand-built entry must NEVER repoint across owner_user_id or kind.
    const dupNow = this.getSubject(dupId);
    const canonNow = this.getSubject(canonicalId);
    if (!dupNow || !canonNow) throw new Error(`executeMerge: subject vanished (${dupId} / ${canonicalId})`);
    if (dupNow.owner_user_id !== canonNow.owner_user_id) throw new Error('executeMerge: owner_user_id mismatch — a merge never crosses owners');
    if (dupNow.kind !== canonNow.kind) throw new Error(`executeMerge: kind mismatch (${dupNow.kind} ≠ ${canonNow.kind})`);
    if (entry.kind !== dupNow.kind) throw new Error(`executeMerge: the entry's kind (${entry.kind}) is not the subjects' kind (${dupNow.kind})`);
    if (!entry.repoints.every(isRepointTarget)) throw new Error(`executeMerge: the merge entry ${FOREIGN_REPOINT_REASON}`);
    db.transaction(() => {
      // 1. Plain FK repoints (drive off the live column; the pks are the rollback record).
      for (const t of entry.repoints) {
        if (t.table === 'subjects' && t.column === 'parent_id') {
          // Only the captured children (canonical already excluded in planMerge).
          const stmt = db.prepare("UPDATE subjects SET parent_id = ?, updated_at = datetime('now') WHERE id = ? AND parent_id = ?");
          for (const pk of t.pks) stmt.run(canonicalId, pk, dupId);
        } else {
          db.prepare(`UPDATE "${t.table}" SET "${t.column}" = ? WHERE "${t.column}" = ?`).run(canonicalId, dupId);
        }
      }
      // Self-parent guard: canonical.parent_id was the dup → the dup is gone, so drop it.
      if (entry.canonicalParentWasDup) {
        db.prepare("UPDATE subjects SET parent_id = NULL, updated_at = datetime('now') WHERE id = ?").run(canonicalId);
      }

      // 2. memory_subjects: collision-safe (a memory mentioning BOTH already has the
      //    canonical link) — INSERT OR IGNORE the canonical link, then drop dup's.
      const insMs = db.prepare('INSERT OR IGNORE INTO memory_subjects (memory_id, subject_id, mention_type, created_at) VALUES (?, ?, ?, ?)');
      for (const r of entry.memorySubjects.dupRows) insMs.run(r.memory_id, canonicalId, r.mention_type, r.created_at);
      db.prepare('DELETE FROM memory_subjects WHERE subject_id = ?').run(dupId);

      // 3. co-occurrences are a DERIVED materialization — just drop the dup's; they
      //    recompute on the next co-mention (repointing risks PK collisions + self-pairs).
      db.prepare('DELETE FROM subject_cooccurrences WHERE subject_a_id = ? OR subject_b_id = ?').run(dupId, dupId);

      // 4. detail COALESCE-merge (values are raw/ciphertext bags — never decrypted here).
      if (entry.detail) {
        const def = DETAIL_TABLE[entry.kind]!;
        if (entry.detail.dupRow && !entry.detail.canonicalRow) {
          db.prepare(`UPDATE "${def.table}" SET subject_id = ? WHERE subject_id = ?`).run(canonicalId, dupId);
        } else if (entry.detail.dupRow && entry.detail.canonicalRow) {
          // Per-column COALESCE keeps the canonical's non-null values, filling its nulls from
          // the dup — EXCEPT a money pair's currency, which must follow its AMOUNT's owner: a
          // bare COALESCE would stitch the dup's amount onto the canonical's currency (5000 EUR
          // → 5000 "USD"). The currency takes the dup's value ONLY when the canonical's amount
          // was null (so the amount COALESCE also takes the dup's) — the whole pair moves as one.
          const pair = DETAIL_MONEY_PAIRS[entry.kind];
          const dupRow = entry.detail.dupRow as Record<string, unknown>;
          const sets = def.cols.map(c =>
            pair && c === pair.currency
              ? `"${c}" = CASE WHEN "${pair.amount}" IS NULL THEN ? ELSE "${c}" END`
              : `"${c}" = COALESCE("${c}", ?)`,
          ).join(', ');
          const vals = def.cols.map(c => dupRow[c] ?? null);
          db.prepare(`UPDATE "${def.table}" SET ${sets} WHERE subject_id = ?`).run(...vals, canonicalId);
          db.prepare(`DELETE FROM "${def.table}" WHERE subject_id = ?`).run(dupId);
        }
      }

      // 5. union dup's name + aliases onto canonical; 6. soft-archive dup + redirect.
      const canonicalRow = this.getSubject(canonicalId);
      const dupRow = this.getSubject(dupId);
      if (canonicalRow && dupRow) this._mergeAliases(canonicalRow, [dupRow.name, ...this._parseAliases(dupRow.aliases)]);
      db.prepare("UPDATE subjects SET merged_into = ?, archived_at = COALESCE(archived_at, datetime('now')), updated_at = datetime('now') WHERE id = ?")
        .run(canonicalId, dupId);
    })();
  }

  /**
   * Convenience: {@link planMerge} then {@link executeMerge} with no crash window
   * between (for tests + callers that persist the ledger from the returned entry
   * AFTER the fact is acceptable — the operator/agent surfaces persist BEFORE via the
   * split planMerge/executeMerge pair). Returns the same {@link MergeResult}.
   */
  mergeSubjects(dupId: string, canonicalId: string): MergeResult {
    const plan = this.planMerge(dupId, canonicalId);
    if (!plan.ok) return plan;
    this.executeMerge(plan.entry);
    return plan;
  }

  /**
   * Reverse a merge from its ledger entry, in ONE atomic transaction: un-archive +
   * un-redirect the dup (restoring its captured archive state), restore canonical's
   * exact aliases, restore the 1:1 detail rows, re-insert the derived co-occurrences,
   * split the memory_subjects links back, and repoint every captured FK back to the
   * dup. Un-archiving a name-deduped dup can (near-never — the two carried DIFFERENT
   * name forms, else they'd have auto-deduped) collide on the partial UNIQUE index. That
   * collision ABORTS the whole rollback (the transaction rolls back → the state stays
   * MERGED, never a half-reversed inconsistency) and returns `{ok:false}` — the caller
   * can leave it merged or resolve the colliding row and retry.
   */
  rollbackMerge(entry: MergeLedgerEntry): { ok: boolean; reason?: string } {
    const db = this.db;
    const { dupId, canonicalId } = entry;
    try {
      db.transaction(() => {
      // Every reversal step below is an `UPDATE … WHERE id = ?` or an `INSERT OR IGNORE`,
      // and SQLite reports "0 rows changed" for those exactly as it reports success. So a
      // ledger this database cannot actually reverse used to walk the whole reversal,
      // touch nothing (or the WRONG thing), commit, and return {ok:true} — while the tool
      // told the user the merge had been undone.
      //
      // The predicate is "is this merge in effect", not "do these rows exist". Presence
      // alone is too weak, and the gap is not academic: merge A→B, roll it back, merge
      // A→C, then replay the FIRST ledger. Both rows are present, so a presence check
      // passes — and the reversal then un-archives A while C still carries A's aliases,
      // i.e. it CORRUPTS the graph and reports success. Replaying one ledger twice has the
      // same shape. `merged_into === canonicalId` is strictly stronger and subsumes the
      // absent-row case, because an absent row cannot satisfy it.
      //
      // Absence is not a hypothetical cross-machine case either: `restoreBackup` is
      // ADDITIVE — it renames the files the manifest names and removes nothing else — so a
      // ledger written AFTER a backup survives the restore of the older engine.db and then
      // points at ids that database never had.
      //
      // Checked INSIDE the transaction so nothing can change these rows between the check
      // and the writes; `.immediate()` below takes the write lock up front, so opening
      // with a read no longer risks an unretryable SQLITE_BUSY_SNAPSHOT.
      if (dupId === canonicalId) {
        // `planMerge` refuses a self-merge, but this function consumes an operator-supplied
        // ledger file, so the normal path is not the only path.
        throw new Error('this merge ledger names the same entry on both sides — it cannot be a real merge');
      }
      // Step 6 builds its statements from the ledger's table and column names, so those are
      // checked against the list a merge writes before the first write.
      if (!entry.repoints.every(isRepointTarget)) throw new Error(`this merge ledger ${FOREIGN_REPOINT_REASON}`);
      const dupRow = db.prepare('SELECT merged_into, kind FROM subjects WHERE id = ?').get(dupId) as { merged_into: string | null; kind: string } | undefined;
      const canonRow = db.prepare('SELECT merged_into, aliases FROM subjects WHERE id = ?').get(canonicalId) as { merged_into: string | null; aliases: string } | undefined;
      const missing = [
        ...(dupRow ? [] : ['the merged-away entry']),
        ...(canonRow ? [] : ['the entry it was merged into']),
      ];
      if (missing.length > 0) {
        // Says what is TRUE (the rows are not here) rather than guessing WHY: "belongs to
        // another instance" would be wrong for this instance after a hard delete — and this
        // whole change exists because a message claimed more than it knew.
        throw new Error(
          `cannot reverse this merge here — ${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not in this subject graph (a ledger from another instance, or an entry deleted since)`,
        );
      }
      if (dupRow!.merged_into !== canonicalId) {
        throw new Error(
          dupRow!.merged_into === null
            ? 'this merge is not in effect — it has already been reversed. If an earlier rollback reported a PARTIAL failure, the engine side is already undone and only the datastore/thread side still needs attention; re-running the whole reversal is not the repair.'
            : `this merge is not in effect — the entry is currently merged into ${dupRow!.merged_into}, not into the entry this ledger names. Reversing it from here would un-archive the entry while the other merge still holds its aliases.`,
        );
      }
      // A canonical that has itself been merged since (A→B, then B→C) carries this merge's
      // result on a third entry now: C holds B's aliases, and the rows A brought. Reversing
      // A→B from here would un-archive A and restore B while C keeps what the merge moved —
      // the data stays split and the call would report success. The newer merge goes back
      // first; then this ledger is in effect again.
      if (canonRow!.merged_into !== null) {
        throw new Error(
          `this merge is not in effect — the entry it was merged into has since been merged into ${canonRow!.merged_into}. Reverse that newer merge first; this one can be reversed after it.`,
        );
      }
      // Step 3 picks the detail table by the ledger's kind; a merge never crosses kinds, so a
      // ledger whose kind is not the entry's own was not written for this entry.
      if (dupRow!.kind !== entry.kind) {
        throw new Error(`this merge ledger names the kind ${entry.kind}, but the entry is a ${dupRow!.kind} — nothing was changed`);
      }

      // 1. restore dup archive/redirect state. A UNIQUE-index collision here THROWS →
      //    the transaction rolls back atomically (no partial reversal).
      db.prepare("UPDATE subjects SET merged_into = ?, archived_at = ?, updated_at = datetime('now') WHERE id = ?")
        .run(entry.dupMergedIntoWas, entry.dupArchivedAtWas, dupId);

      // 2. restore canonical aliases + self-parent. The before-image goes back verbatim only
      //    while the list is still the merge's own result. The canonical keeps learning forms
      //    after a merge (`findOrCreate` folds every new surface form into it), and writing the
      //    before-image over them dropped each one. So when the list has moved since, the merge's
      //    own additions — the dup's forms that were not there before — are taken out and the
      //    rest stays. `unionAliases` is the same function the merge used to add them.
      const dupNow = this.getSubject(dupId)!;
      const mergedAliases = unionAliases(entry.canonicalAliasesWas, [dupNow.name, ...this._parseAliases(dupNow.aliases)]);
      const aliasesNow = canonRow!.aliases;
      const aliasesRestored = aliasesNow === mergedAliases.json
        ? entry.canonicalAliasesWas
        : JSON.stringify(withoutForms(this._parseAliases(aliasesNow), mergedAliases.added));
      db.prepare("UPDATE subjects SET aliases = ?, updated_at = datetime('now') WHERE id = ?").run(aliasesRestored, canonicalId);
      if (entry.canonicalParentWasDup) db.prepare("UPDATE subjects SET parent_id = ? WHERE id = ?").run(dupId, canonicalId);

      // 3. detail rollback (inverse of the COALESCE-merge). A column the owner edited AFTER the
      //    merge keeps its edit: the before-image is written only where the row still holds the
      //    merge's own result, which `coalesceDetailRow` recomputes from the ledger the way the
      //    merge computed it. A money pair is judged as one, because its currency follows its
      //    amount's owner.
      if (entry.detail) {
        const def = DETAIL_TABLE[entry.kind]!;
        const cols = def.cols;
        const rowNow = (db.prepare(`SELECT * FROM "${def.table}" WHERE subject_id = ?`).get(canonicalId) as Record<string, unknown> | undefined) ?? null;
        const insCols = ['subject_id', ...cols];
        const insertDup = db.prepare(`INSERT OR REPLACE INTO "${def.table}" (${insCols.map(c => `"${c}"`).join(', ')}) VALUES (${insCols.map(() => '?').join(', ')})`);
        const same = this._sameDetailCell(def.table);
        if (entry.detail.dupRow && !entry.detail.canonicalRow) {
          // was a repoint: the dup's row moved over whole, the canonical had none. Untouched
          // since → it moves back whole. Edited since → the canonical keeps ONLY the columns it
          // edited (the rest were the dup's and go back with the dup's row, so no value sits on
          // both entries), the dup gets its before-image back. A row deleted since is not
          // resurrected on the canonical.
          const dupWas = entry.detail.dupRow;
          const editedCols = rowNow ? withMoneyPair(entry.kind, cols.filter(c => !same(c, rowNow[c], dupWas[c]))) : [];
          if (rowNow && editedCols.length === 0) {
            db.prepare(`UPDATE "${def.table}" SET subject_id = ? WHERE subject_id = ?`).run(dupId, canonicalId);
          } else {
            if (rowNow) {
              db.prepare(`DELETE FROM "${def.table}" WHERE subject_id = ?`).run(canonicalId);
              const keep = editedCols.filter(c => (rowNow[c] ?? null) !== null);
              if (keep.length > 0) {
                db.prepare(`INSERT INTO "${def.table}" (${['subject_id', ...keep].map(c => `"${c}"`).join(', ')}) VALUES (${['subject_id', ...keep].map(() => '?').join(', ')})`)
                  .run(canonicalId, ...keep.map(c => rowNow[c]));
              }
            }
            insertDup.run(dupId, ...cols.map(c => dupWas[c] ?? null));
          }
        } else if (entry.detail.dupRow && entry.detail.canonicalRow) {
          // was a COALESCE+delete → restore canonical's columns where they still hold the merge's
          // result, keep the ones edited since, re-insert dup's row.
          if (rowNow) {
            const afterMerge = coalesceDetailRow(entry.kind, cols, entry.detail.canonicalRow, entry.detail.dupRow);
            const restored = restoreDetailColumns(entry.kind, cols, rowNow, afterMerge, entry.detail.canonicalRow, same);
            const setC = cols.map(c => `"${c}" = ?`).join(', ');
            db.prepare(`UPDATE "${def.table}" SET ${setC} WHERE subject_id = ?`).run(...cols.map(c => restored[c] ?? null), canonicalId);
          }
          insertDup.run(dupId, ...cols.map(c => (entry.detail!.dupRow as Record<string, unknown>)[c] ?? null));
        }
      }

      // 4. re-insert derived co-occurrences.
      const insCo = db.prepare('INSERT OR IGNORE INTO subject_cooccurrences (subject_a_id, subject_b_id, count, last_seen_at) VALUES (?, ?, ?, ?)');
      for (const c of entry.cooccurrences) insCo.run(c.a, c.b, c.count, c.last_seen_at);

      // 5. memory_subjects: re-attach dup links; drop the canonical links the merge ADDED
      //    (those in dup's set that canonical did NOT already carry before the merge).
      const canonicalBefore = new Set(entry.memorySubjects.canonicalMemoryIdsBefore);
      const insMs = db.prepare('INSERT OR IGNORE INTO memory_subjects (memory_id, subject_id, mention_type, created_at) VALUES (?, ?, ?, ?)');
      const delMs = db.prepare('DELETE FROM memory_subjects WHERE memory_id = ? AND subject_id = ?');
      for (const r of entry.memorySubjects.dupRows) {
        insMs.run(r.memory_id, dupId, r.mention_type, r.created_at);
        if (!canonicalBefore.has(r.memory_id)) delMs.run(r.memory_id, canonicalId);
      }

      // 6. plain FK repoints back to the dup (guard on still-pointing-at-canonical so a
      //    row re-assigned meanwhile is not clobbered).
      for (const t of entry.repoints) {
        const stmt = db.prepare(`UPDATE "${t.table}" SET "${t.column}" = ? WHERE "${t.pkCol}" = ? AND "${t.column}" = ?`);
        for (const pk of t.pks) stmt.run(dupId, pk, canonicalId);
      }
      // `.immediate()` — the transaction now OPENS with a read (the guard above), and a
      // deferred BEGIN would upgrade to a write lock only at the first UPDATE. Under the
      // documented contention (the operator sweep against a live engine) that upgrade
      // raises SQLITE_BUSY_SNAPSHOT, which `busy_timeout` cannot absorb because it is not
      // retryable. Taking the write lock up front keeps the guard's atomicity and restores
      // the plain-BUSY behaviour the timeout does handle.
      }).immediate();
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
    return { ok: true };
  }

  // ── internals ─────────────────────────────────────────────────

  private _parseAliases(raw: string): string[] {
    try {
      const v: unknown = JSON.parse(raw);
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  /**
   * The cell comparison a rollback uses for one detail table: the stored value, except for a
   * column encrypted at rest, where the plaintext decides — the cipher takes a fresh IV per
   * write, so two stored strings can carry one value. `EngineDb.dec` hands back unchanged what
   * it cannot read (a plain string, a value written without a key), so such a cell is compared
   * as stored.
   */
  private _sameDetailCell(table: string): SameDetailCell {
    const encrypted = DETAIL_ENCRYPTED_COLS[table];
    return (col, a, b) => {
      if (encrypted?.has(col) && typeof a === 'string' && typeof b === 'string') {
        return this.engine.dec(a) === this.engine.dec(b);
      }
      return sameCell(a, b);
    };
  }

  private _mergeAliases(row: SubjectRow, forms: string[]): void {
    const u = unionAliases(row.aliases, forms);
    if (u.added.length > 0) {
      this.db.prepare("UPDATE subjects SET aliases = ?, updated_at = datetime('now') WHERE id = ?")
        .run(u.json, row.id);
    }
  }
}

/** {@link SubjectStore.eraseSubject} on the owner's own subject (`is_self`). */
export class SelfSubjectErasureError extends Error {
  constructor() {
    super('The owner\'s own subject cannot be erased this way');
    this.name = 'SelfSubjectErasureError';
  }
}
