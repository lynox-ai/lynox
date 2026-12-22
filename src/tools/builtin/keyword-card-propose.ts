/**
 * `keyword_card_propose`: the model proposes search terms for a connected store, the engine
 * checks them against the store's catalog, and the result is stored as a keyword card that the
 * owner decides on in the chat (`core/keyword-cards.ts`).
 *
 * The catalog is read through the same credential funnel as every request a chat sends to a
 * store (`attachChatReadCredential` in `http.ts`): its first page contains the chat for this one
 * connection, with all of the store pass's checks. Nothing here contains anything itself. A card
 * is stored only once the chat reads as contained for exactly this connection, so the erasure of
 * the connection, which looks for the cards of its contained chats, finds it.
 *
 * Once per chat while the contained-tools switch is off: after the read the chat is contained, and
 * the dispatch refuses a second call there (`containedCallRefusal`); the handler refuses it as
 * well, with the same text. With the switch on, a chat contained for exactly this one connection
 * may propose again, once the owner has decided on its open card, up to
 * {@link KEYWORD_CARDS_PER_CHAT_MAX} cards; a chat contained for any other connection is refused.
 */
import type { IAgent, ToolEntry } from '../../types/index.js';
import type { ApiProfile } from '../../core/api-store.js';
import type { ToolContext } from '../../core/tool-context.js';
import { resolveGuardedAckHosts } from '../../core/tool-context.js';
import { externalClient, type ExternalClient } from '../../core/bulk-external.js';
import { httpTarget, outwardReadRecorder } from '../../core/audit-log.js';
import { presetStoreHost } from '../../core/oauth-presets.js';
import { joinCallSignal } from '../../core/call-connection.js';
import {
  chatIsContained, containedStoreToolsOpen, containerThreadOf, KEYWORD_LIST_CONTAINED_REFUSAL, STAMP_HOST_UNKNOWN,
  type Containment, type Stamp, type StoreConnection,
} from '../../core/containment.js';
import {
  CATALOG_READ_ACTION, CATALOG_TERMS_MAX, catalogPageReader, createCatalogMatcher, normalizeCatalogText,
  type CatalogMatch, type CatalogRefusal,
} from '../../core/shop-catalog-terms.js';
import { KEYWORD_CARDS_PER_CHAT_MAX, type KeywordCardStore } from '../../core/keyword-cards.js';
import { attachChatReadCredential, connectedAccountProfiles, detectSecretInContent } from './http.js';

export interface KeywordCardProposeInput {
  profile_id: string;
  terms: string[];
}

/** Longest term taken, in UTF-16 code units. A search term is far shorter; this bounds what the model can make the engine store. */
export const KEYWORD_TERM_MAX_LENGTH = 200;

/**
 * Controls (`Cc`, U+0085 among them), the line and paragraph separators, every format character
 * (`Cf`: zero-width, bidi controls, tags), lone surrogates (`Cs`), every default-ignorable code
 * point (soft hyphen, combining grapheme joiner, Hangul fillers, variation selectors, and the
 * unassigned ones Unicode reserves to show as nothing) and the blank Braille pattern.
 */
const CONTROL = /[\p{Cc}\u2028\u2029\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]/u;

/** A term made only of combining marks shows as nothing, or on whatever stands before it. */
const ONLY_MARKS = /^\p{M}+$/u;

const NOTHING_STORED = 'No keyword card was made.';

/**
 * A keyword card is data read through a store connection, kept in engine.db, and such data is
 * kept only where the shell runs apart from lynox (as for tables and reports, `stamp-write-rule.ts`).
 * Worded like their refusal.
 */
export const KEYWORD_CARD_NO_ISOLATION =
  'Not run: a keyword card would hold data read through a store connection, and this instance does not keep such data, because its shell does not run apart from lynox. Nothing was read. '
  + `${NOTHING_STORED} Tell the user that on this instance a search term list cannot be made from the store's catalog.`;

/** With the contained-tools switch on: the chat holds a card the owner has not decided on yet (U-748). */
export const KEYWORD_LIST_OPEN_CARD_REFUSAL =
  'Not run: this chat has a search term list that the owner of this instance has not approved yet. '
  + 'Tell the user in one sentence that the owner first approves that list on its card in this chat, after which you can propose another one, or that they start a new chat for another search term list, for example with "Plan in a new chat" (you cannot open it for them).';

