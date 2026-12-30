/**
 * The owner's typed terms on a keyword card (`POST /api/threads/:id/keyword-cards/:cardId/typed`,
 * owner only). The terms are checked against the store's catalog by the read the proposal makes
 * (`readCatalogTerms` in `tools/builtin/catalog-read.ts`: the chat's credential funnel, network
 * policy, `catalog:read` trail and catalog match), for exactly the one connection the card is
 * stamped with, in the card's chat. Found terms join the card in their catalog form; the rest is
 * listed as not in the catalog read and cannot be chosen. No model tool reaches this.
 *
 * Every check that can refuse runs before the read, so a refused request reads nothing; the chat's
 * record, the erasure mark and the chat's deletion are asked again after it, and the store asks
 * the card's state and version again in its own write.
 */
import type { IAgent } from '../types/index.js';
import type { ToolContext } from '../core/tool-context.js';
import type { RequestPrincipal } from '../core/request-principal.js';
import { principalTag } from '../core/request-principal.js';
import type { StoreConnection } from '../core/containment.js';
import { CATALOG_TERMS_MAX, type CatalogMatch, type CatalogRefusal, type CatalogScopesBeyond } from '../core/shop-catalog-terms.js';
import type { KeywordCard, KeywordCardStore, TypedAdded } from '../core/keyword-cards.js';
import {
  KEYWORD_TERM_MAX_LENGTH, ownerCatalogReader, readCatalogTerms, readsOnly, termsProblem, type TermsProblem,
} from '../tools/builtin/catalog-read.js';

/** Checks one person may start in {@link TYPED_CHECK_WINDOW_MS}. Each check reads the store's catalog, up to 20 pages. */
export const TYPED_CHECKS_PER_WINDOW = 10;
export const TYPED_CHECK_WINDOW_MS = 60_000;

/** Why typed terms were not added. */
export type TypedTermsRefusal =
  | 'bad_request' | 'not_found' | 'stale' | 'terms_invalid' | 'unavailable' | 'no_isolation'
  | 'not_one_connection' | 'erasing' | 'chat_deleted' | 'busy' | 'rate_limited' | 'store_changed' | 'too_many'
  | Exclude<CatalogRefusal, 'not_one_connection' | 'connection_erasing'>;

/** Status and text of each refusal. The web UI words them by code; the text is for any other client. */
export const KEYWORD_TYPED_REFUSALS: Readonly<Record<TypedTermsRefusal, readonly [number, string]>> = {
  bad_request: [400, 'Send the card\'s "version" and the "terms" to check.'],
  not_found: [404, 'This keyword list is not there.'],
  stale: [409, 'This keyword list has changed or was approved already. Reload it and check the terms again.'],
  terms_invalid: [400, 'These terms cannot be checked.'],
  unavailable: [503, 'Checking typed terms is not available on this instance.'],
  no_isolation: [409, 'This instance does not keep data read from a store, so typed terms cannot be checked against the catalog here.'],
  not_one_connection: [409, 'This keyword list is not tied to exactly one store connection, so typed terms cannot be checked. Start a new chat for a new list.'],
  erasing: [409, 'This store connection is being removed. Nothing was read or sent. To keep using the store, connect it again once the removal is complete.'],
  chat_deleted: [409, 'This chat was deleted. Nothing was added.'],
  busy: [429, 'The terms of this list are being checked already. Wait until that check is done.'],
  rate_limited: [429, `More than ${TYPED_CHECKS_PER_WINDOW} checks in a minute. Wait a minute and try again.`],
  store_changed: [409, 'The store this chat reads from changed during the check. Nothing was added.'],
  too_many: [400, `A keyword list holds at most ${CATALOG_TERMS_MAX} found terms. Nothing was added.`],
  host_unknown: [409, 'lynox does not know which store this chat read. Start a new chat for a new list.'],
  connection_refused: [502, 'The store refused to let its catalog be read. Connect the store again, then try again.'],
  connection_scopes: [409, 'The connection to this store may read more than a chat may read through it, so nothing was read or sent. Limit the store\'s app in Shopify to scopes for products, files, inventory and translations, then connect the store again.'],
  store_unavailable: [409, 'lynox reaches Shopify stores only on an instance that lynox runs, so the terms cannot be checked against the catalog here. Nothing was read or sent.'],
  read_failed: [502, 'The store\'s catalog could not be read. Try again later.'],
  timeout: [504, 'Reading the store\'s catalog took too long. Try again later.'],
  aborted: [503, 'The check was stopped before the catalog was read. Nothing was added.'],
};

