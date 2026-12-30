/**
 * The catalog read behind a keyword card, shared by the two ways terms reach a card: the model's
 * proposal (`keyword_card_propose`) and the owner's typed terms (the owner-only route
 * `POST /api/threads/:id/keyword-cards/:cardId/typed`). There is one read, built here only: the
 * credential funnel for a chat (`attachChatReadCredential` in `http.ts`, with every check of the
 * store pass), the chat's network policy, the `catalog:read` trail and the catalog match
 * (`shop-catalog-terms.ts`). Both callers check the terms by one rule ({@link termsProblem}) and the
 * chat's record by one predicate ({@link stampIsThisConnection}).
 */
import type { IAgent } from '../../types/index.js';
import type { ToolContext } from '../../core/tool-context.js';
import { resolveGuardedAckHosts } from '../../core/tool-context.js';
import { externalClient, type ExternalClient } from '../../core/bulk-external.js';
import { httpTarget, outwardReadRecorder } from '../../core/audit-log.js';
import { scopesBeyondContained, STAMP_HOST_UNKNOWN, type Containment, type Stamp, type StoreConnection } from '../../core/containment.js';
import {
  CATALOG_READ_ACTION, CATALOG_TERMS_MAX, catalogPageReader, createCatalogMatcher, normalizeCatalogText,
  type CatalogMatchResult,
} from '../../core/shop-catalog-terms.js';
import { attachChatReadCredential, connectedAccountProfiles, detectSecretInContent } from './http.js';

/** Longest term taken, in UTF-16 code units. A search term is far shorter; this bounds what a caller can make the engine store. */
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

/** Why a list of terms is not checked against the catalog. Each caller words it for its reader. */
export type TermsProblem =
  /** Not a list, or an empty one. */
  | 'none'
  /** More than {@link CATALOG_TERMS_MAX} terms. */
  | 'too_many'
  /** A term that is not text, or only blanks. */
  | 'not_text'
  /** A term longer than {@link KEYWORD_TERM_MAX_LENGTH}. */
  | 'too_long'
  /** A control, format or invisible character, or a line break. */
  | 'control'
  /** A term of combining marks alone. */
  | 'only_marks'
  /** No term holds a letter or digit, so the catalog would be read for nothing. */
  | 'no_letter';

/** Why the terms are not checked, or null when they are. Asked before anything is read. */
export function termsProblem(terms: unknown): TermsProblem | null {
  if (!Array.isArray(terms) || terms.length === 0) return 'none';
  if (terms.length > CATALOG_TERMS_MAX) return 'too_many';
  for (const t of terms) {
    if (typeof t !== 'string' || t.trim() === '') return 'not_text';
    if (t.length > KEYWORD_TERM_MAX_LENGTH) return 'too_long';
    if (CONTROL.test(t)) return 'control';
    if (ONLY_MARKS.test(t.trim())) return 'only_marks';
  }
  if (terms.every((t: string) => normalizeCatalogText(t, 'term') === '')) return 'no_letter';
  return null;
}

/**
 * Who a catalog read is made for: the calling chat's agent, or for the owner's typed terms a reader
 * built for the card's chat ({@link ownerCatalogReader}). The funnel reads the principal and the
 * vault from it, and contains the request under its chat (`containerOf`).
 */
export type CatalogReader = Pick<IAgent, 'principal' | 'currentRunId' | 'secretStore' | 'currentThreadId' | 'originThreadId'>;

/**
 * The reader for typed terms on a card: the person on the route, in the card's chat, with the
 * engine's vault. Built by hand like a bulk run's: it has no run and no tools, so the funnel
 * renews no token for it unattended.
 */
export function ownerCatalogReader(
  threadId: string,
  principal: IAgent['principal'],
  secretStore: IAgent['secretStore'],
): CatalogReader {
  return { principal, currentRunId: undefined, secretStore, currentThreadId: threadId, originThreadId: undefined };
}

/**
 * The recorder of the catalog's page reads in the actor trail, as a bulk run's reads are recorded:
 * a `catalog:read` row before each page is requested, naming the host and the read's form. Null
 * for the owner, whose reads leave no row.
 */
