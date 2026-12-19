import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { UndecryptableTextError } from './engine-db.js';
import type { EngineDb } from './engine-db.js';
import type { SubjectStore, SubjectKind, SubjectRow, SubjectExternalRefs } from './subject-store.js';
import { canSupersede, deriveProvenanceTier, provenanceRank } from './provenance.js';
import type { ProvenanceEvidence } from './provenance.js';
import { subjectsDisagree } from './contradiction-detector.js';
import { isTopicShapedName } from './kg-stopwords.js';
import { GENERIC_SHAPE_MIN_TEXT, maskSecretPatterns, matchesSecretPattern, matchesSecretPatternStrict } from './secret-store.js';
import type { ProvenanceKind } from '../types/memory.js';
import { collapseToSingleLine } from './sanitize.js';
import type { SecretStoreLike } from '../types/security.js';
import {
  type KnowledgeEntry,
  type KnowledgeKind,
  type KnowledgeStatus,
  type MemoryBlockId,
  type MemoryBlockEditMode,
  MEMORY_BLOCK_CHAR_LIMITS,
  FOCUS_BLOCK_CHAR_LIMIT,
} from '../types/memory.js';

/**
 * What approving a queued entry WOULD bind its `subject_hint` to, resolved WITHOUT
 * performing it. The reviewer decides first and
 * {@link KnowledgeStore.reviewEntry} resolves after, so until this shape existed the
 * approval bound a subject nobody had been shown.
 *
 * Three arms because {@link SubjectStore.findByNameAnyKind} has three outcomes, and the
 * approval path branches on the same three. `new` is the one worth naming out loud: an
 * unknown name is not a dead end, it MINTS an organization — a consequence of pressing
 * approve that the hint alone does not reveal.
 */
/** A masker a caller brings for a list it writes somewhere (the data export brings its own). */
export type TextMask = (text: string) => string;

export type KnowledgeSubjectTarget =
  /** The name identifies exactly one subject; approval links the entry to it. */
  | { resolution: 'existing'; id: string; name: string; kind: string }
  /** The graph does not know the name; approval creates an `organization` under it. */
  | { resolution: 'new'; name: string; kind: SubjectKind }
  /** Several subjects carry the name; approval links to NONE of them. */
  | { resolution: 'ambiguous'; name: string; candidates: number };

/**
 * How many DISTINCT hints one {@link KnowledgeStore.withHintTargets} batch resolves.
 *
 * Not a performance nicety — a bound on attacker-influenced work. A pending entry's hint
 * is authored on an UNTRUSTED turn, so the number of distinct names in the queue is not
 * the operator's choice, and a MISS is the most expensive path through
 * `findByNameAnyKind` (it exhausts every kind, then scans the engagement table and
 * JSON-parses each row's aliases). At the route's 500-entry cap and a five-figure subject
 * graph that reached seconds of blocked event loop, measured on this branch.
 *
 * 50 because the entries beyond it are not lost — they render as the bare hint, exactly
 * as they do against an engine that predates the field — and a review queue holding more
 * than 50 DIFFERENT subjects is already past what one sitting works through. Repeats are
 * free: the cache counts distinct names, so 500 entries about three clients cost three
 * lookups.
 */
export const MAX_HINT_LOOKUPS_PER_BATCH = 50;

/** Max chars for a single durable knowledge entry — one concise fact. Bounds the at-rest
 *  write against a pathological / injected multi-KB `remember`. Long material belongs in a
 *  document / data_store. Enforced at the tool (friendly reject) AND the store (backstop). */
export const MAX_KNOWLEDGE_ENTRY_CHARS = 8000;

/** Union-coverage bar for write-path dedup: skip a new active write when ≥ this fraction of its
 *  CONTENT tokens are already covered by existing active entries (same subject or same run). 0.7
 *  catches restatements and combinations (whose only uncovered tokens are framing words) while
 *  leaving detail-adding and genuinely-different facts well below the bar. Coverage is measured
 *  over content tokens ONLY (see {@link DEDUP_FUNCTION_WORDS}): a VALUE CORRECTION ("X is in
 *  Winterthur" after "X is located in Zürich") shares the subject + filler words "is/in", which
 *  would inflate raw-token coverage to 0.75 and silently EAT the correction, leaving the stale
 *  fact. Over content tokens the new value ("winterthur") is uncovered → coverage 0.5 → the
 *  correction is written, not dropped. (Superseding the stale entry is the agent's `memory_retire`
 *  job, user-confirmed; dedup must only ever skip a true restatement, never a value change.) */
export const DEDUP_COVERAGE_THRESHOLD = 0.7;

/** Short function words that survive `tokenize` (length > 1, not in STOP_WORDS) but carry no
 *  meaning — they must NOT count toward dedup coverage, or a subject + filler overlap masks a
 *  changed value as a duplicate. Dedup-local (does not affect recall ranking). */
const DEDUP_FUNCTION_WORDS: ReadonlySet<string> = new Set([
  'is', 'in', 'on', 'at', 'to', 'of', 'as', 'by', 'or', 'be', 'an', 'its', 'it',
  'im', 'am', 'zu', 'an', 'er', 'es',
]);

/**
 * KnowledgeStore — the Durable Knowledge Substrate (DK.1).
 *
 * The user-owned Know pillar: agent-authored `memory_blocks` (profile/playbook, the
 * always-loaded working set) + an archival `knowledge_entries` store (durable, no
 * eviction). Shares the EngineDb connection (mirror of SubjectStore); reads/writes ONLY
 * when `durable_memory_enabled` is on — the v9 tables exist unconditionally but stay
 * untouched at flag-OFF (byte-identical).
 *
 * Load-bearing invariants (from the PRD gate chain, verified at source):
 *  - **Decoupled (req 2, D-2):** `write` is a DIRECT SQLite insert. It NEVER publishes
 *    `channels.memoryStore`, so the `engine-init.ts` subscription → `knowledgeLayer.store`
 *    → entity/**extraction** minting chain never sees these writes. Subject linking uses
 *    `findOrCreate` DELIBERATELY (H1) — the authored recording IS the salience signal; the
 *    ban is on the extraction *channel*, not on `findOrCreate`.
 *  - **Headless-safe routing (req 3, D-3, H4):** an untrusted turn ROUTES to
 *    `pending_review` (via `sourceUntrusted` → `deriveProvenanceTier` rule 1 →
 *    `external_unverified`), never blocks/drops. The write always lands, visibly, in the
 *    queue. `pending_review` links via `subject_hint` only — `findOrCreate` runs on
 *    approval (DK.2), so a rejected pending entry never leaves a minted empty subject.
 *  - **Trust (req 5, D-6):** `provenance.ts` is the single authority at write + read + the
 *    retire gate. `recall`/`focus` render only `status='active'`. H6: `pinned=1` is a STORE
 *    invariant (the v9 CHECK + the guard here) — only an active, non-`external_unverified`
 *    row may pin, so injected text can never ride into the every-turn `focus` block.
 *  - **Retrieval (D-4):** subject resolved deterministically first (name/alias +
 *    `getAncestors` walk-up), then ranked WITHIN by Unicode-aware token overlap — no cosine,
 *    no embedding index (`text` is enc()'d at rest; the measured 0.83 band adds noise).
 */
/**
 * The three checks a durable write must pass, in ONE place.
 *
 * They lived only in the `remember` tool handler. When the turn-end capture pass
 * started writing through the same store, it inherited the store's own size
 * backstop and NOTHING else — so a user typing an API key in a clean turn would
 * have had it stored active and agent-readable, which `remember` rejects
 * outright. An adversarial round measured that gap; this function is why it
 * cannot open a third time.
 *
 * `write()` itself deliberately does not scan — it is the low-level insert.
 *
 * WHAT THIS DOES NOT COVER, counted rather than assumed. There are three `write()`
 * callers; this gate holds two of them:
 *   - `tools/builtin/knowledge.ts` (`remember`)            — through here
 *   - `core/agent.ts` (turn-end capture)                   — through here
 *   - `core/onboarding-promotion.ts` — NOT through here. It runs `looksLikeSecret`,
 *     which is `matchesSecretPatternStrict`, plus its own length bound. That is a
 *     DIFFERENT and tighter predicate, deliberately so; folding it in here would
 *     loosen onboarding, not tighten it. Left alone on purpose, named so the next
 *     reader counts three and not two.
 * `memory_block_edit` in the same tool file keeps a hand-copied secret check because
 * blocks carry their own `char_limit` and their own refusal text; only the length
 * half differs, so the two cannot share this function as written.
 */
export function checkKnowledgeText(
  text: string,
  secretStore: { containsSecret(text: string): boolean } | null | undefined,
  subject?: string | undefined,
): { ok: true } | { ok: false; reason: string } {
  // The SUBJECT is checked too, and it is the more dangerous of the two: `text` is
  // enc()'d at rest, `subject_hint` is stored PLAINTEXT next to it (see the INSERT)
  // and a minted subject name renders into the always-loaded focus block. A gate that
  // read only `text` let a credential through in the column beside it.
  for (const field of subject === undefined ? [text] : [text, subject]) {
    const bad = checkOneField(field, secretStore);
    if (bad) return bad;
  }
  return { ok: true };
}

function checkOneField(
  text: string,
  secretStore: { containsSecret(text: string): boolean } | null | undefined,
): { ok: false; reason: string } | null {
  if (text.length > MAX_KNOWLEDGE_ENTRY_CHARS) {
    return {
      ok: false as const,
      reason: `That is too long for a single memory (${text.length} chars, max ${MAX_KNOWLEDGE_ENTRY_CHARS}). `
        + 'Record one concise fact, or put the full material in a document / data_store.',
    };
  }
  // H7: secret-SHAPED, not only tenant-known. REJECT, never queue — a decrypted
  // credential must not sit in a review panel waiting to be approved.
  if (matchesSecretPattern(text) || secretStore?.containsSecret(text) === true) {
    return {
      ok: false as const,
      reason: 'Cannot record content that looks like a secret or credential. '
        + 'Store secrets via ask_secret / the vault, not in memory.',
    };
  }
  return null;
}

export class KnowledgeStore {
  private readonly db: Database.Database;

  /**
   * DK.2 `memory_focus`: a session-scoped subject override for the derived
   * focus block — in-memory only, no DB write; dies with the process. The store
   * is engine-scoped (single-tenant engine, one interactive session), which is
   * the same scope the toolContext itself has. `renderBlocks` uses it as the
   * default when the caller passes no explicit override.
   */
  private _focusOverrideSubjectId: string | null = null;

  /**
   * The references to a subject that live outside engine.db (a thread anchored on it, a table
   * row linking it), handed over once the engine has both stores. Without it private mode
   * removes no subject: it cannot tell one nothing else holds.
   */
  private _subjectRefs: SubjectExternalRefs | null = null;
  /** One stderr line per store when private mode has to leave subjects in place. */
  private _subjectReapSkipWarned = false;

