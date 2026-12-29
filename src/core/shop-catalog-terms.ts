import { setTimeout as delay } from 'node:timers/promises';
import type { CapabilityContract } from '../types/capability-contract.js';
import { withShopifyCatalogRead } from '../tools/permission-guard.js';
import type { ExternalClient, ExternalRead } from './bulk-external.js';
import { STAMP_HOST_UNKNOWN, type Stamp, type StoreConnection } from './containment.js';
import { productGidNumber, shopifyGraphqlEndpoint } from './shopify-graphql.js';

/**
 * Catalog terms: read the one shop of a contained chat with a fixed document and match proposed
 * terms against it. Nothing here stores anything; the card store owns the card, its stamp, the
 * checksum and the decision. Across this boundary go only the terms as they came in and the one
 * catalog form each accepted term is sent as, never product ids, titles, field names or the rest
 * of the catalog.
 */

/** One accepted term: the input as it came, and the one form that goes out. */
export interface AcceptedTerm {
  /** The model's or the owner's spelling, for display on the card only; never sent. */
  readonly input: string;
  /**
   * Built from the catalog ({@link buildCatalogForm}) out of the span the rule matched: the whole
   * field value, the stretch of one title from the first to the last matched word, or two such
   * parts joined by one space. Shown, checksummed and sent as it is. Unique per normalized form
   * within one call. Lower-case words of letters and digits with one space or one hyphen between
   * them, never empty, at most {@link CATALOG_FORM_MAX} code units and
   * {@link CATALOG_FORM_MAX_WORDS} words.
   */
  readonly catalogForm: string;
}

export interface CatalogMatch {
  /** In input order; the card store dedupes by catalogForm and sorts with compareCatalogForms. */
  readonly accepted: readonly AcceptedTerm[];
  /** Inputs without a catalog form, shown as "not in the catalog read"; never selectable. */
  readonly notInCatalog: readonly string[];
  /** Set when the read hit its page cap: "catalog cut short, the first N products checked". */
  readonly truncated: { readonly productsRead: number } | null;
  /**
   * True when the read found no product that is active, no gift card and visible in the Online
   * Store: the shop has no Online Store, its storefront is behind a password, or nothing is
   * published there. The card says so in one sentence; every input is then in notInCatalog.
   */
  readonly nothingPublic: boolean;
}

export type CatalogRefusal =
  /** The chat is contained for no connection or for more than one. */
  | 'not_one_connection'
  /** The chat carries the placeholder host, not a recorded one. */
  | 'host_unknown'
  /** The store answered 401 or 403, or the connection needs to be made again. */
  | 'connection_refused'
  /**
   * The connection holds scopes beyond those a chat may read through, or records none, so the
   * funnel attached nothing (`containedStoreScopesAllowed`). Connecting again alone does not help:
   * the store's app decides what a new token holds. Named by the read of `catalog-read.ts`, which
   * sees the funnel's cause; the matcher alone says `connection_refused`.
   */
  | 'connection_scopes'
  /** The connection is being erased; nothing was sent. */
  | 'connection_erasing'
  /** The instance is self-hosted, where lynox reaches no Shopify store; nothing was sent. */
  | 'store_unavailable'
  /** A store error, an unreadable answer, a missing field, or a 429 after waiting. */
  | 'read_failed'
  /** The read's own time limit ran out. */
  | 'timeout'
  /** The caller's signal aborted the read. */
  | 'aborted';

/** The scopes beyond the list a refused connection holds, as `scopesBeyondContained` names them; null when it records none. */
export type CatalogScopesBeyond = { readonly named: readonly string[]; readonly others: boolean } | null;

/**
 * `partly`: a later page was refused, after at least one page of the catalog was read, so a text
 * may not say that nothing was read. A page counts as refused for any refusal its read returns,
 * also one the store never saw (a refused attach, a failed request). Absent when the first page was
 * refused, and on the ends that come between pages or around them (a throttle, `timeout`, `aborted`).
 */
export type CatalogMatchResult =
  | { readonly ok: true; readonly match: CatalogMatch }
  | { readonly ok: false; readonly refusal: Exclude<CatalogRefusal, 'connection_scopes'>; readonly partly?: true }
  | { readonly ok: false; readonly refusal: 'connection_scopes'; readonly beyond: CatalogScopesBeyond; readonly partly?: true };

