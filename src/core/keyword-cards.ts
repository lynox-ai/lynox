/**
 * Keyword cards: the list of search terms a shop chat proposes, the owner's decision over it, and
 * the one use of that decision.
 *
 * A card is its own row in engine.db, never an approval entry: the approval store is built for
 * mails, keeps hashed tombstones that would outlive an erasure, and refuses a second equal entry.
 * Here the same list a week later is a new card; nothing is deduplicated across cards and nothing
 * is kept once a card is erased.
 *
 * What a card holds of the shop is only what the catalog match (`shop-catalog-terms.ts`) lets
 * across: each accepted term's catalog form, the inputs that had none, whether the read was cut
 * short and whether nothing public was found. It is stamped with the store connections of the chat
 * that proposed it, and erased with them (`keywordCardsSink`).
 *
 * The life of a card: `proposed` (the owner may add typed terms) → `decided` (the owner chose a
 * subset; the checksum covers it) → `consumed` (one run sent it). Each step is a compare-and-set,
 * so a second click, a second run, a spawned child or a workflow step of the same chat finds the
 * card already moved on and is refused.
 *
 * A decision may carry a fan-out (`KeywordFanout`): the owner also chooses which expansion endpoint
 * the run asks round after round, how many rounds, how many terms per round, a cost cap and how the
 * next round's terms are picked. The checksum then binds that choice too. Once the card is used,
 * only the run that used it records what each round sent and which new terms came back as
 * candidates; both are shown to the owner on the card and never to the model, and both go with the
 * card when it is erased.
 */
import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ContainedSinkCtx, ContainedTxSink } from './contained-sinks.js';
import { normalizeStamp, readStamp, type Stamp } from './containment.js';
import { DATAFORSEO_ENDPOINTS, isDataForSeoEndpointId, maxDataForSeoTaskUsd, type DataForSeoEndpointId } from './dataforseo-endpoints.js';
import {
  buildCatalogForm, CATALOG_TERMS_MAX, compareCatalogForms, normalizeCatalogText, sendableCatalogForm,
  type AcceptedTerm, type CatalogMatch,
} from './shop-catalog-terms.js';

export type KeywordCardState = 'proposed' | 'decided' | 'consumed';

/** How many keyword cards one chat holds at most, in any state. A card removed with its store
 *  connection frees its place. */
export const KEYWORD_CARDS_PER_CHAT_MAX = 20;

/** Where the decided terms go: one endpoint of the fixed list, with the owner's location and language. */
export interface KeywordCardParams {
  readonly endpoint: DataForSeoEndpointId;
  readonly locationCode: number;
  readonly languageCode: string;
}

/**
 * The endpoints a fan-out may ask: the expansion endpoints of the fixed list, which take search
 * terms and answer with further terms. Search volume and the SERP answer with numbers about the
 * terms sent, so they have nothing to fan out from.
 */
export const KEYWORD_FANOUT_ENDPOINTS = ['related_keywords', 'keyword_suggestions', 'keyword_ideas'] as const satisfies readonly DataForSeoEndpointId[];
export type KeywordFanoutEndpoint = (typeof KEYWORD_FANOUT_ENDPOINTS)[number];

/** How the terms of the next round are picked: the most searched first, or a word of a decided term. */
export const KEYWORD_FANOUT_RULES = ['top_volume', 'word_match'] as const;
export type KeywordFanoutRule = (typeof KEYWORD_FANOUT_RULES)[number];

/** The most rounds one fan-out runs. */
export const KEYWORD_FANOUT_ROUNDS_MAX = 3;

/**
 * The fan-out the owner decided with a card. Named `rounds`, not `depth`: the expansion endpoints
 * take a `depth` of their own, which the engine fixes and never takes from here.
 */
export interface KeywordFanout {
  readonly endpoint: KeywordFanoutEndpoint;
  /** Rounds, 1 to {@link KEYWORD_FANOUT_ROUNDS_MAX}. */
  readonly rounds: number;
  /** Terms sent per round at most, 1 to {@link CATALOG_TERMS_MAX}. */
  readonly perRound: number;
  /** The cost cap in US cents, 1 to {@link fanoutCeilingCents} of the three fields above. */
  readonly capCents: number;
  readonly rule: KeywordFanoutRule;
}

/** One round a run sent: the endpoint, the catalog forms it sent and the most it could cost (from the price table). */
export interface KeywordFanoutRound {
  readonly endpoint: KeywordFanoutEndpoint;
  readonly sent: readonly string[];
  readonly maxUsd: number;
}