/** With the contained-tools switch on: the chat holds {@link KEYWORD_CARDS_PER_CHAT_MAX} cards (U-748). */
export const KEYWORD_LIST_FULL_REFUSAL =
  `Not run: this chat already holds ${KEYWORD_CARDS_PER_CHAT_MAX} search term lists, the most one chat holds. `
  + 'Tell the user in one sentence that for another search term list they start a new chat, for example with "Plan in a new chat" (you cannot open it for them).';

/** With the contained-tools switch on: the chat read another store connection, or its record cannot be read (U-748). */
export const KEYWORD_LIST_OTHER_STORE_REFUSAL =
  'Not run: a search term list is made only for the store a chat has read data from, and this chat has read through another store connection, or lynox cannot tell which one. '
  + 'Tell the user in one sentence that for a search term list of this store they start a new chat and ask for it there, for example with "Plan in a new chat" (you cannot open it for them).';

/** A card is not stored for a chat that was deleted while its catalog was read. */
export const KEYWORD_CARD_CHAT_DELETED = `Not run: this chat was deleted. ${NOTHING_STORED}`;

/** The refusal for each way the catalog read ended without a match. */
const READ_REFUSAL: Readonly<Record<CatalogRefusal, string>> = {
  not_one_connection: `Not run: the store's catalog could not be read for this one connection. ${NOTHING_STORED}`,
  host_unknown: `Not run: this engine does not know which store this chat read. ${NOTHING_STORED} Tell the user to start a new chat for a search term list.`,
  connection_refused: `Not run: the store did not let its catalog be read with this connection. It may need to be connected again (api_setup action "connect"). ${NOTHING_STORED}`,
  read_failed: `Not run: the store's catalog could not be read. ${NOTHING_STORED} Tell the user to try again in a new chat.`,
  timeout: `Not run: reading the store's catalog took too long. ${NOTHING_STORED} Tell the user to try again in a new chat.`,
  aborted: `Not run: the run was stopped while the store's catalog was read. ${NOTHING_STORED}`,
};

/** Why the terms are not taken, or null when they are. */
function termsRefusal(terms: unknown): string | null {
  if (!Array.isArray(terms) || terms.length === 0) return 'Not run: give at least one search term in "terms".';
  if (terms.length > CATALOG_TERMS_MAX) return `Not run: at most ${CATALOG_TERMS_MAX} search terms are checked in one call, and this call has ${terms.length}. Nothing was read.`;
  for (const t of terms) {
    if (typeof t !== 'string' || t.trim() === '') return 'Not run: every search term must be non-empty text. Nothing was read.';
    if (t.length > KEYWORD_TERM_MAX_LENGTH) return `Not run: a search term is at most ${KEYWORD_TERM_MAX_LENGTH} characters long. Nothing was read.`;
    if (CONTROL.test(t)) return 'Not run: a search term holds a control, format or invisible character or a line break. Nothing was read.';
    if (ONLY_MARKS.test(t.trim())) return 'Not run: a search term holds only combining marks. Nothing was read.';
  }
  // The catalog is read for no term without a letter or digit; refused here, so the answer says why.
  if (terms.every((t: string) => normalizeCatalogText(t, 'term') === '')) return 'Not run: no search term holds a letter or digit. Nothing was read.';
  return null;
}

/** The store host of a store connected through the built-in Shopify provider, or null for any other profile. */
function shopifyStoreHost(profile: ApiProfile | undefined): string | null {
  if (profile === undefined || profile.auth?.type !== 'oauth2' || profile.auth.oauth?.preset_id !== 'shopify') return null;
  return presetStoreHost(profile);
}

/**
 * The recorder of the catalog's page reads in the actor trail, as a bulk run's reads are recorded:
 * a `catalog:read` row before each page is requested, naming the host and the read's form. Null
 * for the owner, whose reads leave no row.
 */
function catalogReadRecorder(agent: IAgent, toolContext: ToolContext): ((url: string, detail?: string) => boolean) | null {
  const record = outwardReadRecorder({ principal: agent.principal, currentRunId: agent.currentRunId, toolContext }, CATALOG_READ_ACTION);
  if (record === null) return null;
  return (url, detail) => {
    try {
      record(detail === undefined ? httpTarget('GET', url) : `${httpTarget('POST', url)} ${detail}`);
      return true;
    } catch {
      return false;
    }
  };
}