/**
 * The text of a refusal that came after the catalog was read in part or whole (`partly`), where the
 * text above says nothing was read. The web UI words these itself; this is what other clients get.
 */
export const KEYWORD_TYPED_PARTLY_TEXT: Readonly<Record<'erasing' | 'connection_scopes', string>> = {
  erasing: 'This store connection is being removed. Nothing was sent or added. To keep using the store, connect it again once the removal is complete.',
  connection_scopes: 'The connection to this store may read more than a chat may read through it, so nothing was sent or added. Limit the store\'s app in Shopify to scopes for products, files, inventory and translations, then connect the store again.',
};

/** The text of a `terms_invalid` refusal, by what is wrong with the terms. */
export const TYPED_TERMS_PROBLEM_TEXT: Readonly<Record<TermsProblem, string>> = {
  none: 'Type at least one search term.',
  too_many: `Check at most ${CATALOG_TERMS_MAX} search terms at once.`,
  not_text: 'Every search term must be text that is not empty.',
  too_long: `A search term is at most ${KEYWORD_TERM_MAX_LENGTH} characters long.`,
  control: 'A search term holds a control or invisible character. Type it again without it.',
  only_marks: 'A search term holds only combining marks.',
  no_letter: 'No search term holds a letter or digit.',
};

export type TypedTermsOutcome =
  | { readonly ok: true; readonly card: KeywordCard; readonly match: CatalogMatch; readonly added: TypedAdded }
  /** `partly`: on `erasing`, the catalog was read in part or whole before the erasure was found. */
  | { readonly ok: false; readonly refusal: Exclude<TypedTermsRefusal, 'connection_scopes'>; readonly problem?: TermsProblem; readonly partly?: true }
  /** `beyond`: the scopes beyond the list the connection holds, for the card to name; null when it records none. `partly` as on the read. */
  | { readonly ok: false; readonly refusal: 'connection_scopes'; readonly beyond: CatalogScopesBeyond; readonly partly?: true };

export interface TypedTermsRequest {
  readonly threadId: string;
  readonly cardId: string;
  readonly body: unknown;
  readonly principal: RequestPrincipal;
  readonly signal: AbortSignal;
}

export interface TypedTermsDeps {
  readonly cards: KeywordCardStore | null;
  readonly toolContext: ToolContext;
  readonly secretStore: IAgent['secretStore'];
}

/** The connection a card is stamped with, when that is exactly one API connection. */
function stampConnection(card: KeywordCard): StoreConnection | null {
  if (card.stamp === 'unreadable' || card.stamp.length !== 1) return null;
  const only = card.stamp[0]!;
  if (only.kind !== 'api') return null;
  return { kind: only.kind, connectionId: only.connectionId, host: only.host };
}

/**
 * The check, with its own limits: one check per card at a time, and at most
 * {@link TYPED_CHECKS_PER_WINDOW} per person in {@link TYPED_CHECK_WINDOW_MS}. Kept in this process
 * only; they bound the reads one person starts, they record nothing.
 */
export class TypedTermsCheck {
  private readonly running = new Set<string>();
  private readonly started = new Map<string, number[]>();

  /** `now` is a monotonic clock in milliseconds, the one the server's other rate windows use. */
  constructor(private readonly now: () => number) {}