/**
 * Reads the catalog of the chat's one connection and matches `terms` against it. Expected
 * outcomes are a refusal, never a throw; it throws only on a programming error, such as more than
 * {@link CATALOG_TERMS_MAX} terms in one call.
 */
export type CatalogMatcher = (
  chat: { readonly threadId: string },
  terms: readonly string[],
  signal: AbortSignal,
) => Promise<CatalogMatchResult>;

/**
 * The audit action a catalog page read is recorded under by whoever wires the reader (the card's
 * proposal and the owner's typed terms): its own kind in the access log, never a bulk run's read.
 * The web UI names the same string (access-trail-words.ts).
 */
export const CATALOG_READ_ACTION = 'catalog:read';

/** Most terms one call takes; the card store checks its own limit before calling. */
export const CATALOG_TERMS_MAX = 200;

/**
 * Longest catalog form that may be accepted, in UTF-16 code units, and most words in it: the
 * keyword limits DataForSEO documents (80 characters, 10 words). A longer form is not cut short;
 * its term is not in the catalog.
 */
export const CATALOG_FORM_MAX = 80;
export const CATALOG_FORM_MAX_WORDS = 10;

/**
 * Orders two strings by Unicode code point. JavaScript's `<` compares UTF-16 code units, which
 * puts a character outside the Basic Multilingual Plane before U+E000..U+FFFF; this does not.
 * Both the matcher (smallest form among equals) and the card store (canonical order, checksum)
 * use it, so the order is the same on both sides.
 */
export function compareCatalogForms(a: string, b: string): number {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a.codePointAt(i) ?? 0;
    const y = b.codePointAt(j) ?? 0;
    if (x !== y) return x < y ? -1 : 1;
    i += x > 0xffff ? 2 : 1;
    j += y > 0xffff ? 2 : 1;
  }
  if (i < a.length) return 1;
  if (j < b.length) return -1;
  return 0;
}

/** Most words a matched stretch of a title, or a pair of parts (rule c), may have (PRD estimate). */
export const CATALOG_RULE_MAX_WORDS = 4;

/** Pages one call reads at most, of the document's page size each. */
export const CATALOG_MAX_PAGES = 20;

/** How long one call may read, in milliseconds (estimate; the card says so when it runs out). */
export const CATALOG_READ_MS = 30_000;

/**
 * The field of a product node that shows it is visible in the Online Store: set to a non-empty
 * string only then. A storefront behind a password gives none, and that is meant: its titles are
 * not public.
 */
export const CATALOG_PUBLIC_FIELD = 'onlineStoreUrl';

/** What the matcher needs from the engine; the wiring builds it, tests pass their own. */
export interface CatalogMatcherDeps {
  /** The stamp of the chat's container (`Containment.writerStamp`). A throw reads as `read_failed`. */
  readonly stampOf: (threadId: string) => Stamp | 'clean' | typeof STAMP_HOST_UNKNOWN;
  /** One page of the catalog document: the products after the id `afterId` (0 for the first), read for `connection`. */
  readonly readPage: (connection: StoreConnection, afterId: number, signal: AbortSignal) => Promise<ExternalRead>;
  /** Waits `ms` or until `signal` aborts; resolves either way. */
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly readMs?: number;
  readonly maxPages?: number;
}

/** How a separator is read: the term side and the catalog side's two forms of a dash. */
type DashMode = 'term' | 'dash_space' | 'dash_drop';

const DASH = /\p{Pd}/u;
/**
 * The grammar every sent form has: lower-case words of letters and digits, each letter or digit
 * with the marks that follow it, one space or one hyphen between two words.
 */
const BUILT_FORM = /^[\p{L}\p{N}]\p{M}*(?:[ -]?[\p{L}\p{N}]\p{M}*)*$/u;
const WORD_CHAR = /^[\p{L}\p{N}]$/u;
const MARK = /^\p{M}$/u;
/** Characters that render as nothing: a gap between words, never part of one (U+3164 and its kin are letters). */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/u;
/** Lower case without context: a final sigma would depend on the neighbouring characters. */
const FINAL_SIGMA = /\u03c2/gu;
/**
 * Characters that only hint where a word may break or how its letters join (soft hyphen, zero
 * width non-joiner and joiner): dropped, so the word stays one ("Fahrrad"+soft hyphen+"helm").
 * Dropped before the normalization, so letters and marks they stood between compose: a form left
 * decomposed would look like the composed one on the card while its bytes differ.
 */