export interface KeywordCard {
  readonly id: string;
  readonly threadId: string;
  readonly stamp: Stamp | 'unreadable';
  readonly state: KeywordCardState;
  /** Bumped by every change; a write names the version it saw. */
  readonly version: number;
  /** Unique by catalog form, in the canonical order ({@link compareCatalogForms}). */
  readonly accepted: readonly AcceptedTerm[];
  readonly notInCatalog: readonly string[];
  /** Products read when the read hit its cap, else null. */
  readonly truncatedProducts: number | null;
  readonly nothingPublic: boolean;
  /** The chosen catalog forms in canonical order, once decided. */
  readonly decided: readonly string[] | null;
  readonly params: KeywordCardParams | null;
  readonly checksum: string | null;
  readonly createdAt: string;
  readonly decidedAt: string | null;
  readonly consumedAt: string | null;
  readonly consumedBy: string | null;
  /** The fan-out decided with the card, or null: a card without one is used as before. */
  readonly fanout: KeywordFanout | null;
  /** The rounds the run that used the card sent, in order. Empty until one is recorded. */
  readonly sentRounds: readonly KeywordFanoutRound[];
  /** New catalog forms the rounds brought back, for the owner to look at; a later round of the same run may send them. */
  readonly candidates: readonly string[];
}

/** Why a step on a card was refused. The route and the consumer word these; nothing here is shown as is. */
export type KeywordCardRefusal =
  /** No card of that id. */
  | 'not_found'
  /** The card is not in the state the step needs, or another write changed it first. */
  | 'stale'
  /** The selection is empty, or names a form the card did not accept. */
  | 'not_accepted'
  /** No location and language are set for keyword searches. */
  | 'settings_missing'
  /** The location or language set now is not the one the owner was shown when deciding. */
  | 'settings_changed'
  /** The checksum does not match the decision. */
  | 'checksum'
  /** Nobody who could have approved is watching the run. */
  | 'owner_absent'
  /** More terms than one card takes. */
  | 'too_many'
  /** The fan-out is outside its bounds, the card has none, or a round does not fit it. */
  | 'fanout_invalid';

export type KeywordCardResult =
  | { readonly ok: true; readonly card: KeywordCard }
  | { readonly ok: false; readonly refusal: KeywordCardRefusal };

/**
 * What one check of typed terms added. Each term counts once per call, by catalog form for a found
 * term and by the catalog match's normal form for a miss.
 */
export interface TypedAdded {
  /** Catalog forms new on the card. */
  readonly found: number;
  /** Terms new on the not-in-catalog list. */
  readonly missing: number;
  /** Found terms whose catalog form the card had already. */
  readonly alreadyFound: number;
  /** Misses the card listed already. */
  readonly alreadyMissing: number;
  /** New misses not listed, because the not-in-catalog list was full. */
  readonly dropped: number;
}

/** What {@link KeywordCardStore.addTyped} answers: the card and what the call added to it. */
export type TypedAddResult =
  | { readonly ok: true; readonly card: KeywordCard; readonly added: TypedAdded }
  | { readonly ok: false; readonly refusal: KeywordCardRefusal };

/** The owner's settings a decision binds; absent until they are set. */
export interface KeywordCardSettings {
  params(): KeywordCardParams | null;
}

/** The location and language the owner was shown when deciding; null when the decision named none. */
export interface KeywordSettingsShown {
  readonly locationCode: number;
  readonly languageCode: string;
}

interface CardRow {
  id: string;
  thread_id: string;
  stamp_json: string;
  state: KeywordCardState;
  version: number;
  accepted_json: string;
  not_in_catalog_json: string;
  truncated_products: number | null;
  nothing_public: number;
  decided_json: string | null;
  params_json: string | null;
  checksum: string | null;
  created_at: string;
  decided_at: string | null;
  consumed_at: string | null;
  consumed_by: string | null;
  fanout_json: string | null;
  rounds_json: string | null;
  candidates_json: string | null;
}

/**
 * How many tasks one round of `endpoint` with `perRound` terms takes: one per term where the
 * endpoint takes one term per task, else as many lists as the terms fill.
 */
function tasksPerRound(endpoint: KeywordFanoutEndpoint, perRound: number): number {
  const seed = DATAFORSEO_ENDPOINTS[endpoint].seed;
  return seed.kind === 'single' ? perRound : Math.ceil(perRound / seed.maxTerms);
}