  async run(deps: TypedTermsDeps, req: TypedTermsRequest): Promise<TypedTermsOutcome> {
    const b = (typeof req.body === 'object' && req.body !== null ? req.body : {}) as Record<string, unknown>;
    const version = b['version'];
    const terms: unknown = b['terms'];
    if (typeof version !== 'number' || !Number.isInteger(version) || !Array.isArray(terms)) return { ok: false, refusal: 'bad_request' };
    const cards = deps.cards;
    if (cards === null) return { ok: false, refusal: 'unavailable' };
    const card = cards.get(req.cardId);
    // A card of another chat answers as one that is not there, as on the decision.
    if (card === null || card.threadId !== req.threadId) return { ok: false, refusal: 'not_found' };
    // Asked here so a stale card reads nothing; the store asks again in its write.
    if (card.state !== 'proposed' || card.version !== version) return { ok: false, refusal: 'stale' };
    const problem = termsProblem(terms);
    if (problem !== null) return { ok: false, refusal: 'terms_invalid', problem };
    const wanted = terms as string[];
    const ctx = deps.toolContext;
    // A card holds data read through a store connection, kept only where the shell runs apart from lynox.
    if (ctx.shellIsolation.kind !== 'sidecar') return { ok: false, refusal: 'no_isolation' };
    const containment = ctx.containment;
    const threadStore = ctx.threadStore;
    if (containment === null || threadStore === null || ctx.apiStore === null) return { ok: false, refusal: 'unavailable' };
    // Only the card's own connection is read, and only while the chat reads that one alone.
    const connection = stampConnection(card);
    if (connection === null || !readsOnly(containment, card.threadId, connection)) return { ok: false, refusal: 'not_one_connection' };
    if (containment.erasing(connection)) return { ok: false, refusal: 'erasing' };
    if (threadStore.isDeleted(card.threadId)) return { ok: false, refusal: 'chat_deleted' };
    if (this.running.has(card.id)) return { ok: false, refusal: 'busy' };
    const who = principalTag(req.principal);
    const at = this.now();
    const recent = (this.started.get(who) ?? []).filter((t) => at - t < TYPED_CHECK_WINDOW_MS);
    if (recent.length >= TYPED_CHECKS_PER_WINDOW) {
      this.started.set(who, recent);
      return { ok: false, refusal: 'rate_limited' };
    }
    recent.push(at);
    this.started.set(who, recent);

    this.running.add(card.id);
    try {
      const reader = ownerCatalogReader(card.threadId, req.principal, deps.secretStore);
      const outcome = await readCatalogTerms(reader, ctx, connection, card.threadId, wanted, req.signal);
      if (!outcome.ok) {
        const partly = outcome.partly === true ? { partly: true as const } : {};
        if (outcome.refusal === 'connection_scopes') return { ok: false, refusal: 'connection_scopes', beyond: outcome.beyond, ...partly };
        // Found by the read rather than before it: answered as the erasure the route names.
        if (outcome.refusal === 'connection_erasing') return { ok: false, refusal: 'erasing', ...partly };
        return { ok: false, refusal: outcome.refusal };
      }
      // Asked again: the read awaited, and an erasure or a delete may have started meanwhile. From
      // here to the write nothing awaits.
      if (containment.erasing(connection)) return { ok: false, refusal: 'erasing', partly: true };
      if (threadStore.isDeleted(card.threadId)) return { ok: false, refusal: 'chat_deleted' };
      if (!readsOnly(containment, card.threadId, connection)) return { ok: false, refusal: 'store_changed' };
      let stored: ReturnType<KeywordCardStore['addTyped']>;
      try {
        stored = cards.addTyped(card.id, version, outcome.match);
      } catch {
        // The store takes only forms the catalog match builds.
        return { ok: false, refusal: 'read_failed' };
      }
      if (!stored.ok) return { ok: false, refusal: stored.refusal === 'not_found' ? 'not_found' : stored.refusal === 'too_many' ? 'too_many' : 'stale' };
      return { ok: true, card: stored.card, match: outcome.match, added: stored.added };
    } finally {
      this.running.delete(card.id);
    }
  }
}