/** The client a catalog page is read with: the chat's network policy, its credential attach and its trail. */
function catalogClientFor(agent: IAgent, toolContext: ToolContext): (contract: Parameters<typeof externalClient>[0]['contract'], connection: StoreConnection) => ExternalClient | null {
  const apiStore = toolContext.apiStore;
  return (contract, connection) => {
    if (apiStore === null) return null;
    return externalClient({
      contract,
      hostPolicy: toolContext,
      ackHosts: resolveGuardedAckHosts(toolContext),
      attach: async (url, headers, method, out) => {
        // A catalog page is a read; the contract grants no write, and the funnel attaches none.
        const profile = await attachChatReadCredential(url, headers, method, toolContext, agent, out);
        // The credential of another profile on the host is not this connection's.
        if (profile === null || profile.id !== connection.connectionId) return null;
        const grantId: unknown = profile.oauth_grant?.grant_id;
        return { id: profile.id, grantId: typeof grantId === 'string' && grantId !== '' ? grantId : null };
      },
      rateLimit: (hostname) => apiStore.checkRateLimit(hostname),
      rateLimitFreesInMs: (hostname) => apiStore.rateLimitFreesInMs(hostname),
      scan: detectSecretInContent,
      connectedAccount: (url) => connectedAccountProfiles(url, apiStore).length > 0,
      recordRead: catalogReadRecorder(agent, toolContext),
    });
  };
}

/** Whether the chat is recorded as reading exactly this one connection; a record that cannot be read is not. */
function readsOnly(containment: Containment, threadId: string, connection: StoreConnection): boolean {
  try {
    return stampIsThisConnection(containment.writerStamp(threadId), connection);
  } catch {
    return false;
  }
}

/** With the contained-tools switch on, the refusal for a chat whose cards leave no place for another
 *  one: an open card first, then the limit. `null` when there is a place. */
function noPlaceRefusal(cards: KeywordCardStore, threadId: string): string | null {
  if (cards.countForThread(threadId, 'proposed') > 0) return KEYWORD_LIST_OPEN_CARD_REFUSAL;
  if (cards.countForThread(threadId) >= KEYWORD_CARDS_PER_CHAT_MAX) return KEYWORD_LIST_FULL_REFUSAL;
  return null;
}

/** Whether `stamp` is exactly this one connection at this store host. */
function stampIsThisConnection(stamp: Stamp | 'clean' | typeof STAMP_HOST_UNKNOWN, connection: StoreConnection): stamp is Stamp {
  if (stamp === 'clean' || stamp === STAMP_HOST_UNKNOWN || stamp.length !== 1) return false;
  const only = stamp[0]!;
  return only.kind === connection.kind && only.connectionId === connection.connectionId && only.host === connection.host;
}

function resultText(cardId: string, acceptedStored: number, match: CatalogMatch, total: number): string {
  const lines = [
    `Keyword card ${cardId} proposed. On the card: ${acceptedStored} search terms from the store's catalog. Not in the catalog: ${match.notInCatalog.length} of the ${total} terms asked for. The same term in another spelling counts once.`,
  ];
  if (match.nothingPublic) lines.push('No product in this store is public, so the card has no terms from the catalog.');
  else if (match.truncated !== null) lines.push(`Only the first ${match.truncated.productsRead} products were read, so terms from further products are missing from the card.`);
  lines.push('Tell the user the card is ready, that the owner of this instance ticks the search terms on it, and that nothing goes to DataForSEO before the owner approves the list there.');
  return lines.join('\n');
}