/**
 * The highest cost cap, in whole US cents, a fan-out of `rounds` rounds of `perRound` terms on
 * `endpoint` may carry: the worst case the fixed price table allows, rounded up to a cent. A cap
 * above it would promise the owner a limit the run can never reach, so it is refused.
 *
 * The product is first rounded to a millionth of a cent: the prices are decimal fractions that
 * binary floats do not hold exactly, and without that step a sum that is exactly a whole number of
 * cents can come out a hair above it and be rounded up to the next cent.
 */
export function fanoutCeilingCents(endpoint: KeywordFanoutEndpoint, rounds: number, perRound: number): number {
  const usd = rounds * tasksPerRound(endpoint, perRound) * maxDataForSeoTaskUsd(endpoint, []);
  return Math.ceil(usdCents(usd));
}

/** US dollars as cents, rounded to a millionth of a cent to drop the binary float noise. */
function usdCents(usd: number): number {
  return Math.round(usd * 100 * 1e6) / 1e6;
}

/** The most one round of `sent` on `endpoint` can cost, from the fixed price table. */
function roundMaxUsd(endpoint: KeywordFanoutEndpoint, sent: readonly string[]): number {
  return tasksPerRound(endpoint, sent.length) * maxDataForSeoTaskUsd(endpoint, sent);
}

/**
 * The most one round of `sent` on `endpoint` can cost, in US cents, counted the way
 * {@link KeywordCardStore.recordRound} counts it against the cap. A run asks this before it records
 * and sends a round, so a round the cap does not hold is not sent.
 */
export function fanoutRoundCents(endpoint: KeywordFanoutEndpoint, sent: readonly string[]): number {
  return usdCents(roundMaxUsd(endpoint, sent));
}

/** What the rounds a card holds can cost together at most, in US cents, counted as {@link fanoutRoundCents}. */
export function fanoutSpentCents(rounds: readonly KeywordFanoutRound[]): number {
  return rounds.reduce((sum, r) => sum + usdCents(r.maxUsd), 0);
}

function isFanoutEndpoint(v: unknown): v is KeywordFanoutEndpoint {
  return typeof v === 'string' && (KEYWORD_FANOUT_ENDPOINTS as readonly string[]).includes(v);
}

function isFanoutRule(v: unknown): v is KeywordFanoutRule {
  return typeof v === 'string' && (KEYWORD_FANOUT_RULES as readonly string[]).includes(v);
}

const isWhole = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

/**
 * `value` as a fan-out within its bounds, copied to exactly its five fields, or null. The store
 * decides on this alone: the route only checks the shape, so any other caller is held to the same.
 */
export function keywordFanoutOf(value: unknown): KeywordFanout | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { endpoint, rounds, perRound, capCents, rule } = value as Record<string, unknown>;
  if (!isFanoutEndpoint(endpoint) || !isFanoutRule(rule)) return null;
  if (!isWhole(rounds) || rounds < 1 || rounds > KEYWORD_FANOUT_ROUNDS_MAX) return null;
  if (!isWhole(perRound) || perRound < 1 || perRound > CATALOG_TERMS_MAX) return null;
  if (!isWhole(capCents) || capCents < 1 || capCents > fanoutCeilingCents(endpoint, rounds, perRound)) return null;
  return { endpoint, rounds, perRound, capCents, rule };
}

/** A catalog form as the catalog match builds it and as a request may carry it. */
function isBuiltForm(f: unknown): f is string {
  return typeof f === 'string' && sendableCatalogForm(f) && buildCatalogForm(f) === f;
}

/**
 * The checksum of a decision: sha256 over a canonical serialization of the endpoint, the location,
 * the language and the chosen catalog forms in canonical order. The forms are hashed exactly as
 * stored, shown and sent, so a consumer that rebuilds the list from anything else misses it.
 *
 * Without a fan-out the serialization is the first version's, byte for byte, so a card decided
 * before fan-outs existed still checks. With one, a second tag and the fan-out's five fields join
 * it; the tag differs so no decision with a fan-out can hash like one without.
 */