  constructor(
    private readonly engine: EngineDb,
    private readonly subjects: SubjectStore,
    private readonly secretStore: SecretStoreLike | null = null,
    opts: { readOnly?: boolean } = {},
  ) {
    this.db = engine.getDb();
    // A store built only to read (the data export while durable knowledge is switched off)
    // writes nothing, the backfill included.
    if (opts.readOnly === true) return;
    // Once per database, and never fatal: a store that cannot backfill still works, and the
    // marker stays at 0 so the next boot tries again.
    try {
      this._backfillProfileSeeds();
    } catch (err: unknown) {
      process.stderr.write(`[lynox:knowledge] profile seed backfill failed: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }

  setSubjectRefs(refs: SubjectExternalRefs | null): void {
    this._subjectRefs = refs;
  }

  setFocusOverride(subjectId: string | null): void {
    this._focusOverrideSubjectId = subjectId;
  }

  // ── Tokenizer (H3: Unicode-aware; NOT tokeniseForSupersede's ASCII splitter) ──

  /**
   * Unicode-aware tokenizer for the archival token-overlap rank (H3). NFKD-folds so
   * accented forms match their base, lowercases, and splits on `\p{L}\p{N}` runs so German
   * ("Kündigung"), French, etc. tokenize whole instead of `["k","ndigung"]`. Distinct from
   * the ASCII `tokeniseForSupersede` (`memory.ts`, a supersede-dedup, English stop-words) —
   * this is a relevance ranker over multi-language business text.
   */
  static tokenize(text: string): string[] {
    const folded = text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
    const matches = folded.match(/[\p{L}\p{N}]+/gu);
    if (!matches) return [];
    return matches.filter(t => t.length > 1 && !STOP_WORDS.has(t));
  }

  // ── Write path (req 2/3, D-2/D-3, H1/H4/H6) ──

  /**
   * Kind-agnostic subject link for the durable write surface, which carries a NAME and
   * no kind: reuse the one existing subject of ANY kind bearing it (a `remember` about
   * a known product/person/engagement must not mint a same-named organization twin —
   * the graph fragmentation this store measurably produced), mint an `organization`
   * only for a name the graph does not know at all, and hand a multi-candidate name
   * back as ambiguous exactly like {@link SubjectStore.findOrCreate} does.
   */
  private _resolveWriteSubject(name: string):
    | { ambiguous: false; id: string; created: boolean }
    | { ambiguous: true } {
    const found = this._lookupWriteSubject(name);
    if (found.ambiguous) return { ambiguous: true };
    if (found.row) return { ambiguous: false, id: this._linkWriteHit(found, name), created: false };
    const minted = this.subjects.findOrCreate({ kind: 'organization', name });
    return minted.ambiguous ? { ambiguous: true } : { ambiguous: false, id: minted.id, created: minted.created };
  }

  /** Remember that a conversation's write created a subject, so its private mode can remove it. */
  private _recordMint(subjectId: string, threadId: string | null | undefined): void {
    if (!threadId) return;
    this.db.prepare('INSERT OR IGNORE INTO subject_mints (subject_id, thread_id) VALUES (?, ?)').run(subjectId, threadId);
  }

  /**
   * Turn a hit of {@link _lookupWriteSubject} into the id a WRITE links to. A hit found by
   * the normalized fallback goes back through `findOrCreate`, which resolves to the same
   * row and — the part a bare `row.id` would drop — folds the written surface form into
   * the subject's aliases, as every such hit did before the read half was extracted
   * ("Meridian AG." written against a stored "Meridian AG" leaves the alias behind). An
   * exact or brand hit never went through `findOrCreate` and does not now. The preview
   * stays on the bare row: looking must leave the graph untouched.
   */
  private _linkWriteHit(
    found: { row: SubjectRow; via: 'exact' | 'brand' | 'normalized' },
    name: string,
    kind: SubjectKind = 'organization',
  ): string {
    if (found.via !== 'normalized') return found.row.id;
    const merged = this.subjects.findOrCreate({ kind, name });
    return merged.ambiguous ? found.row.id : merged.id;
  }

  /**
   * The READ half of {@link _resolveWriteSubject}: every lookup the write surface performs
   * before it would mint, in the order it performs them, and nothing that writes. ONE
   * function for three callers — the write path, which gates a mint on the name's shape
   * only after this has missed; the approval, which mints after it; and the preview,
   * which only reports — so none of them can drift from the others again. The preview
   * once mirrored this "step for step" by hand and lacked the brand fold, so a hint of
   * `n8n` previewed as "will be created" while the approval folded it into `n8n.io`.
   *
   * The brand fold is the last lookup before a mint: the same entity written another way.
   * Exact paths have already missed, so it can only ever REPLACE a mint, never outrank a
   * real match. What it catches, measured on the canary: 15 groups / 32 subjects, all one
   * class — "n8n" beside "n8n.io", "lynox" beside "lynox.ai", "Notion" beside "notion.com".
   * Several of those pairs also straddle KINDS (`n8n`/product vs `n8n.io`/organization),
   * which is why it runs kind-agnostically like the lookup above it. `resolveForCreate` is
   * the read half of `findOrCreate` — the normalized fallback the any-kind lookup does not
   * have — extracted so this and the mint read the same way.
   */
  private _lookupWriteSubject(name: string):
    | { ambiguous: true; candidates: number }
    | { ambiguous: false; row: null }
    | { ambiguous: false; row: SubjectRow; via: 'exact' | 'brand' | 'normalized' } {
    const existing = this.subjects.findByNameAnyKind(name);
    if (existing.ambiguous) return { ambiguous: true, candidates: existing.candidateIds.length };
    if (existing.row) return { ambiguous: false, row: existing.row, via: 'exact' };
    const folded = this.subjects.findByBrandKey(name);
    if (folded.ambiguous) return { ambiguous: true, candidates: folded.candidateIds.length };
    if (folded.row) return { ambiguous: false, row: folded.row, via: 'brand' };
    const asOrg = this.subjects.resolveForCreate({ kind: 'organization', name });
    if (asOrg.ambiguous) return { ambiguous: true, candidates: asOrg.candidateIds.length };
    if (asOrg.row) return { ambiguous: false, row: asOrg.row, via: 'normalized' };
    return { ambiguous: false, row: null };
  }

  /**
   * The read half of a KINDED write (`remember` with an explicit `subjectKind`): exactly
   * what `findOrCreate({kind, name})` reads before it mints — canonical, alias, then the
   * normalized fallback — and nothing more. Deliberately not wider than the mint's own
   * read: a lookup that found what the mint would not have found would change which
   * subject a kinded write lands on, and that is not this fix. Same contract as
   * {@link _lookupWriteSubject}, for the arm that names a kind.
   */
  private _lookupKindedSubject(kind: SubjectKind, name: string):
    | { ambiguous: true; candidates: number }
    | { ambiguous: false; row: null }
    | { ambiguous: false; row: SubjectRow; via: 'normalized' } {
    const found = this.subjects.resolveForCreate({ kind, name });
    if (found.ambiguous) return { ambiguous: true, candidates: found.candidateIds.length };
    if (found.row) return { ambiguous: false, row: found.row, via: 'normalized' };
    return { ambiguous: false, row: null };
  }

  /**
   * The SAME resolution {@link reviewEntry} performs on approval, run as a pure lookup so
   * the reviewer sees the target BEFORE deciding.
   *
   * It deliberately does NOT call {@link _resolveWriteSubject}, and that is the whole
   * point rather than a style preference: that method MINTS an organization for a name
   * the graph does not know, so previewing THROUGH it would create the subject as a side
   * effect of LOOKING — precisely the leftover the queue exists to avoid ("a rejected
   * queue entry never leaves an empty minted subject behind"). The mint is REPORTED here
   * and performed only by an approval.
   *
   * It shares the approval's read half, {@link _lookupWriteSubject}, rather than mirroring
   * it: two hand-kept copies drifted twice (first the normalized fallback was missing, then
   * the brand fold), and each time the preview announced a mint the approval never made.
   */
  previewHintTarget(name: string): KnowledgeSubjectTarget | null {
    const hint = name.trim();
    if (!hint) return null;
    const found = this._lookupWriteSubject(hint);
    if (found.ambiguous) return { resolution: 'ambiguous', name: hint, candidates: found.candidates };
    if (found.row) return { resolution: 'existing', id: found.row.id, name: found.row.name, kind: found.row.kind };
    return { resolution: 'new', name: hint, kind: 'organization' };
  }

  /**
   * Pair queued entries with the subject each hint would resolve to — the shape the review
   * surface is served. One lookup per DISTINCT name rather than per entry: a queue is
   * usually several facts about the same client, and `findByNameAnyKind` scans the
   * engagement table on every call.
   *
   * A hintless entry gets `null`, not an omitted key: "this entry binds nothing" and "this
   * engine does not compute targets" are different answers, and a UI that has to tell them
   * apart cannot do it from an absent field.
   */
  withHintTargets(
    entries: readonly KnowledgeEntry[],
  ): Array<KnowledgeEntry & { subjectTarget?: KnowledgeSubjectTarget | null }> {
    const byName = new Map<string, KnowledgeSubjectTarget | null>();
    return entries.map(e => {
      const hint = e.subjectHint?.trim();
      if (!hint) return { ...e, subjectTarget: null };
      if (!byName.has(hint)) {
        // Past the cap the field is OMITTED, not nulled — `null` is this store's answer
        // for "binds nothing", and saying that about an unresolved hint would be a
        // different wrong promise. An absent field is the shape an older engine sends,
        // which the review surface already renders as the bare hint.
        if (byName.size >= MAX_HINT_LOOKUPS_PER_BATCH) return { ...e };
        byName.set(hint, this.previewHintTarget(hint));
      }
      return { ...e, subjectTarget: byName.get(hint) ?? null };
    });
  }

  /**
   * Record a durable knowledge entry. A direct insert — never publishes
   * `channels.memoryStore`. Trusted turn → `active` (+ deliberate `findOrCreate` subject
   * link, H1); untrusted turn → `pending_review` (+ `subject_hint` only, H4). Pin is a
   * store invariant (H6). Returns the persisted row's routing outcome.
   */
  write(params: KnowledgeWriteParams): KnowledgeWriteResult {
    // Store-level size backstop (defense in depth; the `remember` tool bounds at a lower,
    // friendlier limit first). A single knowledge entry is one concise fact — refuse a
    // pathological / injected multi-KB write at rest rather than bloating engine.db.
    if (params.text.length > MAX_KNOWLEDGE_ENTRY_CHARS) {
      throw new Error(`knowledge entry text is ${params.text.length} chars, over the ${MAX_KNOWLEDGE_ENTRY_CHARS}-char store limit.`);
    }
    // Through the shared mapper like every other derivation site: a fresh write has no review
    // action yet, and saying so explicitly is what keeps this path from becoming a second,
    // slightly-different definition of the same evidence.
    const tier = deriveProvenanceTier(knowledgeEvidence({
      sourceChannel: params.sourceChannel ?? null,
      sourceUntrusted: params.sourceUntrusted === true,
      reviewAction: null,
    }));
    // Rule 1 of provenance.ts already maps sourceUntrusted → external_unverified; the routing
    // gate keys off the SAME signal, so an untrusted write is queued, never trusted-written.
    const status: KnowledgeStatus = params.sourceUntrusted === true ? 'pending_review' : 'active';

    let subjectId: string | null = null;
    let subjectHint: string | null = null;
    let subjectAmbiguous = false;
    const name = params.subjectName?.trim();
    if (name) {
      if (status === 'active') {
        // H1: the deliberate authored recording IS the salience signal — findOrCreate, not
        // find-only. Decoupled from the extraction *channel*, not from findOrCreate itself.
        // An unidentifying name routes to the SAME place a pending entry does: keep the
        // text as a hint and leave the link unmade. The write is not lost and nothing is
        // bound to a guess; whoever resolves the hint later has the full name to work with.
        // A TOPIC is not a subject. The paragraph above already names the right exit for an
        // unidentifying name — keep the hint, leave the link unmade — and this routes a
        // second population into it: names like "Client's compliance risk" or "Compliance
        // and regulatory risks", which the automatic capture pass produces and which the
        // resolver below would otherwise MINT, since no existing subject bears them.
        //
        // That mint is the measured defect, not a theoretical one: on the canary instance
        // 17 of 18 subjects created in a fortnight came from this line, every one an
        // `organization`, and 442 of 592 subjects had no fact attached at all.
        //
        // Deliberately NOT `subjectAmbiguous`: that flag means "several subjects bear this
        // name, say which", a question with an answer. This is "that is not a name" — a
        // different condition, and telling the model its topic was ambiguous would invite
        // it to disambiguate a thing that cannot be.
        //
        // Covers BOTH write arms — the kind-agnostic resolve AND an explicit `subjectKind`
        // from the `remember` tool. The test is on the NAME, so a caller naming a kind for
        // a topic is making the same mistake with more confidence, not less.
        //
        // What it deliberately does NOT cover is `reviewEntry` (approval), which still
        // mints from a hint a HUMAN released: there a person has read the entry and chosen,
        // and overriding that would make the queue's own approve button lie.
        // (An earlier version of this comment said "only the automatic path" while the gate
        // already wrapped both arms — the code was right and the comment was not.)
        //
        // LOOKUP FIRST, gate only before a MINT. The gate used to run before any lookup, so
        // a name the graph already knew was turned into a bare hint whenever its shape
        // tripped the detector — "Maria dos Santos" (a lowercase particle the connective
        // list does not carry) wrote unlinked facts about an existing person. The shape
        // rule exists to stop a topic from being minted as a subject; an existing subject
        // is not a mint, whatever its name looks like. An existing match links; only a
        // MISS is held to the shape test, and only a non-topic miss is minted.
        //
        // Two rules survive the reordering unchanged. A topic-shaped name that comes back
        // AMBIGUOUS is held as a hint, not reported as ambiguous: the paragraph above
        // explains why a topic must not be handed back for disambiguation, and a
        // collision among old topic-shaped subjects does not make it a name. And a hit
        // links the way the mint would have (`_linkWriteHit`): a normalized hit goes back
        // through `findOrCreate`, which resolves to the same row and folds the written
        // surface form into its aliases, as it always did.
        const kind = params.subjectKind;
        const found = kind !== undefined ? this._lookupKindedSubject(kind, name) : this._lookupWriteSubject(name);
        if (found.ambiguous) {
          if (isTopicShapedName(name)) { subjectHint = name; }
          else { subjectId = null; subjectHint = name; subjectAmbiguous = true; }
        } else if (found.row) {
          subjectId = this._linkWriteHit(found, name, kind);
        } else if (isTopicShapedName(name)) {
          subjectHint = name;
        } else {
          const minted = this.subjects.findOrCreate({ kind: kind ?? 'organization', name });
          if (minted.ambiguous) { subjectId = null; subjectHint = name; subjectAmbiguous = true; } else {
            subjectId = minted.id;
            if (minted.created) this._recordMint(minted.id, params.sourceThreadId);
          }
        }
      } else {
        // Pending-entry hygiene (acceptance §2): link by hint; findOrCreate on approval only,
        // so a rejected queue entry never leaves an empty minted subject behind.
        subjectHint = name;
      }
    }

    // A `subject`-null active write that clearly concerns ONE known subject (its name/alias is
    // mentioned in the text, and that subject already has active entries) is linked to it. The
    // model frequently restates a subjectful fact a second time WITHOUT the subject ("client
    // Ada runs AlphaClinic" after "Ada Fischer: businesses AlphaClinic, BetaStore"); resolving
    // the subject from the text both improves attribution AND lets the dedup below catch the
    // restatement (a cross-turn, subject-null duplicate that neither the subject nor the run
    // clause would otherwise reach). Conservative: only when EXACTLY ONE subject is mentioned.
    // NOT when the caller NAMED a subject and that name was ambiguous. Deriving from the text
    // there is not a better guess, it is a different one: "Meier owes Nordberg AG 5000" with
    // `subject: 'Meier'` mentions exactly one known subject — Nordberg — so the fact would be
    // filed against the party it is owed TO. The caller said which subject they meant; that it
    // resolved to several is a question to ask, not a licence to pick a third.
    //
    // An earlier version of this fix did exactly that, and worse: it also cleared the hint, so
    // the name was gone, `subjectAmbiguous` was suppressed by the now-set id, and the model was
    // told "Remembered and linked to the named subject". Wrong client, no signal, unrecoverable.
    // `!subjectHint` closes a hole this diff opened. The paragraph above refuses to derive
    // a subject from the text when the caller NAMED one that came back ambiguous — "not a
    // better guess, a different one". The topic branch creates a SECOND way to arrive here
    // with a caller-named subject: it sets the hint and leaves both `subjectId` and
    // `subjectAmbiguous` untouched, so a write naming "Client's payment details" fell
    // through to the inference and bound to whatever single subject the TEXT mentions.
    // Measured by an adversarial pass: text naming a real client, subject a topic → the
    // fact was filed against that client. Same wrong outcome the ambiguity clause exists to
    // prevent, reached by a route that did not exist before, and flatly against this
    // branch's own promise to "leave the link unmade".
    if (status === 'active' && !subjectId && !subjectAmbiguous && !subjectHint) {
      const mentioned = this._deriveFocusSubjects(params.text, null, null);
      if (mentioned.length === 1) subjectId = mentioned[0]!;
    }

    // Structural write-path dedup (only for ACTIVE-landing writes). The model, despite the
    // prompt, restates facts it already recorded this turn (a combined "operator has clients A
    // and B" after separate A/B entries) and writes both sides of a same-turn correction. Prompt
    // words did not fix it (measured across prompt v4-v6); this is the structural fix. Only ACTIVE
    // rows are candidates — an untrusted (pending) write is never in the set, so an injected write
    // can neither be a dedup target nor block a later legitimate write.
    if (status === 'active') {
      const dup = this._findActiveDuplicate(params.text, subjectId, params.sourceRunId);
      if (dup) {
        // Pin is a deliberate post-approval act, so a `pin:true` re-assert of an already-
        // stored fact must be able to pin the EXISTING row — otherwise a fact can only ever
        // be pinned on its first write (dedup early-returns before the pin path below, and no
        // other pin-update path exists). An active dup row is pin-eligible by H6; the incoming
        // write is trusted (we are in the status==='active' branch).
        let dupPinned = dup.pinned === 1;
        const pinsNow = params.pin === true && (dup.source_type as ProvenanceKind) !== 'external_unverified';
        if (pinsNow && !dupPinned) {
          this.db.prepare('UPDATE knowledge_entries SET pinned = 1 WHERE id = ?').run(dup.id);
          dupPinned = true;
        }
        // The restating conversation becomes a source of the row it folded into, with its own
        // wording and its own pin, so switching the first conversation private takes neither.
        if (params.sourceThreadId) this._addSource(dup.id, params, pinsNow);
        return { id: dup.id, status: 'active', tier: dup.source_type as ProvenanceKind, subjectId: dup.subject_id, pinned: dupPinned, deduped: true };
      }
    }

    // H6: pin is a store invariant. Only an active, non-external_unverified row may pin —
    // enforced here AND by the v9 CHECK (defense in depth). An injected `pin:true` on an
    // untrusted turn is silently downgraded to unpinned (the write still lands, in the queue).
    const pinned = params.pin === true && status === 'active' && tier !== 'external_unverified' ? 1 : 0;

    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO knowledge_entries
        (id, subject_id, subject_hint, kind, text, pinned, importance, status,
         source_channel, source_untrusted, source_type, source_thread_id, source_run_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      subjectId,
      subjectHint,
      params.kind ?? 'fact',
      this.engine.enc(params.text),
      pinned,
      clampImportance(params.importance),
      status,
      params.sourceChannel ?? null,
      params.sourceUntrusted === true ? 1 : 0,
      tier,
      params.sourceThreadId ?? null,
      params.sourceRunId ?? null,
    );
    this._addSource(id, params, pinned === 1);

    return { id, status, tier, subjectId, pinned: pinned === 1, ...(subjectAmbiguous && !subjectId ? { subjectAmbiguous: true } : {}) };
  }

  /**
   * Find an existing ACTIVE entry that the new text merely restates. Criterion = UNION coverage:
   * skip only when (nearly) every token of the NEW text is already covered by the union of
   * candidate entries. This catches an exact duplicate, a combined restatement of two facts
   * already recorded (a superset of one, its remainder covered by the other), and both sides of a
   * same-turn correction — WITHOUT deduping a genuine fact that ADDS detail (its new tokens are
   * not covered → coverage falls below the bar). Candidates are scoped to the same subject (a
   * cross-turn duplicate) OR the same run (a same-turn restatement, incl. a `subject`-null combined
   * one). Returns the single most-overlapping row (the "already recorded" anchor), or null.
   */
  private _findActiveDuplicate(text: string, subjectId: string | null, sourceRunId: string | undefined): KnowledgeRow | null {
    // Coverage is measured over CONTENT tokens only — filler like "is/in/of" would otherwise let a
    // shared subject + framing mask a changed VALUE (a correction) as a duplicate, silently
    // dropping the correction and keeping the stale fact (validated bug, 2026-07-17).
    const contentTokens = (t: string): string[] => KnowledgeStore.tokenize(t).filter(w => !DEDUP_FUNCTION_WORDS.has(w));
    const newTokens = new Set(contentTokens(text));
    if (newTokens.size < 2) return null; // too little content to judge a duplicate
    const clauses: string[] = [];
    const args: string[] = [];
    if (subjectId) { clauses.push('subject_id = ?'); args.push(subjectId); }
    if (sourceRunId) { clauses.push('source_run_id = ?'); args.push(sourceRunId); }
    if (clauses.length === 0) return null;
    const rows = this.db.prepare(
      `SELECT * FROM knowledge_entries WHERE status = 'active' AND (${clauses.join(' OR ')}) ORDER BY created_at DESC LIMIT 50`,
    ).all(...args) as KnowledgeRow[];

    const covered = new Set<string>();
    let anchor: KnowledgeRow | null = null;
    let anchorShared = 0;
    for (const row of rows) {
      const rowText = this.engine.dec(row.text);
      // Subject-safety: a candidate pulled in by the SAME-RUN clause can name a DIFFERENT
      // subject — two structurally-parallel facts written in one turn ("AlphaClinic uses
      // Slack and Notion" then "BetaStore uses Slack and Notion"). Deduping across them
      // silently drops the second subject's fact and mis-attributes its id. Skip a candidate
      // whose subject differs — by explicit subject_id (the structured case), or by proper-noun
      // divergence in the text (the subject-null combined-write case; the same guard the
      // recall-layer sibling applies). A genuine combined restatement shares its subjects.
      if (subjectId && row.subject_id && row.subject_id !== subjectId) continue;
      if (subjectsDisagree(text, rowText)) continue;
      let sharedHere = 0;
      for (const t of contentTokens(rowText)) {
        if (newTokens.has(t)) { covered.add(t); sharedHere += 1; }
      }
      if (sharedHere > anchorShared) { anchorShared = sharedHere; anchor = row; }
    }
    return covered.size / newTokens.size >= DEDUP_COVERAGE_THRESHOLD ? anchor : null;
  }

  // ── Recall (D-4: deterministic subject resolution + token-overlap rank) ──

  /**
   * On-demand retrieval. Resolves the subject deterministically (explicit `subjectName`, else
   * a name/alias scan of the query against subjects that HAVE authored entries), walks up the
   * ancestor chain (a project query sees client-level entries), then ranks WITHIN by token
   * overlap. Renders only `status='active'`; `external_unverified` never appears (it is always
   * pending/rejected). Higher-trust wins ties. Returns decrypted entries, budget-capped.
   */
  recall(params: { query: string; subjectName?: string | undefined; limit?: number | undefined; tokenBudget?: number | undefined }): KnowledgeEntry[] {
    const limit = params.limit ?? 8;
    const tokenBudget = params.tokenBudget ?? 4000;

    const scopeIds = this._resolveRecallScope(params.query, params.subjectName);
    const rows = scopeIds === null
      ? this._selectActiveGlobal()
      : this._selectActiveForSubjects(scopeIds);

    // An ACTIVE row can carry an unresolved `subject_hint` instead of a link: `write()` refuses
    // to bind an ambiguous name to a guess and parks the plain name instead. Such a row matches
    // no `subject_id`, so the scoped read above cannot reach it — and an ambiguous name resolves
    // to an EMPTY scope, which is exactly the case where the caller asked BY THAT NAME. Two
    // "Meier" organizations, `remember` a fact about "Meier", then ask about "Meier": the fact
    // is stored, reported as remembered, and invisible. Union those rows in by hint.
    //
    // Not a cross-subject bleed, which is the thing the empty scope exists to prevent: the hint
    // IS the queried name and the row was never attributed to anyone else, so returning it
    // cannot surface another client's fact.
    const seen = new Set(rows.map(r => r.id));
    for (const row of this._selectActiveByHint(params.subjectName)) {
      if (!seen.has(row.id)) rows.push(row);
    }

    const queryTokens = new Set(KnowledgeStore.tokenize(params.query));
    const scored = rows.map(row => {
      const overlap = this._overlap(queryTokens, KnowledgeStore.tokenize(this.engine.dec(row.text)));
      return { row, overlap };
    });
    // Rank: pinned DESC, importance DESC, overlap DESC, trust DESC, created_at DESC.
    scored.sort((a, b) =>
      (b.row.pinned - a.row.pinned)
      || (b.row.importance - a.row.importance)
      || (b.overlap - a.overlap)
      || (provenanceRank(b.row.source_type as ProvenanceKind) - provenanceRank(a.row.source_type as ProvenanceKind))
      || b.row.created_at.localeCompare(a.row.created_at),
    );

    const out: KnowledgeEntry[] = [];
    let charBudget = tokenBudget * 4; // ~4 chars/token
    for (const { row } of scored) {
      if (out.length >= limit) break;
      const entry = this._rowToEntry(row);
      charBudget -= entry.text.length;
      if (charBudget < 0 && out.length > 0) break;
      out.push(entry);
    }
    return out;
  }

  // ── Always-load blocks + derived focus (req 4, D-5, H2/H7) ──

  /**
   * Render the always-loaded blocks for THIS turn: `profile` + `playbook` (stored) + a
   * `focus` block DERIVED per turn (never persisted). Focus is H2-gated — only subjects that
   * have `active` authored entries are candidates, so the dirty ghost graph renders nothing.
   * Secrets are masked on render (H7). Returns the composed markdown (empty string = no block).
   */
  renderBlocks(params: { turnText: string; threadAnchorSubjectId?: string | null | undefined; focusOverrideSubjectId?: string | null | undefined }): string {
    const sections: string[] = [];

    const profile = this.getBlock('profile');
    if (profile && profile.content.trim().length > 0) {
      sections.push(`## Your profile\n${profile.content.trim()}`);
    }
    const playbook = this.getBlock('playbook');
    if (playbook && playbook.content.trim().length > 0) {
      sections.push(`## Operating playbook\n${playbook.content.trim()}`);
    }

    const focus = this._renderFocus(params.turnText, params.threadAnchorSubjectId ?? null, params.focusOverrideSubjectId ?? this._focusOverrideSubjectId);
    if (focus) sections.push(focus);

    if (sections.length === 0) return '';
    const composed = sections.join('\n\n');
    // H7: mask secrets on the always-loaded render, defense in depth. Two layers: tenant-KNOWN
    // secret values (maskSecrets) AND secret-SHAPED tokens (maskSecretPatterns — API keys, JWTs,
    // Bearer). `remember`d entries already passed the write-side shape reject, but the
    // profile/playbook blocks are edited via memory_block_edit (no write-side shape scan), so a
    // shaped credential pasted into a rule would otherwise render unmasked every turn.
    return this._maskText(composed);
  }

  /** The stored block (profile/playbook), decrypted content + its char bound. */
  getBlock(id: MemoryBlockId): { content: string; charLimit: number } | null {
    const row = this.db.prepare('SELECT content, char_limit FROM memory_blocks WHERE id = ?').get(id) as
      | { content: string; char_limit: number }
      | undefined;
    if (!row) return null;
    return { content: this.engine.dec(row.content), charLimit: row.char_limit };
  }

  /** Overwrite a block's content. Throws {@link BlockOverLimitError} if over the char bound —
   *  a LOUD error (the anti-`trimMemoryContent` stance), never a silent trim. */
  setBlockContent(id: MemoryBlockId, content: string): void {
    const limit = MEMORY_BLOCK_CHAR_LIMITS[id];
    if (content.length > limit) throw new BlockOverLimitError(id, content.length, limit);
    this.db.prepare(`
      INSERT INTO memory_blocks (id, content, char_limit, updated_at)
      VALUES (?, ?, ?, datetime('now'))
      ON CONFLICT(id) DO UPDATE SET content = excluded.content, updated_at = datetime('now')
    `).run(id, this.engine.enc(content), limit);
    if (id === 'profile') this._pruneProfileSeeds(content);
  }

  /**
   * Record that a `profile` line was seeded from this entry. Only a recorded seed lets an
   * entry's removal take a line out of the block; see {@link _removeSeededProfileLine}.
   */
  recordProfileSeed(entryId: string): void {
    this.db.prepare('INSERT OR IGNORE INTO profile_seeds (entry_id) VALUES (?)').run(entryId);
  }

  /**
   * Forget the seeds whose line is no longer in the block. A seeded line the operator edited
   * or removed is theirs from then on, and so is an identical line they write later.
   */
  private _pruneProfileSeeds(content: string): void {
    const seeds = this.db.prepare(
      'SELECT p.entry_id AS entry_id, k.text AS text FROM profile_seeds p LEFT JOIN knowledge_entries k ON k.id = p.entry_id',
    ).all() as Array<{ entry_id: string; text: string | null }>;
    if (seeds.length === 0) return;
    const lines = new Set(content.split('\n').map(l => l.trim()));
    const drop = this.db.prepare('DELETE FROM profile_seeds WHERE entry_id = ?');
    for (const s of seeds) {
      if (s.text === null || !lines.has(collapseToSingleLine(this.engine.dec(s.text)))) drop.run(s.entry_id);
    }
  }

  /**
   * One-time: record the seeds of `profile` lines written before seeds were recorded. Those
   * lines came from the onboarding promotion, which seeds only from `user_asserted` entries, so
   * a line equal to such an entry's text is taken as seeded by the earliest one. Text equality
   * once, here, instead of on every removal.
   */
  private _backfillProfileSeeds(): void {
    const marker = this.db.prepare('SELECT done FROM profile_seed_backfill WHERE id = 1').get() as { done: number } | undefined;
    if (!marker || marker.done === 1) return;
    // Encrypted text on a boot without the key matches nothing; marking done then would skip
    // these lines for good. Leave the marker open for a boot that has the key.
    const readable = (t: string): boolean => this.engine.isEncrypted || !t.startsWith('enc:');
    const content = this.getBlock('profile')?.content ?? '';
    if (!readable(content)) return;
    const open = new Set(content.split('\n').map(l => l.trim()).filter(l => l.length > 0));
    if (open.size > 0) {
      const rows = this.db.prepare(
        "SELECT id, text FROM knowledge_entries WHERE source_type = 'user_asserted' ORDER BY created_at, rowid",
      ).all() as Array<{ id: string; text: string }>;
      for (const r of rows) {
        const plain = this.engine.dec(r.text);
        if (!readable(plain)) return;
        const line = collapseToSingleLine(plain);
        if (line && open.has(line)) {
          this.recordProfileSeed(r.id);
          open.delete(line);
        }
      }
    }
    this.db.prepare('UPDATE profile_seed_backfill SET done = 1 WHERE id = 1').run();
  }

  /** Add a conversation as a source of an entry, with the wording and evidence it came with. */
  private _addSource(entryId: string, params: KnowledgeWriteParams, pinned: boolean): void {
    this.db.prepare(
      'INSERT OR IGNORE INTO entry_sources (entry_id, thread_id, run_id, text, source_channel, source_untrusted, pinned) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      entryId, params.sourceThreadId ?? null, params.sourceRunId ?? null, this.engine.enc(params.text),
      params.sourceChannel ?? null, params.sourceUntrusted === true ? 1 : 0, pinned ? 1 : 0,
    );
    // A chat that is already a source and pins now: the pin is still this chat's.
    if (pinned) {
      this.db.prepare('UPDATE entry_sources SET pinned = 1 WHERE entry_id = ? AND thread_id IS ?').run(entryId, params.sourceThreadId ?? null);
    }
  }

  /**
   * Each source's wording, masked, for the access export: a source keeps the words that
   * conversation used, which the entry itself may not carry.
   */
  listSourcesMasked(limit = 500, mask?: TextMask): Array<{ entryId: string; threadId: string | null; text: string; addedAt: string; threadDeletedAt: string | null }> {
    const rows = this.db.prepare(
      'SELECT entry_id, thread_id, text, added_at, thread_deleted_at FROM entry_sources ORDER BY id LIMIT ?',
    ).all(limit) as Array<{ entry_id: string; thread_id: string | null; text: string; added_at: string; thread_deleted_at: string | null }>;
    return rows.map(r => ({
      entryId: r.entry_id, threadId: r.thread_id, text: (mask ?? this._maskText.bind(this))(this.engine.dec(r.text)),
      addedAt: r.added_at, threadDeletedAt: r.thread_deleted_at,
    }));
  }

  /**
   * Apply an exact-substring edit to a block. `replace`/`remove` operate on `oldText`
   * (an empty `oldText` is refused — the guard mirrors `memory.ts:459-476`); `append` adds
   * `newText` on a new line. Over-limit throws {@link BlockOverLimitError}. Pure store
   * mutation — the trust gating (untrusted-refuse, autonomous-refuse) lives in the tool.
   */
  editBlock(id: MemoryBlockId, mode: MemoryBlockEditMode, oldText: string | undefined, newText: string | undefined): void {
    const current = this.getBlock(id)?.content ?? '';
    let next: string;
    if (mode === 'append') {
      const add = (newText ?? '').trim();
      if (!add) throw new BlockEditError('append needs non-empty new_text.');
      next = current.length > 0 ? `${current}\n${add}` : add;
    } else if (mode === 'replace') {
      const from = oldText ?? '';
      if (from.trim().length === 0) throw new BlockEditError('replace needs a non-empty old_text (an empty match would rewrite the whole block).');
      if (!current.includes(from)) throw new BlockEditError(`old_text not found in the ${id} block.`);
      next = current.split(from).join(newText ?? '');
    } else {
      const from = oldText ?? '';
      if (from.trim().length === 0) throw new BlockEditError('remove needs a non-empty old_text.');
      if (!current.includes(from)) throw new BlockEditError(`old_text not found in the ${id} block.`);
      next = current.split(from).join('');
    }
    this.setBlockContent(id, next);
  }

  // ── Queue / read helpers (used by DK.2 UI; internal reads here) ──

  getEntry(id: string): KnowledgeEntry | null {
    const row = this.db.prepare('SELECT * FROM knowledge_entries WHERE id = ?').get(id) as KnowledgeRow | undefined;
    return row ? this._rowToEntry(row) : null;
  }

  /** Count of queued (`pending_review`) entries — the queue badge / canary inflow metric (H4). */
  pendingCount(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM knowledge_entries WHERE status = 'pending_review'").get() as { n: number };
    return row.n;
  }

  /**
   * Every status with its row count and the oldest and newest `created_at` (when the entries
   * were CAPTURED, not when their status changed) — the numbers a capped entry list cannot
   * give. Over the whole store, or, with `threadId`, over the entries captured in that one
   * conversation (`source_thread_id`, the key the thread's review queue uses). Statuses with
   * no rows are present with a count of 0, so "none" and "not reported" cannot be confused.
   * Reads no text, so nothing is decrypted.
   */
  statusSummary(threadId?: string): Record<KnowledgeStatus, { count: number; first_created_at: string | null; last_created_at: string | null }> {
    const rows = (threadId === undefined
      ? this.db.prepare('SELECT status, COUNT(*) AS n, MIN(created_at) AS first, MAX(created_at) AS last FROM knowledge_entries GROUP BY status').all()
      : this.db.prepare('SELECT status, COUNT(*) AS n, MIN(created_at) AS first, MAX(created_at) AS last FROM knowledge_entries WHERE source_thread_id = ? GROUP BY status').all(threadId)
    ) as Array<{ status: string; n: number; first: string | null; last: string | null }>;
    const empty = { count: 0, first_created_at: null, last_created_at: null };
    const out: Record<KnowledgeStatus, { count: number; first_created_at: string | null; last_created_at: string | null }> = {
      active: { ...empty }, pending_review: { ...empty }, rejected: { ...empty }, superseded: { ...empty },
    };
    for (const r of rows) {
      if (Object.hasOwn(out, r.status)) out[r.status as KnowledgeStatus] = { count: r.n, first_created_at: r.first, last_created_at: r.last };
    }
    return out;
  }

  /**
   * How many QUEUED entries name this subject — count only, never their text.
   *
   * The recall-time nudge (DK plan package 1). A queued entry is not knowledge yet: it was
   * written on a turn that handled content the operator did not author, so its wording must
   * not enter model context before a human has looked at it. But its EXISTENCE can, and that
   * is the whole trick — the model learns there is something waiting exactly when the subject
   * comes up, which is the moment the person can judge it cheaply. Write-time asks scale with
   * reads; this scales with usefulness.
   *
   * Matched on `subject_hint`, because that is all a queued row has: `findOrCreate` runs on
   * APPROVAL (a rejected entry must not leave a minted subject behind), so `subject_id` is
   * null until then. Exact, case-insensitive, trimmed — deliberately not fuzzy. A count that
   * is sometimes about a different client is worse than no count.
   */
  pendingCountForSubjectHint(name: string): number {
    const needle = name.trim().toLowerCase();
    if (!needle) return 0;
    const row = this.db.prepare(
      "SELECT COUNT(*) AS n FROM knowledge_entries WHERE status = 'pending_review' AND lower(trim(subject_hint)) = ?",
    ).get(needle) as { n: number };
    return row.n;
  }

  /**
   * How many queued entries came from THIS thread — count only, never their text.
   *
   * The chip that announced them is client-only by design (the raw wording must not be
   * re-injected on a resume), so a reload loses it and the entries become invisible in the
   * place they were made. The global queue badge does not fill that gap: it answers "there is
   * something, somewhere", not "there is something HERE", and those are different questions
   * for someone who has just come back to one conversation.
   *
   * Thread is the granularity the data actually supports. `source_thread_id` is on the row;
   * the MESSAGE is not — `thread_messages` carries no run id, so re-attaching a chip to its
   * message would mean guessing from timestamps. A count that is sometimes about the wrong
   * turn is worse than a count about the thread.
   */
  pendingCountForThread(threadId: string): number {
    const id = threadId.trim();
    if (!id) return 0;
    const row = this.db.prepare(
      "SELECT COUNT(*) AS n FROM knowledge_entries WHERE status = 'pending_review' AND source_thread_id = ?",
    ).get(id) as { n: number };
    return row.n;
  }

  /** The review queue (DK.2 UI): queued entries NEWEST-first, decrypted.
   *  `rowid` breaks the tie, and it is not a formality: the recovery pass writes up to
   *  four facts in ONE turn, so same-second groups are the COMMON case here, not an edge
   *  (a production queue showed three entries sharing `07:25:45`). On `created_at` alone
   *  the order inside such a group is whatever the scan returns — which under a LIMIT
   *  decides which of them a reviewer ever sees.
   *  Newest-first because the queue is read as an inbox: a user who reviews the
   *  top N sees what the assistant just proposed, while oldest-first buried
   *  today's entries under every one deferred since. The LIMIT makes the order
   *  load-bearing rather than cosmetic — it decides WHICH entries are visible. */
  listPending(limit = 100): KnowledgeEntry[] {
    const capped = Math.max(1, Math.min(limit, 500));
    const rows = this.db.prepare(
      "SELECT * FROM knowledge_entries WHERE status = 'pending_review' ORDER BY created_at DESC, rowid DESC LIMIT ?",
    ).all(capped) as KnowledgeRow[];
    return rows.map(r => this._rowToEntry(r));
  }

  /** Thread-scoped queue read. Filters
   *  in SQL BEFORE the limit: a limit-then-filter made a thread's entries
   *  invisible once 100+ pending rows of OTHER threads crowded the window,
   *  while the unbounded thread COUNT still counted them — pill and chips
   *  disagreed past queue depth 100 (review F2). */
  listPendingForThread(threadId: string, limit = 100): KnowledgeEntry[] {
    const id = threadId.trim();
    if (!id) return [];
    const capped = Math.max(1, Math.min(limit, 500));
    const rows = this.db.prepare(
      "SELECT * FROM knowledge_entries WHERE status = 'pending_review' AND source_thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
    ).all(id, capped) as KnowledgeRow[];
    return rows.map(r => this._rowToEntry(r));
  }

  /**
   * Active knowledge for the read-surface (the "Wissen" browse tab, DK-UX). Unlike
   * {@link recall} this is NOT query-ranked — a stable browse list: pinned first, then
   * newest. A dedicated query (not `_selectActiveGlobal`, which is recall's 200-cap and
   * would drop a pinned entry older than the 200 newest). Secrets are MASKED — the browse
   * is a display surface, unlike the review queue ({@link listPending}) which shows raw
   * text for human judgement. `limit` bounds the row count (1..500).
   */
  /**
   * The review queue with secrets MASKED — for surfaces that hand the text to a file rather
   * than to a person deciding about it.
   *
   * {@link listPending} deliberately returns raw text, because a reviewer cannot judge what they
   * cannot see. A GDPR export is the other case: it is a download that sits on a disk and gets
   * forwarded, and shipping the queue raw beside a MASKED active list means the same fact is
   * redacted when approved and in the clear while it waits.
   */
  listPendingMasked(limit = 100, mask?: TextMask): KnowledgeEntry[] {
    return this.listPending(limit).map(e => this._maskListed(e, mask));
  }

  /**
   * The thread-scoped queue read, MASKED — {@link listPendingForThread} for a consumer that
   * writes to a file rather than to a reviewer's screen. Exists because the two properties are
   * needed together and neither sibling has both: the unscoped `listPendingMasked` would carry
   * every other thread's queue into a single-thread export, and the unmasked
   * `listPendingForThread` would carry vault values into a file that gets forwarded.
   */
  listPendingForThreadMasked(threadId: string, limit = 100): KnowledgeEntry[] {
    return this.listPendingForThread(threadId, limit).map(e => this._maskListed(e));
  }

  /**
   * The entries still stored that no other list here returns: rejected by the owner, or
   * retired (`superseded`; `supersededBy` names a successor where one was recorded, and is null
   * where the entry was retired without one). Each carries its `status`. MASKED, as
   * the active list is: the reader is the data export, a file that gets stored and forwarded.
   * Newest change first, capped at 500 like the other lists.
   */
  listRejectedOrSupersededMasked(limit = 200, mask?: TextMask): KnowledgeEntry[] {
    const capped = Math.max(1, Math.min(limit, 500));
    const rows = this.db.prepare(
      "SELECT * FROM knowledge_entries WHERE status IN ('rejected', 'superseded') ORDER BY updated_at DESC, rowid DESC LIMIT ?",
    ).all(capped) as KnowledgeRow[];
    return rows.map(r => {
      return this._maskListed(this._rowToEntry(r), mask);
    });
  }

  listActive(limit = 200, mask?: TextMask): Array<KnowledgeEntry & { subjectName: string | null }> {
    const capped = Math.max(1, Math.min(limit, 500));
    const rows = this.db.prepare(
      "SELECT * FROM knowledge_entries WHERE status = 'active' ORDER BY pinned DESC, created_at DESC LIMIT ?",
    ).all(capped) as KnowledgeRow[];
    return rows.map(r => {
      const e = this._rowToEntry(r);
      // Active rows link via `subject_id` (`subject_hint` is NULL post-approval — H4/reviewEntry),
      // so resolve the canonical subject NAME for the browse surface: which client/subject the
      // entry belongs to. `resolveActiveSubject` follows merges to the live canonical id.
      const subjectName = e.subjectId
        ? this.subjects.getSubject(this.subjects.resolveActiveSubject(e.subjectId))?.name ?? null
        : null;
      return { ...this._maskListed(e, mask), subjectName: subjectName === null ? null : (mask ?? this._maskListedText.bind(this))(subjectName) };
    });
  }

  /** True iff `text` looks like a secret/credential — a shape match OR a known vault
   *  value. Uses the STRICT matcher (the generic 40+ token catcher fires even for short
   *  text): `write()` itself does NOT scan, and a direct caller writing an untrusted-origin
   *  answer to a NON-credential field (the onboarding Step-0 basics) should bias toward
   *  rejection — a bare token there is more likely a pasted credential than a business fact.
   *  Catches vendor-prefixed keys, JWT/Bearer, 40+ char tokens, and known vault values; it
   *  does NOT catch every short non-vendor credential. */
  looksLikeSecret(text: string): boolean {
    return matchesSecretPatternStrict(text) !== null || this.secretStore?.containsSecret(text) === true;
  }

  /** True iff an ACTIVE entry's decrypted, UNMASKED text begins with `prefix`. The
   *  onboarding Step-0 dedup key (AC-1.6, exact key-match, NOT semantic): the
   *  engine-fixed `${label}: ` prefix is plain text (never secret-shaped → never
   *  masked), so a re-onboarding whose key already has an active fact skips. A bounded
   *  scan over active rows — onboarding runs once and the active set is small. */
  hasActiveFactWithPrefix(prefix: string): boolean {
    return this.findActiveFactWithPrefix(prefix) !== null;
  }

  /**
   * The ACTIVE entry whose decrypted text begins with `prefix`, with its trust tier —
   * or null. The tier travels WITH the text because the callers that put this text on a
   * higher-privilege surface have to make a trust decision, and re-deriving it from the
   * text is impossible: an entry can reach `active` by being written on a clean turn OR
   * by being approved out of the review queue, and only the row knows which.
   */
  findActiveFactWithPrefix(prefix: string): { id: string; text: string; sourceType: ProvenanceKind } | null {
    const rows = this.db.prepare(
      "SELECT id, text, source_type FROM knowledge_entries WHERE status = 'active'",
    ).all() as { id: string; text: string; source_type: string }[];
    for (const r of rows) {
      const text = this.engine.dec(r.text);
      if (text.startsWith(prefix)) return { id: r.id, text, sourceType: r.source_type as ProvenanceKind };
    }
    return null;
  }

  /** One block's content, decrypted and masked as {@link readSurfaceBlocks} masks it, for a
   *  file that gets stored and forwarded (the data export); null when the block was never set. */
  getBlockMasked(id: MemoryBlockId, mask?: TextMask): string | null {
    const block = this.getBlock(id);
    return block === null ? null : (mask ?? this._maskText.bind(this))(block.content);
  }

  /** The always-loaded blocks (profile + playbook) for the read-surface, decrypted AND
   *  masked for display (the same two-layer masking as {@link renderBlocks}). */
  readSurfaceBlocks(): { profile: string; playbook: string } {
    return {
      profile: this._maskText(this.getBlock('profile')?.content ?? ''),
      playbook: this._maskText(this.getBlock('playbook')?.content ?? ''),
    };
  }

  /**
   * Resolve a queued entry (DK.2 review). Approval is the HUMAN trust event:
   * status → `active`, tier → `user_asserted` (the ui/user channel —
   * `provenance.ts` rule 2), and the deliberate subject link runs NOW via
   * `findOrCreate` from the stored `subject_hint` (pending-entry hygiene: a
   * rejected entry never mints a subject). `edit_approve` replaces the text
   * with the reviewer's wording first. Pin is NEVER inherited through approval
   * — H6 stays a deliberate post-approval act. Rejection keeps the row (audit
   * trail: `reviewed_at` + `review_action`), it never deletes.
   * Returns the updated entry, or null when the id is not a queued entry.
   */
  reviewEntry(id: string, action: 'approve' | 'edit_approve' | 'reject', editedText?: string): KnowledgeEntry | null {
    const row = this.db.prepare(
      "SELECT * FROM knowledge_entries WHERE id = ? AND status = 'pending_review'",
    ).get(id) as KnowledgeRow | undefined;
    if (!row) return null;

    if (action === 'reject') {
      this.db.prepare(`
        UPDATE knowledge_entries
        SET status = 'rejected', reviewed_at = datetime('now'), review_action = 'reject', updated_at = datetime('now')
        WHERE id = ?
      `).run(id);
      return this.getEntry(id);
    }

    const text = action === 'edit_approve' ? (editedText ?? '').trim() : this.engine.dec(row.text);
    if (!text) throw new BlockEditError('the entry to approve has no text.');
    if (text.length > MAX_KNOWLEDGE_ENTRY_CHARS) {
      throw new Error(`edited text is ${text.length} chars, over the ${MAX_KNOWLEDGE_ENTRY_CHARS}-char store limit.`);
    }
    // Secret-shape scan at the promotion choke point — mirrors `remember`'s write-path guard
    // (matchesSecretPattern + containsSecret). Approval makes the text agent-readable via
    // `recall`; the `remember` scan can miss a value that became a vault secret AFTER queueing,
    // and `edit_approve` introduces brand-new reviewer text. Reject, never store a credential.
    if (matchesSecretPattern(text) || this.secretStore?.containsSecret(text) === true) {
      throw new BlockEditError('This entry looks like it contains a secret or credential and cannot be approved into memory. Store secrets in the vault, not in a memory entry.');
    }

    let subjectId: string | null = row.subject_id;
    const hint = row.subject_hint?.trim();
    if (!subjectId && hint) {
      // Approval path: an unidentifying hint stays a hint rather than becoming a wrong
      // link — the entry still activates, it simply keeps no subject edge. Kind-agnostic
      // like the write path: approval of a fact about a known product/person must not
      // mint the organization twin the queue deliberately avoided creating.
      const r = this._resolveWriteSubject(hint);
      subjectId = r.ambiguous ? null : r.id;
      if (!r.ambiguous && r.created) this._recordMint(r.id, row.source_thread_id);
    }

    // Only rewrite the ciphertext when the reviewer actually EDITED the text — a plain approve
    // leaves it unchanged, and re-encrypting produces a fresh (IV-randomised) ciphertext for no
    // reason. edit_approve → write the new text; approve → keep the stored ciphertext.
    // DERIVE the approved tier rather than assert it. The two are the same value today (rule 0
    // returns `user_asserted`), so this is not about the result — it is about there being ONE
    // source for it. A hardcoded `'user_asserted'` here is a second, silent definition of the
    // tier that the evidence columns cannot reproduce, which is exactly the invariant
    // `deriveProvenanceTier` documents: the tier is a pure function of persisted evidence, so a
    // derivation change is a recomputation and never a migration. Running it through the
    // function keeps stored and re-derived in step by construction, including if rule 0 moves.
    const approvedTier = deriveProvenanceTier(knowledgeEvidence({
      sourceChannel: row.source_channel,
      sourceUntrusted: row.source_untrusted === 1,
      reviewAction: action,
    }));
    if (action === 'edit_approve') {
      this.db.prepare(`
        UPDATE knowledge_entries
        SET status = 'active', source_type = ?, text = ?, subject_id = ?, subject_hint = NULL,
            reviewed_at = datetime('now'), review_action = ?, updated_at = datetime('now')
        WHERE id = ?
      `).run(approvedTier, this.engine.enc(text), subjectId, action, id);
      // The queued wording was the entry's only source; the reviewer's edit replaces it there
      // too, so what was edited out is not kept beside the entry.
      this.db.prepare(
        'UPDATE entry_sources SET text = ? WHERE id = (SELECT MIN(id) FROM entry_sources WHERE entry_id = ?)',
      ).run(this.engine.enc(text), id);
      return this.getEntry(id);
    }
    this.db.prepare(`
      UPDATE knowledge_entries
      SET status = 'active', source_type = ?, subject_id = ?, subject_hint = NULL,
          reviewed_at = datetime('now'), review_action = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(approvedTier, subjectId, action, id);
    return this.getEntry(id);
  }

  /**
   * Resolve an ACTIVE entry by full id or a unique hex-id prefix (≥8 chars —
   * what `recall` shows the agent). Returns null on no match; throws on an
   * AMBIGUOUS prefix so the caller asks for a longer one instead of retiring
   * the wrong fact.
   */
  findActiveByIdPrefix(idOrPrefix: string): KnowledgeEntry | null {
    const p = idOrPrefix.trim().toLowerCase();
    if (!/^[0-9a-f-]{8,36}$/.test(p)) return null;
    const rows = this.db.prepare(
      "SELECT * FROM knowledge_entries WHERE status = 'active' AND id LIKE ? LIMIT 2",
    ).all(`${p}%`) as KnowledgeRow[];
    if (rows.length === 0) return null;
    if (rows.length > 1) throw new Error(`id prefix "${p}" is ambiguous — pass more characters.`);
    return this._rowToEntry(rows[0]!);
  }

  /**
   * Retire an active entry (DK.2 `memory_retire`): status → `superseded`,
   * optionally pointing at the successor entry. Gated by `canSupersede`
   * (`provenance.ts`): the retiring actor's tier must be equal-or-higher than
   * the entry's — an agent (acting at `agent_inferred`) can retire its own
   * inferences and unverified material but NEVER a `user_asserted` or
   * `tool_verified` fact; those need the human (the UI / a user-channel act).
   * Returns the retired entry, or throws with the refusal reason.
   */
  retireEntry(id: string, retiringTier: ProvenanceKind, supersededBy?: string): KnowledgeEntry {
    const entry = this.findActiveByIdPrefix(id);
    if (!entry) throw new Error('No active entry with this id.');
    if (!canSupersede(retiringTier, entry.sourceType)) {
      throw new Error(
        `Refused: this fact is ${entry.sourceType} and outranks the ${retiringTier} channel. Ask the user to retire or correct it.`,
      );
    }
    this.db.prepare(`
      UPDATE knowledge_entries
      SET status = 'superseded', superseded_by = ?, pinned = 0, updated_at = datetime('now')
      WHERE id = ?
    `).run(supersededBy ?? null, entry.id);
    // ONLY the user-asserted channel may reach into the `profile` block.
    //
    // That block loads into every single turn and holds operator identity and durable
    // preferences, which is why `memory_block_edit` guards it with an untrusted-refuse and a
    // preview the operator has to confirm. Dropping a line by verbatim text match is a second
    // write path onto the same surface, and `memory_retire`'s confirmation never mentions the
    // block at all — so an agent retiring an entry it wrote itself could delete a line the
    // operator authored, through a dialogue that said nothing about it.
    //
    // Text equality is the wrong key for the same reason: two facts can read identically and
    // come from different places. Provenance is the right one, and `user_asserted` is exactly
    // the channel that seeded those lines. The UI/HTTP retire path keeps working; the agent's
    // own `agent_inferred` retire no longer touches the block.
    if (retiringTier === 'user_asserted') this._dropSeededProfileLine(entry.id, entry.text);
    return this.getEntry(entry.id)!;
  }

  /**
   * Drop a retired entry's line from the `profile` block, if the block still carries it
   * verbatim.
   *
   * The onboarding promotion seeds that block from an entry, so a fact can live in two
   * places at once — and retirement only ever touched one of them. Measured: retire the
   * entry, and it leaves the active list while the block keeps loading it into every turn.
   * The user's removal appears to work and does not. That is worse than no removal button,
   * because it teaches that the control works.
   *
   * Only an EXACT match of the seeded form is dropped. If the operator has since edited
   * that line, it is theirs and it stays — retiring the entry it grew from is not a mandate
   * to rewrite their words. Best-effort: a block failure must not undo the retire, which is
   * already committed above.
   */
  private _dropSeededProfileLine(entryId: string, entryText: string): void {
    try {
      this._removeSeededProfileLine(entryId, entryText);
    } catch (err: unknown) {
      process.stderr.write(
        `[lynox:knowledge] could not drop the retired line from the profile block: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  /**
   * Erasure's reach into the block: every line equal to the erased text, whoever wrote it —
   * an erasure request asks for the text to be gone, not only the copy this store seeded.
   *
   * A failure THROWS, and the erasures call this BEFORE they delete the rows, the order
   * {@link deleteByThread} uses and for the same reason: the rows are the only place the
   * text can be matched from. Deleted first, a failing block write left the line loading
   * into every turn with nothing left to find it by, and the caller was told the erasure
   * succeeded. Block first, a failure leaves the rows, reaches the caller, and a retry
   * finishes.
   */
  private _removeErasedProfileLines(entryText: string): void {
    const block = this.getBlock('profile');
    const erased = collapseToSingleLine(entryText);
    if (!block?.content || !erased) return;
    const kept = block.content.split('\n').filter(l => l.trim() !== erased);
    if (kept.length === block.content.split('\n').length) return;
    this.setBlockContent('profile', kept.join('\n').trim());
  }

  /**
   * The removal itself: a failure throws, for a caller that reports it.
   *
   * Only a line this entry seeded ({@link recordProfileSeed}), and only one of it: an identical
   * line the operator wrote, or one seeded from a different entry, stays. The seed row goes
   * after the block, so a failing block write leaves it for the retry.
   */
  private _removeSeededProfileLine(entryId: string, entryText: string): void {
    if (!this.db.prepare('SELECT 1 FROM profile_seeds WHERE entry_id = ?').get(entryId)) return;
    const block = this.getBlock('profile');
    const seeded = collapseToSingleLine(entryText);
    if (block?.content && seeded) {
      const lines = block.content.split('\n');
      const at = lines.findIndex(l => l.trim() === seeded);
      if (at >= 0) {
        lines.splice(at, 1);
        this.setBlockContent('profile', lines.join('\n').trim());
      }
    }
    this.db.prepare('DELETE FROM profile_seeds WHERE entry_id = ?').run(entryId);
  }

  // ── Erasure ──
  //
  // Until these existed the store had NO delete path of any kind: `retireEntry` above
  // sets `status = 'superseded'` and its own docstring says the entry is never deleted,
  // and there was no `DELETE FROM knowledge_entries` anywhere in the codebase. A store
  // whose strongest removal is a status flag cannot answer an erasure request, and the
  // published retention text described a purge that had no implementation on this side.

  // There is deliberately NO periodic purge of `superseded` rows here, and this store is
  // therefore NOT symmetric with the legacy one (`AgentMemoryDb.gc` really does
  // `DELETE FROM memories WHERE is_active = 0`). Retirement is an audit record by design:
  // `memory_retire` tells the user the entry "is marked superseded, never deleted"
  // (`tools/builtin/knowledge.ts`), and `KnowledgeStatus` says `rejected`/`superseded` are
  // "kept (auditable), not deleted" (`types/memory.ts`). A sweep would quietly break both.
  // Erasure is MEANT to be served by the targeted deletes below — no production caller
  // reaches them yet (the GDPR export half shipped first). They are correct for the
  // day they are wired, which is why the block-line drop belongs in them now rather than
  // being remembered later. Which is the shape a data-subject
  // request actually arrives in — retire-then-wait could never answer one anyway.

  /**
   * Hard-delete one entry by exact id, whatever its status. The targeted erasure a
   * single data-subject request needs — retire-then-wait cannot answer one, because
   * retirement leaves the text in place.
   *
   * Not reachable from an agent tool by design: erasure is a human act. Returns whether
   * a row was removed. Throws when the `profile` block cannot be changed, leaving the row.
   */
  deleteEntry(id: string): boolean {
    // Read the text BEFORE the row is gone — erasure has to reach the copy in the
    // always-loaded `profile` block too. `retireEntry` does this and deletion did not, so an
    // erasure request removed the entry and left its text loading into every subsequent turn:
    // the one place the subject's data is guaranteed to keep being read. Unconditional here,
    // unlike in `retireEntry`: retiring is a routine downgrade where provenance decides who
    // may touch the block, while a deletion IS the request to be forgotten.
    const doomed = this.getEntry(id);
    if (doomed) this._removeErasedProfileLines(doomed.text);
    return this.db.prepare('DELETE FROM knowledge_entries WHERE id = ?').run(id).changes > 0;
  }

  /**
   * Hard-delete every entry attached to a subject, whatever its status.
   *
   * `subject_id` is the only handle that gathers "everything this store holds about one
   * person" — the shape an erasure request actually arrives in. Entries that were never
   * resolved to a subject carry a plaintext `subject_hint` instead and are NOT reached
   * by this; they need {@link deleteEntry}. Returns the number of rows removed. Throws when
   * the `profile` block cannot be changed, leaving every row.
   *
   * Follows merges first, like every other subject read in this file. A merge repoints
   * `knowledge_entries.subject_id` onto the canonical (`subject-store.ts` REPOINT_TARGETS),
   * so a request keyed on the merged-away id would otherwise delete nothing and report
   * success — the worst possible answer for an erasure request.
   */
  deleteBySubject(subjectId: string): number {
    const canonical = this.subjects.resolveActiveSubject(subjectId);
    // Same reason as {@link deleteEntry}: collect the texts first, because after the DELETE
    // there is nothing left to match against the always-loaded `profile` block — and that
    // block is precisely where a surviving copy would keep being read, every turn, after the
    // subject asked to be erased.
    const doomed = this.db.prepare(
      'SELECT text FROM knowledge_entries WHERE subject_id = ?',
    ).all(canonical) as Array<{ text: string }>;
    for (const row of doomed) this._removeErasedProfileLines(this.engine.dec(row.text));
    return this.db.prepare('DELETE FROM knowledge_entries WHERE subject_id = ?').run(canonical).changes;
  }

  /**
   * The entries a person erasure would show, whatever their status: attached to one of
   * `subjectIds` (`subject`), carrying an unresolved `subject_hint` that `matches` (`hint`), or
   * whose text, or one conversation's own wording of it (`entry_sources`), `matches`
   * (`mention`). Texts are masked for display. Every text is read, so an
   * entry this key cannot decrypt throws {@link UndecryptableTextError} rather than counting as
   * no match.
   */
  erasureCandidates(subjectIds: ReadonlySet<string>, matches: (text: string) => boolean): Array<{
    id: string; status: KnowledgeStatus; text: string; matchedBy: 'subject' | 'hint' | 'mention';
  }> {
    const rows = this.db.prepare(
      'SELECT id, status, text, subject_id, subject_hint FROM knowledge_entries ORDER BY created_at, id',
    ).all() as Array<{ id: string; status: KnowledgeStatus; text: string; subject_id: string | null; subject_hint: string | null }>;
    const out: Array<{ id: string; status: KnowledgeStatus; text: string; matchedBy: 'subject' | 'hint' | 'mention' }> = [];
    // The first matching wording per entry: shown when the entry's own text does not name them.
    const namedInSource = new Map<string, string>();
    for (const src of this.db.prepare('SELECT entry_id, text FROM entry_sources').all() as Array<{ entry_id: string; text: string }>) {
      const text = this.engine.tryDec(src.text);
      if (text === null) throw new UndecryptableTextError('durable knowledge sources');
      if (matches(text) && !namedInSource.has(src.entry_id)) namedInSource.set(src.entry_id, text);
    }
    for (const r of rows) {
      const text = this.engine.tryDec(r.text);
      if (text === null) throw new UndecryptableTextError('durable knowledge');
      const matchedBy = r.subject_id !== null && subjectIds.has(r.subject_id) ? 'subject'
        : r.subject_hint !== null && matches(r.subject_hint) ? 'hint'
          : matches(text) || namedInSource.has(r.id) ? 'mention' : null;
      const shown = matchedBy === 'mention' && !matches(text) ? namedInSource.get(r.id) ?? text : text;
      if (matchedBy !== null) out.push({ id: r.id, status: r.status, text: this._maskText(shown), matchedBy });
    }
    return out;
  }

  /** The always-loaded blocks whose text `matches`; a person erasure names them, it does not edit them. */
  blocksMentioning(matches: (text: string) => boolean): MemoryBlockId[] {
    const out: MemoryBlockId[] = [];
    for (const id of ['profile', 'playbook'] as const) {
      const raw = (this.db.prepare('SELECT content FROM memory_blocks WHERE id = ?').get(id) as { content: string } | undefined)?.content;
      if (raw === undefined) continue;
      const text = this.engine.tryDec(raw);
      if (text === null) throw new UndecryptableTextError('memory blocks');
      if (matches(text)) out.push(id);
    }
    return out;
  }

  /**
   * Hard-delete every entry captured in one conversation, whatever its status.
   *
   * The retroactive half of private mode. People switch it on AFTER something sensitive was
   * said, so the entries that conversation already produced go too, not only the ones it would
   * produce next. `source_thread_id` is a soft reference (no cascade reaches it), which is why
   * this is a targeted delete and not a side effect of anything else.
   *
   * Every status, `superseded` and `rejected` included: an entry kept "for audit" still holds
   * the text. The `profile` line seeded from an entry goes with it — the always-loaded block
   * is where a copy keeps being read.
   *
   * What this conversation said, and no more. An entry another conversation also said
   * (`entry_sources`) stays, with that conversation's wording: the entry's own text is the
   * first source's and can hold detail only this conversation said. An entry left with no
   * source is deleted.
   *
   * A subject this conversation's writes created goes too, once nothing holds it any more: no
   * entry, memory, task, thread anchored on it or table row ({@link SubjectStore.reapOrphans}).
   * A subject that existed before the conversation named it stays.
   *
   * The block goes FIRST, and a failure on it throws, so the caller can report it. The order
   * is what makes a retry work: with the rows changed first, a failing block would leave a
   * retry with no text to match. Block first, a failure leaves the rows, and the retry
   * re-derives the lines from them. Returns the number of entries deleted.
   */
  deleteByThread(threadId: string): number {
    return this._deleteByThreads([threadId], (minted) => {
      // Same check, and same transaction, as the legacy memories' purge. A subject something
      // else still holds stays, and is no longer this conversation's.
      if (minted.length === 0) return;
      if (this._subjectRefs) {
        this.subjects.reapOrphans(minted, this._subjectRefs);
        this.db.prepare('DELETE FROM subject_mints WHERE thread_id = ?').run(threadId);
      } else if (!this._subjectReapSkipWarned) {
        this._subjectReapSkipWarned = true;
        process.stderr.write('[lynox:private] subjects left in place: no thread or table store to check them against\n');
      }
    }).removed;
  }

  /**
   * {@link deleteByThread} for several conversations at once, as one: what any of them said goes,
   * and an entry another of them also said is not handed to that one's wording, only to a
   * conversation outside the set. The subjects they created are neither reaped nor forgotten
   * here: a caller that deletes the conversations themselves first reaps them after
   * ({@link reapThreadMints}), so a conversation anchored on its own subject does not keep it.
   * Returns the entries deleted and the subjects the conversations created that nothing they
   * did not create was merged into (the ones a reap may take).
   */
  deleteByThreads(threadIds: readonly string[]): { removed: number; minted: string[] } {
    if (threadIds.length === 0) return { removed: 0, minted: [] };
    return this._deleteByThreads(threadIds, () => undefined);
  }

  /**
   * Records as created by `threadId` (`subject_mints`) every subject the engine.db copies of
   * `memoryIds` link (`memory_subjects`), so a later {@link reapThreadMints} reaches them: a
   * legacy memory's subjects are linked, never recorded, when it is written. A subject already
   * recorded keeps its record (one per subject), whichever chat it names. Returns how many it
   * recorded.
   */
  recordLinkedMints(threadId: string, memoryIds: readonly string[]): number {
    if (memoryIds.length === 0) return 0;
    return this.db.prepare(`
      INSERT OR IGNORE INTO subject_mints (subject_id, thread_id)
      SELECT DISTINCT subject_id, ? FROM memory_subjects WHERE memory_id IN (SELECT value FROM json_each(?))
    `).run(threadId, JSON.stringify(memoryIds)).changes;
  }

  /**
   * Every subject one of `threadIds` created (`subject_mints`), whatever was merged into it,
   * sorted. What {@link reapThreadMints} decides over.
   */
  threadMintIds(threadIds: readonly string[]): string[] {
    if (threadIds.length === 0) return [];
    return (this.db.prepare(
      'SELECT DISTINCT subject_id FROM subject_mints WHERE thread_id IN (SELECT value FROM json_each(?)) ORDER BY subject_id',
    ).all(JSON.stringify(threadIds)) as Array<{ subject_id: string }>).map(r => r.subject_id);
  }

  /**
   * After {@link deleteByThreads}, once the conversations themselves are gone: the subjects they
   * created go where nothing else holds them ({@link SubjectStore.reapOrphans}, asked through
   * `refs`), and their record of having created them goes. One transaction.
   *
   * `kept` names what stays of them: a subject they created that something else holds, or that
   * absorbed by a merge a subject they did not create, and the subject one they created was
   * merged into. Each still carries what the conversations wrote into it (its name, the names
   * merged into it), and nothing records that any more once this returns. `onKept` is handed
   * them inside the transaction, before their record goes: a caller that writes them on this
   * connection writes them in the same transaction.
   */
  reapThreadMints(threadIds: readonly string[], refs: SubjectExternalRefs, onKept?: (kept: readonly string[]) => void): { reaped: string[]; kept: string[] } {
    if (threadIds.length === 0) return { reaped: [], kept: [] };
    return this.db.transaction(() => {
      const all = this.threadMintIds(threadIds);
      const candidates = this._mintedByThreads(threadIds);
      const into = new Set<string>();
      for (const id of all) {
        if (this.subjects.getSubject(id)?.merged_into) into.add(this.subjects.resolveActiveSubject(id));
      }
      const reaped = new Set(this.subjects.reapOrphans(candidates, refs));
      const kept = [...new Set([...all, ...into])]
        .filter(id => !reaped.has(id) && this.subjects.getSubject(id) !== null)
        .sort();
      onKept?.(kept);
      this.db.prepare('DELETE FROM subject_mints WHERE thread_id IN (SELECT value FROM json_each(?))').run(JSON.stringify(threadIds));
      return { reaped: [...reaped].sort(), kept };
    })();
  }

  /**
   * The subjects `threadIds` created that a reap may take. One that absorbed, by a merge, a
   * subject none of them created is no longer only theirs: the merge brought in what the other
   * one held. The caller reads it inside its transaction, so a merge cannot land in between.
   */
  private _mintedByThreads(threadIds: readonly string[]): string[] {
    const ids = JSON.stringify(threadIds);
    return (this.db.prepare(`
      SELECT DISTINCT m.subject_id FROM subject_mints m
      WHERE m.thread_id IN (SELECT value FROM json_each(?)) AND NOT EXISTS (
        WITH RECURSIVE absorbed(id) AS (
          SELECT id FROM subjects WHERE merged_into = m.subject_id
          UNION SELECT s.id FROM subjects s JOIN absorbed a ON s.merged_into = a.id
        )
        SELECT 1 FROM absorbed WHERE id NOT IN (SELECT subject_id FROM subject_mints WHERE thread_id IN (SELECT value FROM json_each(?)))
      )
    `).all(ids, ids) as Array<{ subject_id: string }>).map(r => r.subject_id);
  }

  /** The body of {@link deleteByThread} and {@link deleteByThreads}; `inTx` runs last in the transaction, with the minted subjects. */
  private _deleteByThreads(threadIds: readonly string[], inTx: (minted: string[]) => void): { removed: number; minted: string[] } {
    const ids = JSON.stringify(threadIds);
    const ours = new Set(threadIds);
    const touched = this.db.prepare(`
      SELECT id, text, source_thread_id FROM knowledge_entries
      WHERE source_thread_id IN (SELECT value FROM json_each(?))
         OR id IN (SELECT entry_id FROM entry_sources WHERE thread_id IN (SELECT value FROM json_each(?)))
    `).all(ids, ids) as Array<{ id: string; text: string; source_thread_id: string | null }>;
    const nextSource = this.db.prepare(`
      SELECT thread_id, run_id, text, thread_deleted_at, source_channel, source_untrusted, pinned FROM entry_sources
      WHERE entry_id = ? AND (thread_id IS NULL OR thread_id NOT IN (SELECT value FROM json_each(?))) ORDER BY id LIMIT 1
    `);
    type Source = { thread_id: string | null; run_id: string | null; text: string; thread_deleted_at: string | null; source_channel: string | null; source_untrusted: number; pinned: number };
    const doomed: string[] = [];
    const rewritten: Array<{ id: string; next: Source }> = [];
    for (const row of touched) {
      const next = nextSource.get(row.id, ids) as Source | undefined;
      // The entry's text is this conversation's when it is the first source; then its seeded
      // line is this conversation's wording too, and goes whether or not the entry stays.
      if (next === undefined) {
        this._removeSeededProfileLine(row.id, this.engine.dec(row.text));
        doomed.push(row.id);
      } else if (row.source_thread_id !== null && ours.has(row.source_thread_id)) {
        this._removeSeededProfileLine(row.id, this.engine.dec(row.text));
        rewritten.push({ id: row.id, next });
      }
    }
    return this.db.transaction(() => {
      // The subjects these conversations created, read inside the transaction.
      const minted = this._mintedByThreads(threadIds);
      this.db.prepare('DELETE FROM entry_sources WHERE thread_id IN (SELECT value FROM json_each(?))').run(ids);
      // The entry becomes the remaining source's: its wording, its trust and its pin. The tier is
      // derived from that source's evidence, never kept from the removed one. The entry stays
      // pinned only if that source pinned it and the H6 bar holds: the entry is active and its
      // tier is not external_unverified (a retired entry is never pinned). The review
      // fields go: a review is only ever of a queued entry's first wording, which this removes.
      const rewrite = this.db.prepare(`
        UPDATE knowledge_entries
        SET text = ?, source_thread_id = ?, source_run_id = ?, source_thread_deleted_at = ?,
            source_channel = ?, source_untrusted = ?, source_type = ?,
            pinned = CASE WHEN status = 'active' THEN ? ELSE 0 END,
            reviewed_at = NULL, review_action = NULL, updated_at = datetime('now')
        WHERE id = ?
      `);
      for (const r of rewritten) {
        const tier = deriveProvenanceTier(knowledgeEvidence({
          sourceChannel: r.next.source_channel, sourceUntrusted: r.next.source_untrusted === 1, reviewAction: null,
        }));
        const pinned = r.next.pinned === 1 && tier !== 'external_unverified' ? 1 : 0;
        rewrite.run(r.next.text, r.next.thread_id, r.next.run_id, r.next.thread_deleted_at,
          r.next.source_channel, r.next.source_untrusted, tier, pinned, r.id);
      }
      const del = this.db.prepare('DELETE FROM knowledge_entries WHERE id = ?');
      let removed = 0;
      for (const id of doomed) removed += del.run(id).changes;
      inTx(minted);
      return { removed, minted };
    })();
  }

  /**
   * Mark every entry captured in one conversation as coming from a chat that was deleted.
   *
   * Deleting a chat keeps what was learned in it; only private mode removes it
   * ({@link deleteByThread}). The entries keep their `source_thread_id`, and this stamps when
   * the transcript behind it went, so a reader can tell "chat deleted" from "chat exists" and
   * from "never had one" (NULL id). Every status, like {@link deleteByThread}. An entry already
   * marked keeps its first stamp, so a retry or a second delete of the same id does not move it.
   * Returns how many entries it marked.
   */
  markThreadDeleted(threadId: string): number {
    return this.db.transaction(() => {
      this.db.prepare(
        "UPDATE entry_sources SET thread_deleted_at = datetime('now') WHERE thread_id = ? AND thread_deleted_at IS NULL",
      ).run(threadId);
      return this.db.prepare(
        "UPDATE knowledge_entries SET source_thread_deleted_at = datetime('now') WHERE source_thread_id = ? AND source_thread_deleted_at IS NULL",
      ).run(threadId).changes;
    })();
  }

  // ── Focus derivation (H2-gated) ──

  private _renderFocus(turnText: string, threadAnchorSubjectId: string | null, focusOverrideSubjectId: string | null): string | null {
    const subjectIds = this._deriveFocusSubjects(turnText, threadAnchorSubjectId, focusOverrideSubjectId);
    if (subjectIds.length === 0) return null; // fail-quiet (recall still available; self-corrects next turn)

    const cards: string[] = [];
    let budget = FOCUS_BLOCK_CHAR_LIMIT;
    for (const sid of subjectIds.slice(0, 2)) {
      const card = this._renderSubjectCard(sid, budget);
      if (card) {
        cards.push(card);
        budget -= card.length;
        if (budget <= 0) break;
      }
    }
    if (cards.length === 0) return null;
    return `## In focus\n${cards.join('\n\n')}`;
  }

  /**
   * The subjects in play this turn — H2-gated to subjects that HAVE `active` authored entries
   * (a ghost with none renders nothing). Union of: a deterministic name/alias scan of the turn
   * text; the thread anchor; a session focus override (DK.2). Redirects chased to canonical.
   * Ordered most-recently-updated first; ambiguity self-corrects next turn (nothing persists).
   */
  private _deriveFocusSubjects(turnText: string, threadAnchorSubjectId: string | null, focusOverrideSubjectId: string | null): string[] {
    // H2: candidate set = subjects with at least one active entry (chases merge redirects).
    const candidateRows = this.db.prepare(
      "SELECT DISTINCT subject_id FROM knowledge_entries WHERE status = 'active' AND subject_id IS NOT NULL",
    ).all() as Array<{ subject_id: string }>;
    const candidates = new Set<string>();
    for (const { subject_id } of candidateRows) candidates.add(this.subjects.resolveActiveSubject(subject_id));
    if (candidates.size === 0) return [];

    const hay = turnText.toLowerCase();
    const matched = new Map<string, string>(); // id → updated_at (for ordering)
    for (const id of candidates) {
      const subj = this.subjects.getSubject(id);
      if (!subj || subj.archived_at) continue;
      if (this._mentions(hay, subj)) matched.set(id, subj.updated_at);
    }
    // ∪ the explicit thread anchor + session override — but ONLY if they too carry active
    // entries (H2), so an anchored ghost still renders nothing.
    for (const explicit of [threadAnchorSubjectId, focusOverrideSubjectId]) {
      if (!explicit) continue;
      const resolved = this.subjects.resolveActiveSubject(explicit);
      if (candidates.has(resolved) && !matched.has(resolved)) {
        matched.set(resolved, this.subjects.getSubject(resolved)?.updated_at ?? '');
      }
    }
    return [...matched.entries()].sort((a, b) => b[1].localeCompare(a[1])).map(([id]) => id);
  }

  /** Whole-ish match of a subject's name or any alias in the (already-lowercased) turn text. */
  private _mentions(hayLower: string, subj: SubjectRow): boolean {
    const names = [subj.name, ...this._aliases(subj.aliases)];
    for (const n of names) {
      const needle = n.trim().toLowerCase();
      if (needle.length < 2) continue;
      let from = 0;
      // Bounded occurrence: the match must not be flanked by a letter/digit on either side,
      // so "AG" does not fire inside "AGENCY" but "Meridian AG" fires in a sentence.
      for (;;) {
        const at = hayLower.indexOf(needle, from);
        if (at === -1) break;
        const before = at === 0 ? '' : hayLower[at - 1]!;
        const after = at + needle.length >= hayLower.length ? '' : hayLower[at + needle.length]!;
        if (!isAlnum(before) && !isAlnum(after)) return true;
        from = at + needle.length;
      }
    }
    return false;
  }

  private _renderSubjectCard(subjectId: string, charBudget: number): string | null {
    const subj = this.subjects.getSubject(subjectId);
    if (!subj) return null;
    const pinned = this.db.prepare(`
      SELECT * FROM knowledge_entries
      WHERE subject_id = ? AND status = 'active' AND pinned = 1
      ORDER BY created_at DESC
    `).all(subjectId) as KnowledgeRow[];

    const header = subj.status ? `### ${subj.name} (${subj.kind}, ${subj.status})` : `### ${subj.name} (${subj.kind})`;
    const lines = [header];
    const ancestors = this.subjects.getAncestors(subjectId);
    if (ancestors.length > 0) lines.push(`Part of: ${ancestors.map(a => a.name).join(' › ')}`);

    let used = lines.join('\n').length;
    for (const row of pinned) {
      const text = this.engine.dec(row.text).trim();
      const line = `- ${text}`;
      if (used + line.length + 1 > charBudget) break;
      lines.push(line);
      used += line.length + 1;
    }
    return lines.join('\n');
  }

  // ── Recall scope resolution ──

  private _resolveRecallScope(query: string, subjectName: string | undefined): string[] | null {
    const explicit = subjectName?.trim();
    if (explicit) {
      // An ambiguous ORGANIZATION alias must not fall THROUGH to the person namespace —
      // answering an org-scoped query out of it is a wrong-scope read the caller cannot
      // see. But it must not PRE-EMPT a certain answer either: `subjectName` carries no
      // kind, so the org-first order is a heuristic, not an assertion about which
      // namespace was meant, and a person who canonically bears the name is a
      // higher-confidence hit than a name two organizations merely share. So the chain
      // keeps its original order and ambiguity only stops it where it used to CONTINUE:
      // after the canonical stages, before the person-alias stage.
      const orgCanonical = this.subjects.findCanonical(explicit, 'organization');
      const orgAlias = orgCanonical ? null : this.subjects.findByAliasResolved(explicit, 'organization');
      const certain = orgCanonical
        ?? orgAlias?.row
        ?? this.subjects.findCanonical(explicit, 'person');
      if (!certain && orgAlias?.ambiguous) return [];
      // After the org→person chain: the remaining kinds a durable entry can be linked to
      // (product/service/engagement). The write path can produce such links since it
      // resolves kind-agnostically, so a name-scoped read must reach them — an entry
      // filed under a product would otherwise be unreachable by the very name that
      // filed it. Appended BEHIND the existing chain, not replacing it, so org/person
      // precedence (and its documented ambiguity semantics) is byte-identical — which
      // requires the RESOLVED person-alias form here: the old `findByAlias` collapsed
      // an ambiguous person alias to null and the chain ENDED on it; with a tail
      // behind it, that null must stay a stop (two persons sharing the alias is a
      // question), not become a fall-through that picks a same-named product.
      const personAlias = certain ? null : this.subjects.findByAliasResolved(explicit, 'person');
      if (!certain && personAlias?.ambiguous) return [];
      const hit = certain
        ?? personAlias?.row
        ?? this._resolveRemainingKinds(explicit);
      // Named an explicit subject we don't know → return an EMPTY scope, NOT a global scan.
      // A scoped query that fell back to global would surface OTHER clients' facts — the exact
      // cross-client bleed the substrate exists to prevent (§1). No match ⇒ no results.
      if (!hit) return [];
      return this._withAncestors(this.subjects.resolveActiveSubject(hit.id));
    }
    // No explicit subject: reuse the focus name-scan over subjects-with-entries.
    const derived = this._deriveFocusSubjects(query, null, null);
    if (derived.length === 0) return null; // nothing resolved → global scan
    const all = new Set<string>();
    for (const id of derived) for (const a of this._withAncestors(id)) all.add(a);
    return [...all];
  }

  /** The tail of the recall chain: product/service/engagement by name. Ambiguous
   *  (several candidates) reads as a miss — the silent read path cannot ask back,
   *  and a wrong-scope answer is worse than an empty one (same rule as the
   *  org-ambiguity stop above). */
  private _resolveRemainingKinds(name: string): { id: string } | null {
    const rest = this.subjects.findByNameAnyKind(name, { kinds: ['product', 'service', 'engagement'] });
    if (rest.ambiguous || rest.row === null) return null;
    return { id: rest.row.id };
  }

  private _withAncestors(subjectId: string): string[] {
    return [subjectId, ...this.subjects.getAncestors(subjectId).map(a => a.id)];
  }

  private _selectActiveForSubjects(subjectIds: string[]): KnowledgeRow[] {
    if (subjectIds.length === 0) return [];
    const placeholders = subjectIds.map(() => '?').join(',');
    return this.db.prepare(
      `SELECT * FROM knowledge_entries WHERE status = 'active' AND subject_id IN (${placeholders})`,
    ).all(...subjectIds) as KnowledgeRow[];
  }

  /** ACTIVE rows parked on an unresolved `subject_hint` equal to `name`, case- and
   *  space-insensitively. `subject_id IS NULL` is part of the predicate on purpose: an approved
   *  pending row keeps neither, and a linked row is already reachable through its subject. */
  private _selectActiveByHint(name: string | undefined): KnowledgeRow[] {
    const hint = name?.trim().toLowerCase();
    if (!hint) return [];
    return this.db.prepare(
      "SELECT * FROM knowledge_entries WHERE status = 'active' AND subject_id IS NULL AND lower(trim(subject_hint)) = ?",
    ).all(hint) as KnowledgeRow[];
  }

  private _selectActiveGlobal(): KnowledgeRow[] {
    // Bounded so a large corpus doesn't rank-scan unboundedly; newest-first pre-cut.
    return this.db.prepare(
      "SELECT * FROM knowledge_entries WHERE status = 'active' ORDER BY created_at DESC LIMIT 200",
    ).all() as KnowledgeRow[];
  }

  // ── Small helpers ──

  /** Two-layer secret masking for display surfaces (H7): tenant-known secret VALUES
   *  (`maskSecrets`) then secret-SHAPED tokens (`maskSecretPatterns` — API keys, JWTs,
   *  Bearer). Used by {@link renderBlocks}, the blocks, the sources and the search results;
   *  the entry lists use {@link _maskListedText}. */
  private _maskText(text: string): string {
    const tenantMasked = this.secretStore ? this.secretStore.maskSecrets(text) : text;
    return maskSecretPatterns(tenantMasked);
  }

  /** The lists' masker: the tenant's secret values, then every shape {@link checkKnowledgeText}
   *  refuses (the long-token one included on a text long enough for that check to read it), so a
   *  list carries nothing its write check would have refused. Read over the text as stored. */
  private _maskListedText(text: string): string {
    const tenantMasked = this.secretStore ? this.secretStore.maskSecrets(text) : text;
    return maskSecretPatterns(tenantMasked, { includeGeneric: text.length >= GENERIC_SHAPE_MIN_TEXT });
  }

  /** An entry as a list carries it: its text and the subject name it was filed under, masked —
   *  with `mask` where the caller brings its own (the data export), else {@link _maskListedText}. */
  private _maskListed<E extends KnowledgeEntry>(e: E, mask?: TextMask): E {
    const m = mask ?? this._maskListedText.bind(this);
    return { ...e, text: m(e.text), subjectHint: e.subjectHint === null ? null : m(e.subjectHint) };
  }

  private _overlap(queryTokens: Set<string>, docTokens: string[]): number {
    if (queryTokens.size === 0) return 0;
    let n = 0;
    const seen = new Set<string>();
    for (const t of docTokens) {
      if (!seen.has(t) && queryTokens.has(t)) { n++; seen.add(t); }
    }
    return n;
  }

  private _aliases(raw: string): string[] {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed.filter((a): a is string => typeof a === 'string') : [];
    } catch {
      return [];
    }
  }

  private _rowToEntry(row: KnowledgeRow): KnowledgeEntry {
    return {
      id: row.id,
      subjectId: row.subject_id,
      subjectHint: row.subject_hint,
      kind: row.kind as KnowledgeKind,
      text: this.engine.dec(row.text),
      pinned: row.pinned === 1,
      importance: row.importance,
      status: row.status as KnowledgeStatus,
      sourceChannel: row.source_channel,
      sourceUntrusted: row.source_untrusted === 1,
      sourceType: row.source_type as ProvenanceKind,
      sourceThreadId: row.source_thread_id,
      sourceThreadDeletedAt: row.source_thread_deleted_at,
      sourceRunId: row.source_run_id,
      supersededBy: row.superseded_by,
      reviewedAt: row.reviewed_at,
      reviewAction: row.review_action,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}

// ── Types + module helpers ──

/**
 * A knowledge entry's evidence, in the shape {@link deriveProvenanceTier} consumes. The one
 * place that maps those columns → evidence: the fresh write, the approve path when it derives
 * the tier to store, and anything re-deriving it afterwards.
 *
 * Shared on purpose: if the write side and the read side each assembled their own evidence, the
 * invariant "a stored tier is reproducible from its own stored columns" would hold only as long
 * as two mappings agreed, and nothing would notice when they stopped. `review_action` is the
 * audit column the review UPDATE already writes — rule 0 reads a value that was persisted
 * anyway, which is why deriving the approved tier needed no new column.
 */
export function knowledgeEvidence(
  e: { sourceChannel: string | null; sourceUntrusted: boolean; reviewAction: string | null },
): ProvenanceEvidence {
  return {
    sourceChannel: e.sourceChannel ?? undefined,
    sourceUntrusted: e.sourceUntrusted,
    // `reject` is deliberately absent: a rejected entry is not vouched for, and its status keeps
    // it out of recall anyway. Only the two accepting actions count as a human vouching.
    reviewApproved: e.reviewAction === 'approve' || e.reviewAction === 'edit_approve',
  };
}

export interface KnowledgeWriteParams {
  text: string;
  subjectName?: string | undefined;
  subjectKind?: SubjectKind | undefined;
  kind?: KnowledgeKind | undefined;
  pin?: boolean | undefined;
  importance?: number | undefined;
  /** The write CHANNEL (provenance evidence). `agent` for a `remember` tool call. */
  sourceChannel: string;
  /** True when this turn read untrusted external content → routes to pending_review. */
  sourceUntrusted: boolean;
  sourceThreadId?: string | undefined;
  sourceRunId?: string | undefined;
}

export interface KnowledgeWriteResult {
  id: string;
  status: KnowledgeStatus;
  tier: ProvenanceKind;
  subjectId: string | null;
  pinned: boolean;
  /** True when the write was a near-duplicate of an existing active entry and was NOT inserted;
   *  `id` then points at that existing entry. */
  deduped?: boolean;
  /** True when a `subjectName` was given but names more than one subject, so no link was made
   *  and the row is parked on `subject_hint`. Present ONLY on that outcome, so a caller cannot
   *  confuse it with "no subject was named at all" — the two look identical in `subjectId`, and
   *  telling the model apart from them is the whole point (it can ask WHICH one). */
  subjectAmbiguous?: true;
}

/** The raw v9 `knowledge_entries` row (text still enc()'d). */
interface KnowledgeRow {
  id: string;
  subject_id: string | null;
  subject_hint: string | null;
  kind: string;
  text: string;
  pinned: number;
  importance: number;
  status: string;
  source_channel: string | null;
  source_untrusted: number;
  source_type: string;
  source_thread_id: string | null;
  source_thread_deleted_at: string | null;
  source_run_id: string | null;
  superseded_by: string | null;
  reviewed_at: string | null;
  review_action: string | null;
  created_at: string;
  updated_at: string;
}

/** Thrown when a block edit would exceed the char bound — surfaced as a loud tool error. */
export class BlockOverLimitError extends Error {
  constructor(public readonly block: MemoryBlockId, public readonly length: number, public readonly limit: number) {
    super(`The ${block} block would be ${length} chars, over its ${limit}-char limit. Move detail into \`remember\` instead of growing the block.`);
    this.name = 'BlockOverLimitError';
  }
}

/** Thrown for a malformed block edit (empty match, substring not found). */
export class BlockEditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlockEditError';
  }
}

function clampImportance(v: number | undefined): number {
  if (v === undefined || Number.isNaN(v)) return 1;
  return Math.max(0, Math.min(2, Math.trunc(v)));
}

function isAlnum(ch: string): boolean {
  return ch.length > 0 && /[\p{L}\p{N}]/u.test(ch);
}

/** A small multilingual stop-word set for the token-overlap rank (DE + EN function words). */
const STOP_WORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'was', 'are', 'has', 'have', 'not',
  'der', 'die', 'das', 'und', 'ist', 'ein', 'eine', 'den', 'dem', 'des', 'mit', 'für', 'von',
  'auf', 'ich', 'sie', 'wir', 'nicht', 'auch', 'aber', 'wie', 'was',
]);