function catalogReadRecorder(reader: CatalogReader, toolContext: ToolContext): ((url: string, detail?: string) => boolean) | null {
  const record = outwardReadRecorder({ principal: reader.principal, currentRunId: reader.currentRunId, toolContext }, CATALOG_READ_ACTION);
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

/** What the credential funnel said about a read that the client's answer does not carry. */
interface FunnelSeen {
  /** Set when the funnel refused the connection for its scopes ({@link attachChatReadCredential}). */
  scopes?: { readonly granted: unknown } | undefined;
}

/**
 * The client a catalog page is read with: the chat's network policy, its credential attach and its
 * trail. A refusal for the connection's scopes is noted in `seen`: the client answers it as no
 * credential, like any attach that sent nothing.
 */
function catalogClientFor(reader: CatalogReader, toolContext: ToolContext, seen: FunnelSeen): (contract: Parameters<typeof externalClient>[0]['contract'], connection: StoreConnection) => ExternalClient | null {
  const apiStore = toolContext.apiStore;
  return (contract, connection) => {
    if (apiStore === null) return null;
    return externalClient({
      contract,
      hostPolicy: toolContext,
      ackHosts: resolveGuardedAckHosts(toolContext),
      attach: async (url, headers, method, out) => {
        // A catalog page is a read; the contract grants no write, and the funnel attaches none.
        // The funnel reads only the principal, the vault and the chat of the reader.
        const funnel: NonNullable<Parameters<typeof attachChatReadCredential>[5]> = {};
        const profile = await attachChatReadCredential(url, headers, method, toolContext, reader as IAgent, funnel);
        if (out !== undefined) {
          out.pass = funnel.pass;
          out.renew = funnel.renew;
          out.reconnect = funnel.reconnect;
          out.refusal = funnel.refusal;
        }
        if (funnel.scopes !== undefined) seen.scopes = funnel.scopes;
        // The credential of another profile on the host is not this connection's.
        if (profile === null || profile.id !== connection.connectionId) return null;
        const grantId: unknown = profile.oauth_grant?.grant_id;
        return { id: profile.id, grantId: typeof grantId === 'string' && grantId !== '' ? grantId : null };
      },
      rateLimit: (hostname) => apiStore.checkRateLimit(hostname),
      rateLimitFreesInMs: (hostname) => apiStore.rateLimitFreesInMs(hostname),
      scan: detectSecretInContent,
      connectedAccount: (url) => connectedAccountProfiles(url, apiStore).length > 0,
      recordRead: catalogReadRecorder(reader, toolContext),
    });
  };
}

/**
 * Reads the catalog of exactly `connection` for the chat `threadId` and matches `terms` against it.
 * The caller has checked the terms ({@link termsProblem}) and that the chat is clean or reads only
 * this connection; the first page read contains the chat for it. A connection refused for its
 * scopes is answered as `connection_scopes` with the scopes beyond the list, not as a refusal that
 * connecting again would fix.
 */
export async function readCatalogTerms(
  reader: CatalogReader,
  toolContext: ToolContext,
  connection: StoreConnection,
  threadId: string,
  terms: readonly string[],
  signal: AbortSignal,
): Promise<CatalogMatchResult> {
  const seen: FunnelSeen = {};
  const matcher = createCatalogMatcher({
    stampOf: () => [connection],
    readPage: catalogPageReader(catalogClientFor(reader, toolContext, seen)),
  });
  const result = await matcher({ threadId }, terms, signal);
  // The read stops at the page the funnel refused, so a scopes refusal is the one that ended it.
  if (!result.ok && result.refusal === 'connection_refused' && seen.scopes !== undefined) {
    const beyond = scopesBeyondContained(seen.scopes.granted);
    return result.partly === true ? { ok: false, refusal: 'connection_scopes', beyond, partly: true } : { ok: false, refusal: 'connection_scopes', beyond };
  }
  return result;
}

/** Whether `stamp` is exactly this one connection at this store host. */
export function stampIsThisConnection(stamp: Stamp | 'clean' | typeof STAMP_HOST_UNKNOWN, connection: StoreConnection): stamp is Stamp {
  if (stamp === 'clean' || stamp === STAMP_HOST_UNKNOWN || stamp.length !== 1) return false;
  const only = stamp[0]!;
  return only.kind === connection.kind && only.connectionId === connection.connectionId && only.host === connection.host;
}

/** Whether the chat is recorded as reading exactly this one connection; a record that cannot be read is not. */
export function readsOnly(containment: Containment, threadId: string, connection: StoreConnection): boolean {
  try {
    return stampIsThisConnection(containment.writerStamp(threadId), connection);
  } catch {
    return false;
  }
}