export function keywordCardChecksum(params: KeywordCardParams, forms: readonly string[], fanout: KeywordFanout | null = null): string {
  const canonical = fanout === null
    ? JSON.stringify(['keyword-card-v1', params.endpoint, params.locationCode, params.languageCode, [...forms]])
    : JSON.stringify(['keyword-card-v2', params.endpoint, params.locationCode, params.languageCode, [...forms],
      [fanout.endpoint, fanout.rounds, fanout.perRound, fanout.capCents, fanout.rule]]);
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Accepted terms unique by catalog form (the first input of a form is kept, for the card only) and
 * in canonical order. Throws when a form is not one the catalog match builds: the matcher is the
 * only producer, so another form is a programming error, and storing it would send it.
 */
function canonicalAccepted(terms: readonly AcceptedTerm[]): AcceptedTerm[] {
  const byForm = new Map<string, AcceptedTerm>();
  for (const t of terms) {
    // Built forms are fixed points of the build: a form the build would change (a fullwidth letter,
    // an upper-case one) was not built, whatever else it passes.
    const form = t.catalogForm;
    if (typeof form !== 'string' || !sendableCatalogForm(form) || buildCatalogForm(form) !== form) throw new Error('a keyword card takes only catalog forms the catalog match built');
    if (!byForm.has(t.catalogForm)) byForm.set(t.catalogForm, { input: String(t.input), catalogForm: t.catalogForm });
  }
  return [...byForm.values()].sort((a, b) => compareCatalogForms(a.catalogForm, b.catalogForm));
}

/**
 * What makes two terms not in the catalog the same: the catalog match's normal form of a term, so
 * "Kerze", "kerze" and "KERZE " count once. A term with no letter or digit has an empty normal form
 * and is kept apart by its own text, trimmed.
 */
function notInCatalogKey(term: string): string {
  const norm = normalizeCatalogText(term, 'term');
  return norm === '' ? `\u0000${term.trim()}` : norm;
}

function readParams(json: string | null): KeywordCardParams | null {
  if (json === null) return null;
  const v = parseJson(json);
  if (typeof v !== 'object' || v === null) return null;
  const { endpoint, locationCode, languageCode } = v as Record<string, unknown>;
  if (typeof endpoint !== 'string' || !isDataForSeoEndpointId(endpoint) || typeof locationCode !== 'number' || typeof languageCode !== 'string') return null;
  return { endpoint, locationCode, languageCode };
}

/**
 * The stored fan-out: null when there is none, `undefined` when the column holds something that is
 * not a fan-out's shape. Only the shape is read back, not today's bounds: the bounds were checked
 * once, at the decision, and the checksum binds the values, so a later change of the price table or
 * of the most rounds does not hide or break a fan-out that was valid when the owner decided it.
 */
function readFanout(json: string | null): KeywordFanout | null | undefined {
  if (json === null) return null;
  const v = parseJson(json);
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  const { endpoint, rounds, perRound, capCents, rule } = v as Record<string, unknown>;
  if (!isFanoutEndpoint(endpoint) || !isFanoutRule(rule) || !isWhole(rounds) || !isWhole(perRound) || !isWhole(capCents)) return undefined;
  return { endpoint, rounds, perRound, capCents, rule };
}

/** The stored rounds, or `null` when the column is damaged. */
function readRounds(json: string | null): KeywordFanoutRound[] | null {
  if (json === null) return [];
  const v = parseJson(json);
  if (!Array.isArray(v)) return null;
  const out: KeywordFanoutRound[] = [];
  for (const r of v as unknown[]) {
    if (typeof r !== 'object' || r === null) return null;
    const { endpoint, sent, maxUsd } = r as Record<string, unknown>;
    if (!isFanoutEndpoint(endpoint) || !Array.isArray(sent) || !sent.every((x): x is string => typeof x === 'string') || typeof maxUsd !== 'number') return null;
    out.push({ endpoint, sent, maxUsd });
  }
  return out;
}

/** A JSON column as stored, or `undefined` when it cannot be read. */
function parseJson(json: string): unknown {
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return undefined;
  }
}

/** A stored list of strings, or `null` when the column is damaged. */
function readStrings(json: string): string[] | null {
  const v = parseJson(json);
  return Array.isArray(v) && v.every((x): x is string => typeof x === 'string') ? v : null;
}

/** The stored accepted terms, or `null` when the column is damaged. */
function readAccepted(json: string): AcceptedTerm[] | null {
  const v = parseJson(json);
  if (!Array.isArray(v)) return null;
  const out: AcceptedTerm[] = [];
  for (const t of v as unknown[]) {
    if (typeof t !== 'object' || t === null) return null;
    const { input, catalogForm } = t as Record<string, unknown>;
    if (typeof input !== 'string' || typeof catalogForm !== 'string') return null;
    out.push({ input, catalogForm });
  }
  return out;
}

function readStampJson(json: string): Stamp | 'unreadable' {
  try {
    return readStamp(JSON.parse(json));
  } catch {
    return 'unreadable';
  }
}

/**
 * A stored card, or `null` when one of its lists cannot be read: such a card is shown and used as
 * one that is not there, and the chat's other cards stay readable.
 */