const JOIN_HINT = /[\u00ad\u200c\u200d]/gu;
/** One join hint alone, for the title units ({@link separates}). */
const JOIN_HINT_ONE = /^[\u00ad\u200c\u200d]$/u;
/**
 * Marks a sent form may not carry: enclosing ones, or more than {@link MAX_MARKS} non-spacing or
 * enclosing marks on one letter or digit. Spacing marks are not counted: they take their own width
 * and cannot draw over a neighbour, and ordinary words of some scripts carry several (Burmese).
 */
const MAX_MARKS = 3;
const ENCLOSING_MARK = /\p{Me}/u;
const MARK_STACK = new RegExp(`(?:\\p{Mc}*[\\p{Mn}\\p{Me}]){${String(MAX_MARKS + 1)}}`, 'u');

/** What stood between two words: one dash alone, or anything else. */
type Join = ' ' | '-';

/**
 * The words of a text as the rule reads them, the one reading both the match and the sent form
 * share. NFKC, lower case (final sigma folded); a word is a run of letters and digits, each with
 * the marks that follow it (Devanagari vowel signs, the dot a lowered Turkish capital I keeps); a mark after anything else is
 * dropped. Every other character is a gap, and so is any character that renders as nothing
 * (format and default-ignorable characters, the Hangul fillers among them). A gap of one dash
 * alone joins its two words with `-`, any other gap with a space.
 */
function catalogWords(text: string): { readonly words: readonly string[]; readonly joins: readonly Join[] } {
  const words: string[] = [];
  const joins: Join[] = [];
  let word = '';
  let gap: string[] = [];
  for (const ch of text.replace(JOIN_HINT, '').normalize('NFKC').toLowerCase().replace(FINAL_SIGMA, '\u03c3')) {
    if (!INVISIBLE.test(ch) && MARK.test(ch)) {
      if (word !== '' && gap.length === 0) word += ch;
      continue;
    }
    if (INVISIBLE.test(ch) || !WORD_CHAR.test(ch)) { gap.push(ch); continue; }
    if (word !== '' && gap.length > 0) {
      words.push(word);
      joins.push(gap.length === 1 && DASH.test(gap[0]!) ? '-' : ' ');
      word = '';
    }
    gap = [];
    word += ch;
  }
  if (word !== '') words.push(word);
  return { words, joins };
}

/**
 * The rule's normal form: the words of the text ({@link catalogWords}) joined by one space; on the
 * catalog side, under `dash_drop`, a lone dash between two words joins them with nothing.
 */
export function normalizeCatalogText(text: string, mode: DashMode): string {
  const { words, joins } = catalogWords(text);
  let out = words[0] ?? '';
  for (let i = 1; i < words.length; i += 1) out += (mode === 'dash_drop' && joins[i - 1] === '-' ? '' : ' ') + words[i]!;
  return out;
}

/**
 * The form a catalog span is sent as: built from the span, never the span itself. The same words
 * as its normal form ({@link catalogWords}), each kept lone dash as `-` ("Glas-Flasche" stays one
 * word), every other gap one space, nothing at either end. Empty when the span holds no letter or
 * digit, or when the form would be longer than {@link CATALOG_FORM_MAX} or
 * {@link CATALOG_FORM_MAX_WORDS} (a hyphen counts as a word break here, to stay on the safe side).
 * The form is a function of the catalog alone: the term only chose which span.
 */
export function buildCatalogForm(span: string): string {
  const { words, joins } = catalogWords(span);
  let out = words[0] ?? '';
  for (let i = 1; i < words.length; i += 1) out += joins[i - 1]! + words[i]!;
  return out.length > CATALOG_FORM_MAX || words.length > CATALOG_FORM_MAX_WORDS ? '' : out;
}

/**
 * Whether a form may be sent: not empty (an empty build means no form), within the limits, of the
 * grammar every built form has ({@link buildCatalogForm}), and without marks that could draw over
 * its neighbours on the card (an enclosing mark, or more than {@link MAX_MARKS} non-spacing marks on
 * one letter).
 */