export const keywordCardProposeTool: ToolEntry<KeywordCardProposeInput> = {
  // It only creates: the card it files is removed again by deleting it, nothing was overwritten.
  undo: 'compensatable',
  definition: {
    name: 'keyword_card_propose',
    description: 'Propose search terms for a connected Shopify store: they are checked against its product catalog and shown to the owner as a keyword card to decide on. Use it in a chat that has not read a store. Where this instance allows it, you can also use it in a chat that has read only this store, once the owner has decided on any open card in that chat.',
    input_schema: {
      type: 'object' as const,
      properties: {
        profile_id: { type: 'string', description: 'The store\'s api_profile id.' },
        terms: { type: 'array', items: { type: 'string' }, description: `1 to ${CATALOG_TERMS_MAX} terms.` },
      },
      required: ['profile_id', 'terms'],
    },
  },
  handler: async (input: KeywordCardProposeInput, agent: IAgent): Promise<string> => {
    // First: on an instance that keeps no store data, nothing is read and the chat stays clean.
    if (agent.toolContext.shellIsolation.kind !== 'sidecar') return KEYWORD_CARD_NO_ISOLATION;
    const terms: unknown = input.terms;
    const refused = termsRefusal(terms);
    if (refused !== null) return refused;
    const wanted = terms as string[];
    const toolContext = agent.toolContext;
    const cards = toolContext.keywordCards ?? null;
    const containment = toolContext.containment;
    const threadStore = toolContext.threadStore;
    // Without the chat store it cannot be checked that the chat still exists when the card is
    // stored, so no card is made. A real engine opens it with history.db, which every chat needs.
    if (cards === null || containment === null || threadStore === null) return `Not run: keyword cards are not available on this instance. ${NOTHING_STORED}`;
    const threadId = containerThreadOf(agent);
    if (threadId === undefined || threadId === '') return `Not run: a search term list is made for a chat, and this run has none. Make the request from a chat. ${NOTHING_STORED}`;
    // Off, the dispatch refuses this call in a contained chat already; asked here again from the
    // record. On, a contained chat is asked below, once the connection is known.
    const open = containedStoreToolsOpen();
    if (!open && chatIsContained(agent)) return KEYWORD_LIST_CONTAINED_REFUSAL;

    const profileId = typeof input.profile_id === 'string' ? input.profile_id : '';
    const profile = toolContext.apiStore?.get(profileId);
    const storeHost = shopifyStoreHost(profile);
    if (profile === undefined || storeHost === null) {
      return `Not run: "${profileId.slice(0, 80)}" is not a Shopify store connected through the built-in provider. ${NOTHING_STORED}`;
    }
    const connection: StoreConnection = { kind: 'api', connectionId: profile.id, host: storeHost };
    if (containment.erasing(connection)) return `Not run: this store connection is being erased. Nothing was read. ${NOTHING_STORED}`;
    if (open) {
      // A contained chat proposes again only for the one connection it is contained for: anything
      // else would mix a second store into it. Asked again from the record after the read.
      if (chatIsContained(agent) && !readsOnly(containment, threadId, connection)) return KEYWORD_LIST_OTHER_STORE_REFUSAL;
      // Asked before the read so a chat without a place reads nothing; asked again before the insert.
      const noPlace = noPlaceRefusal(cards, threadId);
      if (noPlace !== null) return noPlace;
    }

    // The chat is clean here, or with the switch on contained for exactly this connection, so the
    // matcher reads exactly this connection; the read itself contains the chat for it.
    const matcher = createCatalogMatcher({
      stampOf: () => [connection],
      readPage: catalogPageReader(catalogClientFor(agent, toolContext)),
    });
    const outcome = await matcher({ threadId }, wanted, joinCallSignal(agent.runSignal ?? new AbortController().signal));
    if (!outcome.ok) return READ_REFUSAL[outcome.refusal];

    // The stamp as recorded now, not as assumed: a card is stored only for a chat contained for
    // exactly this connection, which is where the erasure of the connection looks for it.
    let stamp: Stamp | 'clean' | typeof STAMP_HOST_UNKNOWN;
    try {
      stamp = containment.writerStamp(threadId);
    } catch {
      return `Not run: this engine could not read which store this chat read. ${NOTHING_STORED}`;
    }
    if (!stampIsThisConnection(stamp, connection)) {
      return `Not run: this chat is not recorded as reading this one store connection alone. ${NOTHING_STORED} Tell the user to start a new chat for a search term list.`;
    }
    // From here to the insert nothing awaits, so no erasure can run in between. A chat's erasure
    // (`eraseThreads`, thread-erasure.ts:380-396) commits its engine.db transaction, which takes
    // the chat's cards (`keywordCardsSink`), and then its history.db transaction, which marks the
    // chat deleted (`ThreadStore.deleteThread`, thread-store.ts:363), with no await between the
    // two. So a card stored before that erasure is taken by it, and a card asked for after it
    // finds the chat marked deleted here and is not stored.
    if (containment.erasing(connection)) return `Not run: this store connection is being erased. ${NOTHING_STORED}`;
    if (threadStore.isDeleted(threadId)) return KEYWORD_CARD_CHAT_DELETED;
    // Off, one card per chat; on, one open card and at most the limit. Also for two calls of one
    // turn that both read the catalog before either stored.
    if (open) {
      const noPlace = noPlaceRefusal(cards, threadId);
      if (noPlace !== null) return noPlace;
    } else if (cards.countForThread(threadId) > 0) return KEYWORD_LIST_CONTAINED_REFUSAL;
    let stored: ReturnType<KeywordCardStore['propose']>;
    try {
      stored = cards.propose(threadId, stamp, outcome.match);
    } catch {
      // The store takes only forms the catalog match builds; the terms check keeps others out.
      return `Not run: the catalog gave a form this engine cannot keep. ${NOTHING_STORED}`;
    }
    if (!stored.ok) return `Not run: the catalog matched more terms than one card holds. ${NOTHING_STORED}`;
    return resultText(stored.card.id, stored.card.accepted.length, outcome.match, wanted.length);
  },
};