function cardOf(row: CardRow): KeywordCard | null {
  const accepted = readAccepted(row.accepted_json);
  const notInCatalog = readStrings(row.not_in_catalog_json);
  const decided = row.decided_json === null ? null : readStrings(row.decided_json);
  const sentRounds = readRounds(row.rounds_json);
  const candidates = row.candidates_json === null ? [] : readStrings(row.candidates_json);
  const fanout = readFanout(row.fanout_json);
  // A card whose fan-out, rounds or candidates cannot be read is shown and used as one that is not
  // there, like a card with a damaged list: read as "no fan-out", a damaged fan-out on a card
  // decided without one would leave it usable as a plain card, and a damaged record of the rounds
  // would show the owner only part of what was sent.
  if (accepted === null || notInCatalog === null || (row.decided_json !== null && decided === null)
    || sentRounds === null || candidates === null || fanout === undefined) return null;
  return {
    id: row.id,
    threadId: row.thread_id,
    stamp: readStampJson(row.stamp_json),
    state: row.state,
    version: row.version,
    accepted,
    notInCatalog,
    truncatedProducts: row.truncated_products,
    nothingPublic: row.nothing_public === 1,
    decided,
    params: readParams(row.params_json),
    checksum: row.checksum,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    consumedAt: row.consumed_at,
    consumedBy: row.consumed_by,
    fanout,
    sentRounds,
    candidates,
  };
}

export class KeywordCardStore {
  constructor(private readonly db: Database.Database, private readonly now: () => Date = () => new Date()) {}

  private row(id: string): CardRow | undefined {
    return this.db.prepare('SELECT * FROM keyword_cards WHERE id = ?').get(id) as CardRow | undefined;
  }

  get(id: string): KeywordCard | null {
    const row = this.row(id);
    return row === undefined ? null : cardOf(row);
  }

  /** The cards of one chat, oldest first. */
  listForThread(threadId: string): KeywordCard[] {
    return (this.db.prepare('SELECT * FROM keyword_cards WHERE thread_id = ? ORDER BY created_at, id').all(threadId) as CardRow[]).map(cardOf).filter((c): c is KeywordCard => c !== null);
  }

  /** How many cards one chat holds: in any state, or with `state` given, in that state alone. */
  countForThread(threadId: string, state?: KeywordCardState): number {
    if (state === undefined) return (this.db.prepare('SELECT COUNT(*) AS n FROM keyword_cards WHERE thread_id = ?').get(threadId) as { n: number }).n;
    return (this.db.prepare('SELECT COUNT(*) AS n FROM keyword_cards WHERE thread_id = ? AND state = ?').get(threadId, state) as { n: number }).n;
  }

  /**
   * Stores a proposal: the match the catalog read produced for the model's terms, stamped with the
   * chat's connections. Always a new card. Refused with `too_many` when the match accepted more
   * than {@link CATALOG_TERMS_MAX} forms.
   */
  propose(threadId: string, stamp: Stamp, match: CatalogMatch): KeywordCardResult {
    const accepted = canonicalAccepted(match.accepted);
    if (accepted.length > CATALOG_TERMS_MAX) return { ok: false, refusal: 'too_many' };
    const id = randomUUID();
    this.db.prepare(`INSERT INTO keyword_cards
      (id, thread_id, stamp_json, state, version, accepted_json, not_in_catalog_json, truncated_products, nothing_public, created_at)
      VALUES (?, ?, ?, 'proposed', 0, ?, ?, ?, ?, ?)`).run(
      id, threadId, JSON.stringify(normalizeStamp(stamp)), JSON.stringify(accepted),
      JSON.stringify(match.notInCatalog.map(String)), match.truncated?.productsRead ?? null,
      match.nothingPublic ? 1 : 0, this.now().toISOString(),
    );
    return { ok: true, card: this.get(id)! };
  }