export function sendableCatalogForm(form: string): boolean {
  return form.length > 0 && form.length <= CATALOG_FORM_MAX && form.split(/[ -]/u).length <= CATALOG_FORM_MAX_WORDS
    && BUILT_FORM.test(form) && !INVISIBLE.test(form) && !ENCLOSING_MARK.test(form) && !MARK_STACK.test(form)
    && form === form.toLowerCase();
}

/**
 * Whether `ch` separates title units on the catalog side under `mode`: wherever the word split
 * ({@link catalogWords}) sees a gap, so each word on either side of it is a unit of its own. That
 * is white space, punctuation and symbols after NFKC, every character that renders as nothing
 * (format and default-ignorable characters, the Hangul fillers among them), and a spacing accent,
 * whose NFKC is a space and a mark the word split drops. A join hint is not a gap: the word split
 * drops it and keeps the word whole. Under `dash_drop` a dash joins. The test is per character: one
 * whose NFKC holds a letter or digit never separates, even where it also holds a gap (U+2474 is
 * "(1)"), so the words of a unit's slice are always the words its normal form names.
 */
function separates(ch: string, mode: DashMode): boolean {
  if (JOIN_HINT_ONE.test(ch)) return false;
  let gap = false;
  for (const c of ch.normalize('NFKC')) {
    // Invisible first, as in the word split: the Hangul fillers are letters by category.
    if (INVISIBLE.test(c)) { gap = true; continue; }
    if (mode === 'dash_drop' && DASH.test(c)) return false;
    if (WORD_CHAR.test(c)) return false;
    // A mark first in the character joins the word before it; a mark after a gap is dropped.
    if (MARK.test(c)) {
      if (!gap) return false;
      continue;
    }
    gap = true;
  }
  return true;
}

/** A run of a title's word characters: its place in the title, its normal form and its word count. */
interface TitleUnit { readonly start: number; readonly end: number; readonly norm: string; readonly words: number }

function titleUnits(title: string, mode: DashMode): TitleUnit[] {
  const units: TitleUnit[] = [];
  let start = -1;
  let i = 0;
  const close = (end: number): void => {
    if (start < 0) return;
    const norm = normalizeCatalogText(title.slice(start, end), mode);
    if (norm !== '') units.push({ start, end, norm, words: norm.split(' ').length });
    start = -1;
  };
  for (const ch of title) {
    if (separates(ch, mode)) close(i);
    else if (start < 0) start = i;
    i += ch.length;
  }
  close(i);
  return units;
}

/** One matchable part of a product: its field's rank, its normal form, the catalog span it was read from. */
interface Part { readonly rank: number; readonly norm: string; readonly span: string; readonly words: number }

/** The field a part was read from; two parts of one field never form a pair (rule c). */
const RANK_VENDOR = 0;
const RANK_TYPE = 1;
const RANK_CATEGORY = 2;
const RANK_TITLE = 3;

/** The parts of one product under rules (a) and (b), both dash forms, without duplicates. */
function partsOf(product: CatalogProduct): Part[] {
  const parts = new Map<string, Part>();
  const add = (p: Part): void => { parts.set(`${p.rank}\u0000${p.norm}\u0000${p.span}`, p); };
  for (const [rank, value] of [[RANK_VENDOR, product.vendor], [RANK_TYPE, product.productType], [RANK_CATEGORY, product.category]] as const) {
    if (value === null) continue;
    for (const mode of ['dash_space', 'dash_drop'] as const) {
      const norm = normalizeCatalogText(value, mode);
      if (norm !== '') add({ rank, norm, span: value, words: norm.split(' ').length });
    }
  }
  for (const mode of ['dash_space', 'dash_drop'] as const) {
    const units = titleUnits(product.title, mode);
    for (let i = 0; i < units.length; i += 1) {
      let words = 0;
      let norm = '';
      for (let j = i; j < units.length; j += 1) {
        const u = units[j]!;
        words += u.words;
        if (words > CATALOG_RULE_MAX_WORDS) break;
        norm = norm === '' ? u.norm : `${norm} ${u.norm}`;
        add({ rank: RANK_TITLE, norm, span: product.title.slice(units[i]!.start, u.end), words });
      }
    }
  }
  return [...parts.values()];
}