  /**
   * Adds what the owner typed, once matched against the catalog the same way: accepted forms join
   * the card's (unique by form, canonical order); more than {@link CATALOG_TERMS_MAX} accepted forms
   * is refused with `too_many`. A term not in the catalog is listed once: one the card already
   * lists, in any spelling the catalog match reads as the same, is not listed again, and one that
   * is accepted now leaves the list. The list keeps at most {@link CATALOG_TERMS_MAX} terms; further
   * misses are not listed, and the found terms are added all the same. `added` counts what this call
   * added, and what the card held already ({@link TypedAdded}). Only while the card is `proposed`
   * and still at `version`.
   */
  addTyped(id: string, version: number, match: CatalogMatch): TypedAddResult {
    const card = this.get(id);
    if (card === null) return { ok: false, refusal: 'not_found' };
    if (card.state !== 'proposed' || card.version !== version) return { ok: false, refusal: 'stale' };
    const accepted = canonicalAccepted([...card.accepted, ...match.accepted]);
    if (accepted.length > CATALOG_TERMS_MAX) return { ok: false, refusal: 'too_many' };
    // Every input and form found, before the dedup by form drops a second input of a form: a miss
    // listed under that input's spelling leaves the list too.
    const found = new Set([...card.accepted, ...match.accepted].flatMap((t) => [notInCatalogKey(String(t.input)), notInCatalogKey(t.catalogForm)]));
    const hadForms = new Set(card.accepted.map((t) => t.catalogForm));
    const hadMisses = new Set(card.notInCatalog.map(notInCatalogKey));
    const alreadyFound = new Set(match.accepted.map((t) => t.catalogForm).filter((f) => hadForms.has(f))).size;
    const alreadyMissing = new Set(match.notInCatalog.map((t) => notInCatalogKey(String(t))).filter((k) => hadMisses.has(k) && !found.has(k))).size;
    const notInCatalog = card.notInCatalog.filter((t) => !found.has(notInCatalogKey(t)));
    const listed = new Set(notInCatalog.map(notInCatalogKey));
    let missing = 0;
    const dropped = new Set<string>();
    for (const raw of match.notInCatalog) {
      const term = String(raw);
      const key = notInCatalogKey(term);
      if (listed.has(key) || found.has(key)) continue;
      // The list is full: the miss is counted, not listed.
      if (notInCatalog.length >= CATALOG_TERMS_MAX) { dropped.add(key); continue; }
      listed.add(key);
      notInCatalog.push(term);
      missing += 1;
    }
    const changes = this.db.prepare(`UPDATE keyword_cards SET accepted_json = ?, not_in_catalog_json = ?, version = version + 1
      WHERE id = ? AND state = 'proposed' AND version = ?`).run(JSON.stringify(accepted), JSON.stringify(notInCatalog), id, version).changes;
    if (changes !== 1) return { ok: false, refusal: 'stale' };
    return { ok: true, card: this.get(id)!, added: { found: accepted.length - card.accepted.length, missing, alreadyFound, alreadyMissing, dropped: dropped.size } };
  }

  /**
   * The owner's decision: `selected` names catalog forms of the card's accepted terms, at least one.
   * The engine sorts them canonically and checksums them with the settings' endpoint, location and
   * language; without settings the decision is refused. `shown` is the location and language the
   * owner saw: a decision binds only what was shown, so one that named none, or other values than
   * are set now, is refused. The settings are read once, so what is compared is what is bound.
   * Only while `proposed` and at `version`.
   *
   * `fanout`, when given, is the fan-out the owner was shown with the card; it is refused with
   * `fanout_invalid` outside its bounds, and otherwise stored and bound by the checksum. Without it
   * the decision is stored and checksummed exactly as before fan-outs existed.
   */
  decide(id: string, version: number, selected: readonly string[], settings: KeywordCardSettings | null, shown: KeywordSettingsShown | null, fanout: KeywordFanout | null = null): KeywordCardResult {
    const card = this.get(id);
    if (card === null) return { ok: false, refusal: 'not_found' };
    if (card.state !== 'proposed' || card.version !== version) return { ok: false, refusal: 'stale' };
    const accepted = new Set(card.accepted.map((t) => t.catalogForm));
    const chosen = [...new Set(selected)];
    if (chosen.length === 0 || chosen.some((f) => typeof f !== 'string' || !accepted.has(f))) return { ok: false, refusal: 'not_accepted' };
    // Copied to its five fields, so what is stored is exactly what is checksummed.
    const fan = fanout === null ? null : keywordFanoutOf(fanout);
    if (fanout !== null && fan === null) return { ok: false, refusal: 'fanout_invalid' };
    const params = settings?.params() ?? null;
    if (params === null) return { ok: false, refusal: 'settings_missing' };
    if (shown === null || shown.locationCode !== params.locationCode || shown.languageCode !== params.languageCode) return { ok: false, refusal: 'settings_changed' };
    chosen.sort(compareCatalogForms);
    const checksum = keywordCardChecksum(params, chosen, fan);
    const changes = this.db.prepare(`UPDATE keyword_cards SET state = 'decided', decided_json = ?, params_json = ?, fanout_json = ?, checksum = ?, decided_at = ?, version = version + 1
      WHERE id = ? AND state = 'proposed' AND version = ?`).run(
      JSON.stringify(chosen), JSON.stringify({ endpoint: params.endpoint, locationCode: params.locationCode, languageCode: params.languageCode }),
      fan === null ? null : JSON.stringify(fan), checksum, this.now().toISOString(), id, version,
    ).changes;
    if (changes !== 1) return { ok: false, refusal: 'stale' };
    return { ok: true, card: this.get(id)! };
  }

  /**
   * Uses a decision once: `decided` → `consumed`, only with the decision's checksum and only while
   * someone who could have approved is watching (`ownerPresent`, which the caller derives from the
   * run's own prompt channel and principal). A second call, from any run, is refused. The store
   * does not ask who calls, so a spawned child or a workflow step of the chat is held to the same.
   */
  consume(id: string, checksum: string, runId: string, ownerPresent: boolean): KeywordCardResult {
    if (!ownerPresent) return { ok: false, refusal: 'owner_absent' };
    const card = this.get(id);
    if (card === null) return { ok: false, refusal: 'not_found' };
    if (card.state !== 'decided') return { ok: false, refusal: 'stale' };
    if (card.checksum !== checksum) return { ok: false, refusal: 'checksum' };
    // The use goes out with what the card holds, so that must still be what the checksum binds: a
    // decision whose settings or terms no longer read back to it is not used.
    // The fan-out is read back the same way: one changed or damaged after the decision no longer
    // hashes to the checksum, and a removed one falls back to the first version's serialization.
    if (card.params === null || card.decided === null || keywordCardChecksum(card.params, card.decided, card.fanout) !== card.checksum) return { ok: false, refusal: 'checksum' };
    // `version` binds the whole row that was checked: every write of a card raises it (propose
    // starts it at 0; addTyped, decide and consume each add one). A row changed in between, by any
    // connection, is not used; and what comes back is the row that was checked, not a new read.
    const consumedAt = this.now().toISOString();
    const changes = this.db.prepare(`UPDATE keyword_cards SET state = 'consumed', consumed_at = ?, consumed_by = ?, version = version + 1
      WHERE id = ? AND state = 'decided' AND checksum = ? AND version = ?`).run(consumedAt, runId, id, checksum, card.version).changes;
    if (changes !== 1) return { ok: false, refusal: 'stale' };
    return { ok: true, card: { ...card, state: 'consumed', version: card.version + 1, consumedAt, consumedBy: runId } };
  }

  /**
   * The card as the run that used it may write to it: consumed, by `runId`, with a fan-out. Any
   * other run, and a card not yet used, is refused as `stale`; a card without a fan-out has no
   * rounds to record and is refused as `fanout_invalid`. What the card holds must still be what the
   * owner's checksum binds, as at the use itself; otherwise it is refused as `checksum`.
   */
  private usedBy(id: string, runId: string): { ok: true; card: KeywordCard & { fanout: KeywordFanout } } | { ok: false; refusal: KeywordCardRefusal } {
    const card = this.get(id);
    if (card === null) return { ok: false, refusal: 'not_found' };
    if (card.state !== 'consumed' || card.consumedBy !== runId) return { ok: false, refusal: 'stale' };
    if (card.fanout === null) return { ok: false, refusal: 'fanout_invalid' };
    if (card.params === null || card.decided === null || keywordCardChecksum(card.params, card.decided, card.fanout) !== card.checksum) return { ok: false, refusal: 'checksum' };
    return { ok: true, card: card as KeywordCard & { fanout: KeywordFanout } };
  }

  /**
   * Records one round the run sent, so the owner can see every term that went out. Only by the
   * run that used the card, and only a round that fits the decided fan-out: its endpoint, at most
   * its number of rounds, between one term and its terms per round, no form twice, and each form a
   * decided one or a candidate this card already holds. The first round sends decided forms only,
   * since no round has brought a candidate back yet. The round's worst case is computed here
   * from the price table, not taken from the caller, and the round is refused when it would carry
   * the rounds' total past the cap. The run checks the same before it sends; this is the second
   * line, so that what the card records can never show more than the owner allowed.
   */
  recordRound(id: string, runId: string, round: Pick<KeywordFanoutRound, 'endpoint' | 'sent'>): KeywordCardResult {
    const used = this.usedBy(id, runId);
    if (!used.ok) return used;
    const { card } = used;
    const { fanout } = card;
    const sent = Array.isArray(round.sent) ? [...round.sent] : [];
    const known = new Set<string>([...(card.decided ?? []), ...(card.sentRounds.length === 0 ? [] : card.candidates)]);
    if (round.endpoint !== fanout.endpoint || card.sentRounds.length >= fanout.rounds
      || sent.length === 0 || sent.length > fanout.perRound || new Set(sent).size !== sent.length
      || !sent.every((f) => isBuiltForm(f) && known.has(f))) {
      return { ok: false, refusal: 'fanout_invalid' };
    }
    const maxUsd = roundMaxUsd(fanout.endpoint, sent);
    const totalCents = [...card.sentRounds.map((r) => r.maxUsd), maxUsd].reduce((sum, usd) => sum + usdCents(usd), 0);
    if (totalCents > fanout.capCents) return { ok: false, refusal: 'fanout_invalid' };
    const sentRounds = [...card.sentRounds, { endpoint: fanout.endpoint, sent, maxUsd }];
    return this.writeUsed(card, runId, 'rounds_json', JSON.stringify(sentRounds));
  }