/** The fields of a product node the rule reads, after the node passed the status filter. */
export interface CatalogProduct {
  readonly title: string;
  readonly productType: string | null;
  readonly vendor: string | null;
  readonly category: string | null;
}

/**
 * A node of the catalog document as a product the rule may read, or null. It must say it is
 * active, no gift card and visible in the Online Store ({@link CATALOG_PUBLIC_FIELD}); a field
 * that is missing or not of its type drops the product. The search string asks the store for the
 * same; this check is the evidence.
 */
export function catalogProductOf(node: unknown): CatalogProduct | null {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return null;
  const n = node as Record<string, unknown>;
  if (n['status'] !== 'ACTIVE' || n['isGiftCard'] !== false) return null;
  const pub = n[CATALOG_PUBLIC_FIELD];
  if (typeof pub !== 'string' || pub === '') return null;
  if (typeof n['title'] !== 'string') return null;
  const text = (v: unknown): string | null | undefined => (v === null ? null : typeof v === 'string' ? v : undefined);
  const productType = text(n['productType']);
  const vendor = text(n['vendor']);
  const cat = n['category'];
  const category = cat === null ? null
    : typeof cat === 'object' && !Array.isArray(cat) ? text((cat as Record<string, unknown>)['name']) : undefined;
  if (productType === undefined || vendor === undefined || category === undefined) return null;
  return { title: n['title'], productType, vendor, category };
}

/**
 * Collects, for each wanted normal form, the smallest sendable catalog form ({@link
 * compareCatalogForms}) the products give it under rules (a), (b) and (c). A pair is sent in the
 * order its normal form names its two parts, so a term typed in either order keeps that order.
 */
export class CatalogTermIndex {
  private readonly best = new Map<string, string>();
  private walked = 0;
  private readonly wanted: ReadonlySet<string>;
  /** The longest wanted normal form: a part or pair whose form is longer is no term's. */
  private readonly longest: number;
  private longestLooked = 0;

  constructor(wanted: ReadonlySet<string>) {
    // A normal form longer than CATALOG_FORM_MAX can never be sent, so it is not looked for, and no
    // term can make a lookup longer than that. Proof: a built form has the same words as its normal
    // form (both from catalogWords), with one character between two words wherever the normal form
    // has one space or none (a dropped dash); so the built form is never shorter than the normal
    // form, and sendableCatalogForm refuses a form longer than CATALOG_FORM_MAX.
    this.wanted = new Set([...wanted].filter((w) => w.length <= CATALOG_FORM_MAX));
    this.longest = Math.max(0, ...[...this.wanted].map((w) => w.length));
  }

  private joined = 0;

  /** How many pairs of parts {@link add} has looked at so far, for the bound on its cost. */
  get pairsWalked(): number {
    return this.walked;
  }

  /** How many pair spans {@link add} has joined so far: only for a pair some term names. */
  get pairSpansJoined(): number {
    return this.joined;
  }

  /** The longest normal form looked up so far: never longer than the longest wanted one. */
  get longestLookup(): number {
    return this.longestLooked;
  }

  /** Whether a term names `norm`; a form longer than every wanted one is not looked up at all. */
  private wants(norm: string): boolean {
    if (norm.length > this.longest) return false;
    if (norm.length > this.longestLooked) this.longestLooked = norm.length;
    return this.wanted.has(norm);
  }

  private offer(norm: string, span: string): void {
    if (!this.wants(norm)) return;
    const form = buildCatalogForm(span);
    if (!sendableCatalogForm(form)) return;
    const had = this.best.get(norm);
    if (had === undefined || compareCatalogForms(form, had) < 0) this.best.set(norm, form);
  }