  /**
   * Adds catalog forms a round brought back as candidates for the owner. Only by the run that used
   * the card, and only once it has recorded a round: before that, nothing has come back, and a
   * candidate added then could go out in the first round without the owner's decision. A form is taken only if it is one the catalog match would build and a request may
   * carry, is not one of the decided forms and is not a candidate already; the card holds at most
   * {@link CATALOG_TERMS_MAX} candidates, the first ones offered, since a card cannot take more
   * terms than that later anyway. Forms that are not taken are dropped without a refusal.
   */
  addCandidates(id: string, runId: string, forms: readonly string[]): KeywordCardResult {
    const used = this.usedBy(id, runId);
    if (!used.ok) return used;
    const { card } = used;
    if (card.sentRounds.length === 0) return { ok: false, refusal: 'fanout_invalid' };
    const seen = new Set<string>([...(card.decided ?? []), ...card.candidates]);
    const candidates = [...card.candidates];
    for (const f of forms) {
      if (candidates.length >= CATALOG_TERMS_MAX) break;
      if (!isBuiltForm(f) || seen.has(f)) continue;
      seen.add(f);
      candidates.push(f);
    }
    if (candidates.length === card.candidates.length) return { ok: true, card };
    return this.writeUsed(card, runId, 'candidates_json', JSON.stringify(candidates));
  }

  /** Writes one of the run's columns, only if the card is still the row that was checked. */
  private writeUsed(card: KeywordCard, runId: string, column: 'rounds_json' | 'candidates_json', json: string): KeywordCardResult {
    const changes = this.db.prepare(`UPDATE keyword_cards SET ${column} = ?, version = version + 1
      WHERE id = ? AND state = 'consumed' AND consumed_by = ? AND version = ?`).run(json, card.id, runId, card.version).changes;
    if (changes !== 1) return { ok: false, refusal: 'stale' };
    const after = this.get(card.id);
    return after === null ? { ok: false, refusal: 'not_found' } : { ok: true, card: after };
  }
}

/** The name of the sink, in the erasure's record. */
export const KEYWORD_CARDS_SINK = 'keyword-cards';

/** How many ids one `IN (…)` takes. */
const CHUNK = 500;

/**
 * Erases cards. A store connection's erasure takes every card whose stamp names the connection
 * (at any host it was held at), every card whose stamp cannot be read, and every card of a chat
 * among the erased ones. A user's delete of one chat (`connectionId` null) takes that chat's cards.
 */
export const keywordCardsSink: ContainedTxSink = {
  name: KEYWORD_CARDS_SINK,
  reads: ['threads'],
  target: { kind: 'tx', db: 'engine' },
  erase(ctx: ContainedSinkCtx, tx: Database.Database): number {
    const ids = new Set<string>();
    const threads = ctx.containerIds.threads;
    for (let i = 0; i < threads.length; i += CHUNK) {
      const part = threads.slice(i, i + CHUNK);
      for (const r of tx.prepare(`SELECT id FROM keyword_cards WHERE thread_id IN (${part.map(() => '?').join(',')})`).all(...part) as Array<{ id: string }>) ids.add(r.id);
    }
    if (ctx.connectionId !== null) {
      for (const r of tx.prepare('SELECT id, stamp_json FROM keyword_cards').all() as Array<{ id: string; stamp_json: string }>) {
        const stamp = readStampJson(r.stamp_json);
        if (stamp === 'unreadable' || stamp.some((c) => c.kind === ctx.kind && c.connectionId === ctx.connectionId)) ids.add(r.id);
      }
    }
    const all = [...ids];
    let n = 0;
    for (let i = 0; i < all.length; i += CHUNK) {
      const part = all.slice(i, i + CHUNK);
      n += tx.prepare(`DELETE FROM keyword_cards WHERE id IN (${part.map(() => '?').join(',')})`).run(...part).changes;
    }
    return n;
  },
};