  /**
   * Offers every part of `product`, then every pair of parts of two fields. A title gives hundreds
   * of parts and the other fields a few, and two title parts never pair: so each pair holds at
   * least one part of the few, and the walk is the few times all the parts, not all parts squared.
   */
  add(product: CatalogProduct): void {
    const parts = partsOf(product);
    for (const p of parts) this.offer(p.norm, p.span);
    const few = parts.filter((p) => p.rank !== RANK_TITLE);
    const title = parts.filter((p) => p.rank === RANK_TITLE);
    for (let i = 0; i < few.length; i += 1) {
      const a = few[i]!;
      for (const b of [...few.slice(i + 1), ...title]) {
        this.walked += 1;
        if (a.rank === b.rank || a.words + b.words > CATALOG_RULE_MAX_WORDS || a.norm.length + 1 + b.norm.length > this.longest) continue;
        this.offerPair(a, b);
        this.offerPair(b, a);
      }
    }
  }

  /**
   * Offers the pair in this order. Its span is joined only when a term names the pair: the
   * length check above depends on the terms, so a long term lets most pairs through it, and an
   * unwanted pair then costs only the join of its two normal forms and one lookup.
   */
  private offerPair(first: Part, second: Part): void {
    const norm = `${first.norm} ${second.norm}`;
    if (!this.wants(norm)) return;
    this.joined += 1;
    this.offer(norm, `${first.span} ${second.span}`);
  }

  formOf(norm: string): string | undefined {
    return this.best.get(norm);
  }
}

type PageAnswer =
  | { readonly kind: 'page'; readonly nodes: readonly unknown[]; readonly next: number | null }
  | { readonly kind: 'refusal'; readonly refusal: Exclude<CatalogRefusal, 'connection_scopes'> }
  | { readonly kind: 'wait'; readonly ms: number };

/** The connection-level kinds of a read: the credential or the connection has to be made again. */
const CONNECTION_KINDS: ReadonlySet<ExternalRead['kind']> = new Set(['unauthorized', 'reconnect', 'store_refused', 'no_credential']);

function pageOf(read: ExternalRead, afterId: number): PageAnswer {
  // The store's throttle, and the client's own spacing for the host when it says how long.
  if (read.kind === 'retry_after') return { kind: 'wait', ms: read.ms };
  if (read.kind === 'rate_limited' && read.ms !== undefined) return { kind: 'wait', ms: read.ms };
  // Two causes connecting again does not help with, each named.
  if (read.kind === 'store_refused' && read.reason === 'connectionErasing') return { kind: 'refusal', refusal: 'connection_erasing' };
  if (read.kind === 'store_refused' && read.reason === 'shopifySelfHosted') return { kind: 'refusal', refusal: 'store_unavailable' };
  if (CONNECTION_KINDS.has(read.kind)) return { kind: 'refusal', refusal: 'connection_refused' };
  if (read.kind !== 'ok') return { kind: 'refusal', refusal: 'read_failed' };
  const data = read.value;
  const products = data !== null && typeof data === 'object' ? (data as Record<string, unknown>)['products'] : undefined;
  if (products === null || typeof products !== 'object') return { kind: 'refusal', refusal: 'read_failed' };
  const { nodes, pageInfo } = products as Record<string, unknown>;
  if (!Array.isArray(nodes) || pageInfo === null || typeof pageInfo !== 'object') return { kind: 'refusal', refusal: 'read_failed' };
  const { hasNextPage } = pageInfo as Record<string, unknown>;
  if (hasNextPage === false) return { kind: 'page', nodes, next: null };
  if (hasNextPage !== true) return { kind: 'refusal', refusal: 'read_failed' };
  // The next page starts after the last product of this one, whether or not the filter kept it.
  // An id that is not a product's, or one not past the cursor, would read the same page again.
  const last: unknown = nodes[nodes.length - 1];
  const id = last !== null && typeof last === 'object' ? (last as Record<string, unknown>)['id'] : undefined;
  const next = typeof id === 'string' ? productGidNumber(id) : null;
  if (next === null || next <= afterId) return { kind: 'refusal', refusal: 'read_failed' };
  return { kind: 'page', nodes, next };
}

/** Builds the matcher the card store calls ({@link CatalogMatcher}). */
export function createCatalogMatcher(deps: CatalogMatcherDeps): CatalogMatcher {
  const readMs = deps.readMs ?? CATALOG_READ_MS;
  const maxPages = deps.maxPages ?? CATALOG_MAX_PAGES;
  const wait = deps.wait ?? ((ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }).catch(() => {}));
  return async (chat, terms, signal) => {
    if (terms.length > CATALOG_TERMS_MAX) throw new Error(`at most ${CATALOG_TERMS_MAX} terms per call`);
    if (signal.aborted) return { ok: false, refusal: 'aborted' };
    let stamp: Stamp | 'clean' | typeof STAMP_HOST_UNKNOWN;
    try {
      stamp = deps.stampOf(chat.threadId);
    } catch {
      return { ok: false, refusal: 'read_failed' };
    }
    if (stamp === STAMP_HOST_UNKNOWN) return { ok: false, refusal: 'host_unknown' };
    if (stamp === 'clean' || stamp.length !== 1) return { ok: false, refusal: 'not_one_connection' };
    const connection = stamp[0]!;

    const norms = terms.map((t) => normalizeCatalogText(t, 'term'));
    const wanted = new Set(norms.filter((n) => n !== ''));
    // No term can match: nothing is read, and nothing is said about the catalog it did not read.
    if (wanted.size === 0) return { ok: true, match: { accepted: [], notInCatalog: [...terms], truncated: null, nothingPublic: false } };
    const index = new CatalogTermIndex(wanted);
    const started = Date.now();
    const timer = AbortSignal.timeout(readMs);
    const both = AbortSignal.any([signal, timer]);
    const stopped = (): CatalogMatchResult | null =>
      signal.aborted ? { ok: false, refusal: 'aborted' } : timer.aborted ? { ok: false, refusal: 'timeout' } : null;

    let after = 0;
    let productsRead = 0;
    let more = true;
    let pages = 0;
    let waited = false;
    while (more && pages < maxPages) {
      const halt = stopped();
      if (halt !== null) return halt;
      const answer = pageOf(await deps.readPage(connection, after, both), after);
      const late = stopped();
      if (late !== null) return late;
      if (answer.kind === 'wait') {
        // One wait per call, within the read's own time: a second throttle, or one past the
        // deadline, is a failed read.
        if (waited || answer.ms > readMs - (Date.now() - started)) return { ok: false, refusal: 'read_failed' };
        waited = true;
        await wait(answer.ms, both);
        continue;
      }
      if (answer.kind === 'refusal') return pages > 0 ? { ok: false, refusal: answer.refusal, partly: true } : { ok: false, refusal: answer.refusal };
      pages += 1;
      for (const node of answer.nodes) {
        const product = catalogProductOf(node);
        if (product === null) continue;
        productsRead += 1;
        index.add(product);
      }
      more = answer.next !== null;
      if (answer.next !== null) after = answer.next;
    }

    const accepted: AcceptedTerm[] = [];
    const notInCatalog: string[] = [];
    terms.forEach((input, k) => {
      const norm = norms[k]!;
      const catalogForm = norm === '' ? undefined : index.formOf(norm);
      if (catalogForm === undefined) notInCatalog.push(input);
      else accepted.push({ input, catalogForm });
    });
    return {
      ok: true,
      match: { accepted, notInCatalog, truncated: more ? { productsRead } : null, nothingPublic: productsRead === 0 },
    };
  };
}

/**
 * The engine's page read for {@link CatalogMatcherDeps.readPage}: a contract minted here that
 * grants this one page's body and nothing else (`withShopifyCatalogRead`: built and minted in the
 * guard from the host alone, no write verb, no other document, no other host), handed to `clientFor`, which builds the client the way every
 * store read is built for the chat (its credential attach, network policy, rate limit and trail).
 * A host the preset cannot address, or a client that cannot be built, sends nothing.
 */
export function catalogPageReader(
  clientFor: (contract: CapabilityContract, connection: StoreConnection) => ExternalClient | null,
): CatalogMatcherDeps['readPage'] {
  return (connection, afterId, signal) => {
    const endpoint = shopifyGraphqlEndpoint(connection.host);
    if (endpoint === null) return Promise.resolve({ kind: 'not_granted' });
    let contract: CapabilityContract;
    try {
      contract = withShopifyCatalogRead(connection.host, afterId);
    } catch {
      return Promise.resolve({ kind: 'not_granted' });
    }
    const client = clientFor(contract, connection);
    if (client === null) return Promise.resolve({ kind: 'failed' });
    return client.graphqlRead(endpoint, { form: 'shopify_catalog_list', afterId }, signal);
  };
}
