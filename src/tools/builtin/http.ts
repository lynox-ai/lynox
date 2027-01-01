import type { ToolEntry } from '../../types/index.js';
import { CONSENT_UNRECOGNISED_SENTENCE, consentMeta, consentOptions, decideConsent, type ConsentOutcome } from '../../core/consent-ask.js';
import { HTTP_DIALOG, effectSaysIn, exfilWarning as exfilWarningText, type QueryOnlyReason } from '../dialog-text.js';
import { DEFAULT_MAX_TOOL_RESULT_CHARS } from '../../types/index.js';
import { urlScanForms } from '../../core/url-scan-forms.js';
import { ADDRESS_PART_MAX_CHARS, BASE64_RUN, hasBase64ShapedRun } from '../../core/url-data.js';
import { shellIsolation } from '../../core/shell-isolation.js';
import { applyShape } from '../../core/api-shape.js';
import type { ResponseShape } from '../../core/api-store.js';
import type { StoreRefreshOutcome } from '../../core/store-token-refresh.js';
import { accessTokenKey, hasRevokedGrant, readersRefreshSlot, recordedWrites, refreshTokenKey } from '../../core/api-store.js';
// Not from `types/index.js`: `ApiProfile` is one of the exported types that
// does not live in the barrel, which `CLAUDE.md` says to look for rather than
// assume. The barrel import typechecks as a namespace and fails on the member.
import type { ApiProfile } from '../../core/api-store.js';
import { revokedGrantMessage, tokenFingerprint } from '../../core/oauth-refresh-failure.js';
import { shapedForLog, VAULT_NAME_SHAPE, DERIVED_NAME_SHAPE, GRANT_TYPE_SHAPE, HTTP_HEADER_NAME } from '../../core/profile-value-shape.js';
import { OAUTH_PRESETS, PRESET_ID_PATTERN, builtInPresetOf, retiredPresetIdOf, connectCallText, isPresetClientSecretName, presetClientSecretGuidance, presetNotFollowed, presetParamsForModel, presetStoreHost, presetTokenHeaderName, type OAuthPreset } from '../../core/oauth-presets.js';
import { isOwnerPrincipal } from '../../core/request-principal.js';
import { DelegatedHopRefused, delegatedRedirects, httpTarget, newCorrelationId, OutwardReadUnrecorded, outwardReadRecorder } from '../../core/audit-log.js';
import type { AuditPhase } from '../../core/audit-log.js';
import { clientlessSlot, requestMatchesBase, secretsForProfile, sharesAnotherGrant, slotMayReach, unboundName, unboundNameText, withheldFrom, withheldText, type BindingCtx } from '../../core/profile-secret-view.js';
import { outsideMemberNotes, refuseMemberConnection } from '../../core/member-connection-notes.js';
import { channels } from '../../core/observability.js';
import type { ToolContext } from '../../core/tool-context.js';
import { resolveGuardedAckHosts } from '../../core/tool-context.js';
import { isFeatureEnabled } from '../../core/features.js';
import { repairStrayCloseTag } from './model-json-body.js';
import { PLAIN_QUERY_PAIR, STORE_READ_HEADERS, UNSHOWN_HEADER_VALUES, headerShowing, presetReadPost } from '../../core/preset-read-post.js';
import { fetchPinned, flattenHeaders, redirectHopHeaders, isCrossOriginHop, assertHostPolicy, refuseRedirectToStore } from '../../core/network-guard.js';
import type { EgressCall, HostPolicyContext } from '../../core/network-guard.js';
import { contractGrants } from '../permission-guard.js';
import { WRITE_POSSIBLY_LANDED_PREFIX, effectHeldNote, hostShowsStoredValue, refusedReviewedHeaders, ungrantedWriteNote, urlForNote, writeFollowedAsReadNote, writeForNote, writeForShortNote } from '../../core/write-notes.js';
import { isEndpointAcked, isVettedEgressHost } from '../../core/llm/endpoint-allowlist.js';
import { engineEnvSecretHeldAsHost, extractSecretRefNames, isProtectedSecretWrite, maskEngineEnvSecrets, SECRET_SHAPES } from '../../core/secret-store.js';
import type { SecretShape, SecretShapeKind } from '../../core/secret-store.js';
import { ToolSoftFailure } from '../../core/tool-soft-failure.js';
import {
  extractHtmlText,
  isHtmlContentType,
  DEFAULT_HTML_EXTRACT_THRESHOLD_CHARS,
  DEFAULT_HTML_EXTRACT_MAX_CHARS,
  MIN_USEFUL_EXTRACT_CHARS,
} from '../../core/html-extract.js';
import type { HtmlExtractResult } from '../../core/html-extract.js';
import { afterBlocks, joinPrompts, onBoxBlock, pv } from '../../core/prompt-value.js';
import { toolWordFrame } from '../tool-words.js';
import { BEXIO_CONTACT_MAIL_FIELDS, BEXIO_CONTACT_MAX_ADDRESSES, BEXIO_CONTACT_SEARCH_PATH, bexioContactSearchBody, bexioContactsWithAddress, type BexioContactMatch } from '../../core/bexio-contact.js';
import { PRESET_WRITE_CONTEXT, WriteContextRefused, bexioSendRecipient, bexioWriteSends, type PresetRead } from '../../core/preset-write-context.js';
import { currentCallSignal, currentCallTargetOrigin, currentCallTwins, joinCallSignal, noteApiCost, noteCallConnection, withoutConnectionStamp, noteGrantLift, noteHeldByContainment, noteOwnContainment, currentCallContainedBeyondOwn, currentCallHeldByContainment, type CallApiCost } from '../../core/call-connection.js';
import { CrossHostHopRefused, crossHostRedirectGuard, readHopsGuarded } from '../../core/read-hops.js';
import { grantIdOf } from '../../types/capability-contract.js';
import { approvalKey, approvalOrigin, normalizeApprovalHost, writeApprovalKey } from '../../core/untrusted-epoch.js';
import { SHOWN_BODY_MAX_BYTES, SHOWN_HEADER_MAX_CHARS, headersForQuestion, type UnshowableHeader, bodyFieldNames, bodyForQuestion, queryForQuestion, carriesInlineBinary, effectiveWriteMethod, overrideUnreadInPath, gateReading, isReadMethod, retargetingHeader, writeMethodsNamed, bodyOverrideUnread, writeMethodShown, writeMethodsShown, sentBytes, isOutboundEffectWrite, isOutboundEffectFieldWrite, outboundEffectOfWrite, outboundEffectReasons, goesThroughPluginDoor, doorReadReasons, pathRetargetingHeader, PLUGIN_DOOR_READ_WAY, NO_PLUGIN_DOOR_ALLOWS, pluginDoorAllowSnapshot, pluginDoorOffer, PLUGIN_DOOR_WAY, isRequestShapingHeaderName, readsAsContentType, pathForQuestion, pathHoldsSecret, pathReadable, URL_MAX_BYTES, isGraphqlEndpoint, graphqlWrite, graphqlUrlWrites, urlQueryStrings, queryReadings, queryKeyName, jsonObjectNotGraphql, type BodyReadings } from '../../core/outbound-write.js';
import { inSessionPromptChain } from '../../core/prompt-chain.js';
import { graphqlDocumentOnlyReads } from '../../core/graphql-read.js';
import { shopifyAdminApiVersion, shopifyGraphqlEndpoint } from '../../core/shopify-graphql.js';
import { clearanceRefusalCause, clearanceRefusalText, CONNECTION_ERASING, isShopifyAdminUrl, normalizeHostForMatch, SHOPIFY_NOT_CLEARED, SHOPIFY_NOT_SET_UP, SHOPIFY_SELF_HOSTED, SHOPIFY_UNCONFIRMED, STORE_HOST_CHANGED, STORE_SECOND_CONNECTION, storeClearanceHeld, storeSetupRefusal, type StoreAttachRefusal } from '../../core/shopify-host.js';
import { mintStoreExchangePass, mintStorePass, STORE_CREDENTIAL_HEADERS, STORE_EXCHANGE_PATH, namesShopifyWebhook, storeOriginOf, translationWriteReading, type StorePass } from '../../core/store-pass.js';
import type { VerifiedStoreCallback } from '../../core/oauth-callback-hmac.js';
import { bulkPlanLockedFor, planWayFor } from '../../core/bulk-plan-model-lock.js';
import { chatIsContained, containedCallRefusal, containedStoreScopesAllowed, containedStoreWrite, containerOf, scopesBeyondContained, CONTAINED_WRITE_REFUSAL_AT_SEND, StoreAttachHostError, type ContainedConnection, type ContainedRefusal, type StoreAttachHostRefusal, type StoreContainer } from '../../core/containment.js';
import { controlPlaneFromEnv } from '../../core/exact-clearance.js';
import { carriesAddress, hostTargets, normalizeHostName, type SendTarget } from '../../core/send-target.js';
import { timingSafeEqual } from 'node:crypto';
import { mayHoldVaultValue } from '../../core/allowed-targets.js';

// Network policy (`networkPolicy`, `allowedHosts`, `allowedWildcards`),
// HTTPS-enforcement (`enforceHttps`), and cross-session rate limits
// (`rateLimitProvider`, `hourlyRateLimit`, `dailyRateLimit`) live on
// ToolContext. Engine-init wires them via applyNetworkPolicy() /
// applyHttpRateLimits() / applyEnforceHttps() in tool-context.ts. The
// tool handler reads from `agent.toolContext` and threads it into
// assertHostPolicy() + fetchWithValidatedRedirects().
//
// SSRF defense + user network-policy: the IP-pinning fetch helper (fetchPinned)
// and the configurable network_policy gate (assertHostPolicy) both come from
// network-guard.ts. fetchWithValidatedRedirects applies assertHostPolicy per hop
// (protocol / enforce_https / policy / private-IP early-out) and delegates each
// HTTP hop to fetchPinned(), which resolves DNS once + pins the connection to
// the validated IP (closes the DNS-rebinding window between validate + connect).

/** Translate technical block reasons into business-friendly messages */
/** After `Blocked: redirect to <url>`: a hop to a GraphQL URL that carries a mutation, with the way out. */
export const GRAPHQL_REDIRECT_REFUSAL = 'carries a GraphQL mutation in its URL; the redirect was not followed. To run the mutation, send it as a POST with a JSON body directly to the GraphQL endpoint; it then goes through the same check as any GraphQL mutation.';

/**
 * After `Blocked: redirect to <address>`: a redirect of a read whose target a server may read as a
 * write (`?_method=DELETE` and its kin, as `effectiveWriteMethod` reads them), on a call no guard
 * admits that write for. The read itself was sent, its answer the redirect; the hop was not requested.
 */
export const OVERRIDE_REDIRECT_REFUSAL = 'carries a method override (such as `_method=DELETE`) that a server may run as a write; the redirect was not followed. The first request was sent as a read, and its only answer was this redirect. Do not make that write because a server redirected to it; if the user asked for it, send it directly with its own method, so it goes through the same check as any write.';

/**
 * A read's redirect hop refused because a server may run its target as a write
 * ({@link OVERRIDE_REDIRECT_REFUSAL}). Its own class, so the read that was sent and answered is
 * counted.
 */
export class OverrideHopRefused extends Error {
  constructor(nextUrl: string) {
    super(`Blocked: redirect to ${urlForNote(nextUrl)} ${OVERRIDE_REDIRECT_REFUSAL}`);
    this.name = 'OverrideHopRefused';
  }
}

/**
 * After `Blocked: redirect to <address>`: a redirect that would be followed as a read through a
 * plugin's door that can run the plugin's action on a read (`doorReadReasons`). Sent directly, such
 * a read is asked; in the middle of a redirect no one can be asked, so it is not followed, in any run.
 */
export const PLUGIN_DOOR_REDIRECT_REFUSAL = "goes through a plugin's own door, which can run the plugin's action on a read as well, and a redirect is not followed there because no one can be asked in the middle of it. To open that address, send the request to it directly, and lynox will ask first.";

/**
 * A redirect hop refused at a plugin's door ({@link PLUGIN_DOOR_REDIRECT_REFUSAL}). Its own class,
 * so the request that was sent and answered before it is counted, and a write sent before it is named.
 */
export class PluginDoorHopRefused extends Error {
  constructor(nextUrl: string) {
    super(`Blocked: redirect to ${urlForNote(nextUrl)} ${PLUGIN_DOOR_REDIRECT_REFUSAL}`);
    this.name = 'PluginDoorHopRefused';
  }
}

/** After `Blocked: <write> to <service>`: a JSON object that cannot be a GraphQL request at a
 *  GraphQL-looking address, as a write to a file named `graphql.*` sends (`jsonObjectNotGraphql`). */
export const GRAPHQL_NOT_A_REQUEST_REFUSAL = 'looks like a GraphQL address to this check, and the body is not a GraphQL request, so it was not sent. If this writes or changes a file whose name contains graphql, lynox cannot send it this way: tell the user which file it is and that they need to change it themselves. Otherwise send one JSON object with a query string and Content-Type: application/json.';

/** After `Blocked: <write> to <service>`: a GraphQL request to a Shopify store that names a
 *  translation writer in one of its layers (`translationWriteReading`). */
export const SHOPIFY_TRANSLATION_WRITE_REFUSAL = 'may write or remove a translation in the store, in its document, its variables or a mutation it passes on. lynox does not send such a request, with or without a yes, so nothing was sent. Stop here and do not try another way to write translations. Tell the user that lynox cannot write translations to their store.';

/** After `Blocked: <write> to <service>`: a GraphQL request to a Shopify store whose escapes this
 *  check cannot read to their end (`translationWriteReading`), so it cannot tell whether it writes
 *  a translation. */
export const SHOPIFY_UNREADABLE_WRITE_REFUSAL = 'holds escapes this check cannot read to their end (nested too many layers deep, or a block string with a backslash in it), so it cannot tell whether the request writes a translation, and nothing was sent. Send it again with the text written out, without escapes nested in escapes and without block strings.';

/**
 * A request to a Shopify store that names a webhook, in its address or in any layer of its body
 * (`webhookSubscriptionReading`). A subscription decides where the store sends its events, so one
 * an agent set up would send them on to any address a text it read chose; its list carries the
 * route tokens of the owner's triggers. The instance manages its own subscriptions, for the
 * webhook triggers the owner sets up, and nothing else does. The text names where the owner sets
 * them up, by the names of the app's menu and tab.
 */
export const SHOPIFY_WEBHOOK_REFUSAL = 'Blocked: this request to the store names a webhook or a webhook subscription. lynox does not send such a request, with or without a yes, so nothing was sent. Do not try another way. Tell the user that lynox does not send such a request, and that webhook triggers are set up by the owner in lynox under Automation → Triggers.';

/** The check itself lives beside the body reading it uses (`store-pass.ts`), so the bulk client runs it too. */
export { namesShopifyWebhook };

function friendlyBlockMessage(technical: string): string {
  if (technical.includes('private IP')) return 'That address points to an internal network and cannot be reached.';
  if (technical.includes('enforce_https')) return 'Only secure HTTPS connections are allowed. HTTP is disabled.';
  if (technical.includes('unsupported protocol')) return 'Only HTTP and HTTPS connections are supported.';
  // This string is what the MODEL reads back as the tool result, so it teaches a
  // rule. "Network access is disabled" taught the wrong one: it describes the
  // machine, while the policy only covers this tool — the engine's own outbound
  // paths and anything a shell command starts are outside `network_policy`. A
  // model that believes the machine is offline either gives up on work it could
  // legitimately do, or tries another route, succeeds, and learns that the stated
  // policy is decorative. Naming the scope avoids both without advertising a way
  // around it.
  if (technical.includes('network_policy=deny-all')) return 'Network access is disabled for this tool in the current security mode.';
  if (technical.includes('guarded egress policy')) return 'That server is not reachable under the current egress policy. Connect it as an API via api_setup, or ask your operator to allow it.';
  if (technical.includes('unrecognised egress policy')) return 'Network access is blocked by an unrecognised egress policy configuration.';
  if (technical.includes('allow-list')) return 'That server is not in the allowed list for this security mode.';
  if (technical.includes('too many redirects')) return 'The server redirected too many times. The URL may be incorrect.';
  if (technical.includes('hourly')) return 'Hourly request limit reached. Try again later.';
  if (technical.includes('daily')) return 'Daily request limit reached. Try again tomorrow.';
  return technical;
}

/**
 * A block the agent must READ — recorded in the ledger as a failure all the same.
 *
 * ## Why a returned block became a thrown one
 *
 * The handler declines a request in fourteen places and RETURNED the refusal as
 * an ordinary string, because the model has to read it and adapt (retry another
 * host, ask the operator, give up on that branch). `agent.ts` books a returned
 * string as a success and writes an EMPTY `output_json`, and
 * `getToolStats` derives its `error_count` from that field
 * (`output_json != '' AND != '{}'`) and reads no other column for it. So a
 * blocked call was, in that view, byte-for-byte a successful call that had
 * nothing to say.
 *
 * That is not a cosmetic defect. Measured on a real thread (in our own use, 2026-08-23):
 * an agent asked to read a PUBLIC repository hit a guarded block on
 * `api.github.com`, saw no failure anywhere, and reported the repository as
 * non-existent — a fact-claim built on a refusal it could not perceive. It then
 * proposed spawning six to eight sub-agents onto an analysis with no codebase.
 * The same defect had already been observed ten days earlier, on the same
 * instance, in the same shape: eight egress blocks at 0–2 ms, every one with an
 * empty output field, none counted. It was written down and not fixed, and it
 * cost the same user a second time.
 *
 * `ToolSoftFailure` is the existing mechanism for exactly this (core#1259): the
 * payload takes the ordinary result path — masked, injection-scanned, truncated,
 * NOT marked `is_error` — while the reason lands in `output_json`, where the
 * counter can see it.
 *
 * What changes is the ledger and the diagnostics channel, not the conversation:
 * `toolEnd` now publishes `success: false` for a refused call, which flips the
 * Bugsink breadcrumb and the debug line. Both are operator surfaces, and both
 * were previously as wrong as the ledger.
 *
 * ## The rule for a fifteenth block
 *
 * Throw, never return. The payload argument must be the string the caller would
 * otherwise have returned, so what the model reads does not change; that is what
 * keeps this an observability fix rather than a behaviour change in disguise.
 *
 * Not every refusal goes through here, and that is deliberate: the `catch` at
 * the bottom of the handler re-throws a network-layer block as an ordinary
 * `Error`, which the agent loop already books as a failure and shows the model
 * as `is_error`. Only the paths that RETURNED were silent, so only they moved.
 *
 * The `technical` reason is what an operator needs and the friendly text
 * deliberately withholds: which rule fired, and — where the rule is
 * host-specific — on which host. It is safe to record because `agent.ts` masks
 * it through `maskSecrets` and bounds it before persisting, and because the
 * input row beside it already carries the same URL.
 */
function blockedFriendly(technical: string): never {
  throw new ToolSoftFailure(friendlyBlockMessage(technical), technical);
}

/**
 * As {@link blockedFriendly}, for the refusals phrased outside
 * `friendlyBlockMessage` — the ones this handler writes itself, plus
 * `auth.refusal`, which `attachEngineManagedAuth` phrases.
 *
 * Deliberately NOT routed through `friendlyBlockMessage`: its rules match on
 * substrings, and these messages are not written to avoid them — a consent
 * refusal mentioning "this session" would be rewritten into "Request limit
 * reached for this session", which is a different and false statement. Passing
 * the message through unchanged keeps the model-visible bytes identical to what
 * the `return` produced.
 */
function blockedVerbatim(message: string): never {
  throw new ToolSoftFailure(message, message);
}

/**
 * What the model is told when a request that needed the user's yes did not get one: what
 * happened, that this request was not sent, and not to name another cause. Only a recognised no
 * says the user declined. An answer that was none of the choices, and a question nobody answered
 * (closed, timed out, withdrawn, or never shown in a run without anyone to ask), claim no decline.
 * Nothing here speaks of the token: an expiring one may have been renewed before the question.
 */
export function notAllowedRefusal(outcome: ConsentOutcome, lead: string, held = ''): string {
  const opening = /[.!?]$/.test(lead.trimEnd()) ? lead.trimEnd() : `${lead.trimEnd()}.`;
  if (outcome === 'deny') {
    return `${opening} The user declined this request when asked, so it was not sent.${held} The decline says nothing about the token or the connection. Do not name another cause. Tell the user it was not sent. Send it again only if the user asks for it.`;
  }
  if (outcome === 'unrecognised') {
    return `${opening} The request was not sent.${held} ${CONSENT_UNRECOGNISED_SENTENCE}`;
  }
  return `${opening} The request needed a yes and did not get one, so it was not sent.${held} This says nothing about the token or the connection. Do not name another cause. Tell the user it was not sent. Send it again only if the user asks for it.`;
}

/**
 * Refuse the request when its chat became contained while the call waited, by something other than
 * the call's own store request, and may not make it: the call as the model made it (another
 * service, a store write; `containedCallRefusal`), or the request as it goes out, with what the
 * engine resolved into it and the body as it is sent (`containedStoreWrite`). The call is marked,
 * so the agent answers it with the refusal's reason (`noteHeldByContainment`). Only for a call the
 * agent dispatched, which knows what it contained itself; the check before the questions holds a
 * chat contained before the call either way.
 */
function refuseIfContainedAtSend(input: HttpRequestInput, method: string, headers: Record<string, string>, body: string | undefined, planLocked: boolean): void {
  if (currentCallContainedBeyondOwn() !== true) return;
  const refusal: ContainedRefusal | null = containedCallRefusal('http_request', input, planLocked)
    ?? (containedStoreWrite(method, headers, input.url, body, gateBodyReadings(body, headers)) ? { reason: 'contained_write', text: CONTAINED_WRITE_REFUSAL_AT_SEND } : null);
  if (refusal === null) return;
  noteHeldByContainment(refusal);
  blockedVerbatim(refusal.text);
}

/** The refusal when an HTTP request limit is set but the history database that counts it did not open. */
export const HTTP_RATE_UNCOUNTED =
  'Blocked: the HTTP request limit cannot be checked, because the history database did not open when lynox started. This request was not sent, and nothing keeps it for later. No http_request call goes out until someone restarts lynox and lynox can open the history database again; the log lynox writes at start says why it could not. Do not retry and do not offer to fetch it later on your own: nothing will remind you after the restart. Tell the user it was not sent; after the restart they can ask again. Do not ask whether to try again later either; if they want that, they ask after the restart.';

/** Why a hop after a sent write was not followed, as the note after the write says it. */
const REFUSED_HOP_REASON = {
  grant: "which this run's grant does not cover",
  // Delegated access (`delegatedRedirects`): its own refusal says "nothing was sent", which
  // after a write that was sent and answered would invite the model to send it again.
  'delegated-write': 'which a server would act on as a write, and under delegated access a redirect is followed only as a read',
  unrecorded: "which could not be recorded in the instance's log as a read right now",
  // `fetchWithValidatedRedirects`: a call sends its write again on one hop at most.
  repeat: 'which would send the same write again',
  // The same cap, when the hop names another write than the one sent: "the same" would misstate it.
  another: 'which would send another write',
  // `PluginDoorHopRefused`: a read through a plugin's door is asked, and no one can be asked mid-redirect.
  'plugin-door': "which goes through a plugin's own door that can run the plugin's action on a read as well, and a redirect is not followed there",
} as const;

const CONSENT_HOP_CHECK = `Check the target system for whether the request was carried out before sending it again: sent to that address directly, it goes through its own checks there, which may ask, refuse it, or send it under an approval already given.`;
const REFUSED_HOP_CHECK = `Do not repeat the request: check the target system for whether it was carried out.`;
const FAILED_HOP_CHECK = `Check the target system for whether the write was carried out before sending it again.`;

/**
 * The write a call sent and a server answered: the call's own, or one that a redirect of a read
 * carried as a method override (`via`, the read). No `method`: an override this file cannot read,
 * which is not named.
 */
export interface SentWrite {
  method: string | undefined;
  url: string;
  via?: { method: string; url: string } | undefined;
  // The call's own write sent once more on a redirect and answered there (the cap allows one).
  // `carried`: it went as a method override on a GET, after a 301/302/303 or a change of origin
  // had turned the write into a GET. `afterOriginChange`: the hop where the origin changed, when
  // that was an earlier hop than this one.
  again?: SentAgain | undefined;
}

/** The call's own write, sent once more on a redirect (`SentWrite.again`). */
export interface SentAgain { method: string | undefined; url: string; carried?: true; afterOriginChange?: string; answered?: true }

/** Where the second sending went: `on its redirect`, or a later hop past a change of origin. */
function againWhere(again: SentAgain): string {
  const where = again.afterOriginChange === undefined
    ? 'on its redirect'
    : `on a later redirect, after the origin changed at ${urlForNote(again.afterOriginChange)}`;
  return `${sentWriteSubject(again)} ${where}${again.carried === true ? ' (a GET carrying it as a method override)' : ''}`;
}

/** How the note opens on the write that was sent: `<subject> was sent ...`. */
function sentWriteSubject(sent: { method: string | undefined; url: string }): string {
  return sent.method === undefined ? `a write to ${urlForNote(sent.url)}` : `${sent.method} ${urlForNote(sent.url)}`;
}

/** `<subject> was sent`, and the second sending when a redirect made one: the redirect that
 *  follows is the second address's answer, not the first's. */
export function sentWritePhrase(sent: SentWrite): string {
  if (sent.again === undefined) return `${sentWriteSubject(sent)} was sent`;
  return `${sentWriteSubject(sent)} was sent, then ${againWhere(sent.again)},`;
}

/** A refused hop, as the note says it when a redirect of a read carried the write. */
function overrideHopNote(sent: SentWrite & { via: { method: string; url: string } }): string {
  const carried = sent.method === undefined ? 'carried a method override this check cannot read' : 'carried it as a method override';
  return `${sentWriteSubject(sent)} was sent: a redirect of ${sent.via.method} ${urlForNote(sent.via.url)} ${carried}.`;
}

/** The failure that ended a call after its write was answered, as the generic path words it,
 *  without a leading "Blocked:" (the note says what happened) and without a closing period. */
function failureForNote(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return (raw.startsWith('Blocked:') ? friendlyBlockMessage(raw) : raw).replace(/^Blocked:\s*/, '').replace(/[\s.]+$/, '');
}

/**
 * A redirect refused, or a redirect that failed, after a write was already sent: the host received
 * the request and answered it, so the write may have happened even though the call ends refused.
 * Its own class so the handler can say that instead of "blocked", ahead of the generic rewrite.
 *
 * `failed`: following the redirect ended in an error (`cause`), the host policy of the next host
 * or the network. `redirectUrl` is then the hop where a write with a body was being followed as a
 * bodiless GET, when the failure was on that hop before it answered and the hop carried no write
 * of its own; the note then says the write was not sent there.
 */
export class RedirectRefusedAfterWrite extends Error {
  constructor(sent: SentWrite, redirectUrl: string | undefined, why: 'grant' | 'consent' | 'delegated-write' | 'unrecorded' | 'repeat' | 'another' | 'plugin-door' | 'failed' = 'grant', cause?: unknown) {
    super(`${WRITE_POSSIBLY_LANDED_PREFIX} ${refusedAfterWriteNote(sent, redirectUrl, why, cause)}`);
    this.name = 'RedirectRefusedAfterWrite';
  }
}

function refusedAfterWriteNote(sent: SentWrite, redirectUrl: string | undefined, why: 'grant' | 'consent' | 'delegated-write' | 'unrecorded' | 'repeat' | 'another' | 'plugin-door' | 'failed', cause: unknown): string {
  if (sent.via !== undefined) {
    const head = overrideHopNote({ ...sent, via: sent.via });
    if (why === 'failed') return `${head} Following the redirects after it failed: ${failureForNote(cause)}. ${FAILED_HOP_CHECK}`;
    const later = `A later redirect to ${urlForNote(redirectUrl ?? '')}`;
    return why === 'consent'
      ? `${head} ${later} needs its own approval and was not followed. ${CONSENT_HOP_CHECK}`
      : `${head} ${later}, ${REFUSED_HOP_REASON[why]}, was not followed. ${REFUSED_HOP_CHECK}`;
  }
  const head = `${sentWritePhrase(sent)} and answered with a redirect`;
  if (why === 'failed') {
    return redirectUrl === undefined
      ? `${head}, and following it failed: ${failureForNote(cause)}. ${FAILED_HOP_CHECK}`
      : `${head} to ${urlForNote(redirectUrl)}, another origin, where it was to be followed as a GET without the body, and following it failed: ${failureForNote(cause)}. ` +
        `The write was not sent there. ${FAILED_HOP_CHECK}`;
  }
  return why === 'consent'
    ? `${head} to ${urlForNote(redirectUrl ?? '')}, which needs its own approval; the redirect was not followed. ${CONSENT_HOP_CHECK}`
    : `${head} to ${urlForNote(redirectUrl ?? '')}, ${REFUSED_HOP_REASON[why]}; the redirect was not followed. ${REFUSED_HOP_CHECK}`;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** The most of a connected write's path and query the question shows as sent. */
const MAX_SHOWN_TARGET = 160;

/**
 * The refusal of a write whose headers the question cannot show, with the way out that fits. In a
 * mandate's session `secret:NAME` is refused by its name and no stored secret is sent in a header
 * at all, so the way out there is the host's API profile.
 */
function unshowableHeaderRefusal(u: UnshowableHeader, write: string, service: string, mandate: boolean): string {
  switch (u.reason) {
    case 'duplicate':
      return `Blocked: this ${write} to ${service} sets the header ${u.name} twice, under names that differ only in letter case or spacing. A server reads one of them, and the approval question could show the other. Nothing was sent. Set it once.`;
    case 'too-long':
      return `Blocked: the header ${u.name} of this ${write} to ${service} is ${u.length} characters as the approval question shows it, more than the ${SHOWN_HEADER_MAX_CHARS} it shows whole. Nothing was sent. ` +
        (mandate
          ? `Shorten it, or let this host's API profile attach the key.`
          : `Store a long key in the vault and send it as secret:NAME (the question shows it masked), let an API profile attach it, or put the value into the body.`);
    case 'name-too-long':
      // The same for owner and mandate: neither the vault nor the body shortens a name.
      return `Blocked: this ${write} to ${service} sets a header whose name is ${u.length} characters long, more than the ${SHOWN_HEADER_MAX_CHARS} the approval question shows. Nothing was sent. Use the header name the service documents.`;
    case 'escaped-secret':
      return `Blocked: the header ${u.name} of this ${write} to ${service} holds a stored secret in an encoded form, which the approval question cannot show masked. Nothing was sent. ` +
        (mandate ? STORED_SECRET_VIA_PROFILE : `Write the value plainly.`);
    case 'unreadable':
      // Refused for the owner too, unlike an unreadable body: a header the question cannot show was
      // always refused, and enough headers before it would otherwise turn that refusal into a
      // question that shows none of them.
      return `Blocked: the headers of this ${write} to ${service} are too many or too heavily encoded for the approval question to check them for a stored secret. Nothing was sent. Send fewer headers, with plain values. Do not move the encoded values to another part of the request or encode them another way. If neither is possible, tell the user that this write cannot be sent from here and has to be made directly in ${service}.`;
    case 'secret-name':
      return `Blocked: this ${write} to ${service} sets a header whose name holds a stored secret. A header name is shown in the approval question as it is. Nothing was sent. ` +
        (mandate ? STORED_SECRET_VIA_PROFILE : `Put the secret in the value, as secret:NAME.`);
  }
}

/** The way out of a mandate's write that sends a stored secret: the profile attaches its own. */
const STORED_SECRET_VIA_PROFILE = `In this session a stored secret is not sent in a body, query, header, path or host. Leave it out, or send it through this host's API profile.`;

/**
 * The profiles on the URL's host that were connected through a built-in provider (`preset_id`).
 * Every profile on the host counts, a host two profiles share included. Trailing root dots name
 * the same host to DNS and a different key to the profile map, which keeps a profile's host as
 * its `base_url` spells it; so the host is looked up as written, without the dots, and with one,
 * and a profile found under any of them counts.
 */
function presetProfilesOnHost(url: string, toolContext: ToolContext | undefined): ApiProfile[] {
  return toolContext?.apiStore ? connectedAccountProfiles(url, toolContext.apiStore) : [];
}

/** {@link presetProfilesOnHost} against a store: the profiles that make `url`'s host a connected account. */
export function connectedAccountProfiles(url: string, apiStore: NonNullable<ToolContext['apiStore']>): ApiProfile[] {
  return profilesOnHost(url, apiStore).filter((p) => p.auth?.oauth?.preset_id !== undefined);
}

/** The built-in provider whose API host `url` is on (`apiHosts`), whatever profiles exist: the
 *  same predicate a profile is held to when it is saved (`providerNotFollowed`), asked for a
 *  request that follows no provider. */
function hostClaimant(url: string): OAuthPreset | undefined {
  return providerNotFollowed({ base_url: url });
}

/**
 * {@link presetNotFollowed} as the engine asks it: a store host counts as the store provider's
 * while the store exchange is switched on ({@link shopifyExchangeSwitchOn}), read at each call.
 * The one reading for the save (`api_setup`) and the request, so the two cannot disagree.
 */
export function providerNotFollowed(profile: Parameters<typeof presetNotFollowed>[0]): OAuthPreset | undefined {
  // `undefined`, not `OAUTH_PRESETS`: the register stays the predicate's own default, as every caller had it before.
  return presetNotFollowed(profile, undefined, { storesClaimed: shopifyExchangeSwitchOn() });
}

/** Every profile on `url`'s host, as {@link presetProfilesOnHost} finds them, with or without a preset. */
function profilesOnHost(url: string, apiStore: NonNullable<ToolContext['apiStore']>): ApiProfile[] {
  const raw = new URL(url).hostname;
  const bare = raw.replace(/\.+$/, '');
  const ids = new Set<string>();
  for (const host of new Set([raw, bare, `${bare}.`])) {
    for (const id of apiStore.getHostConflict(host) ?? [apiStore.getByHostname(host)?.id]) {
      if (id !== undefined) ids.add(id);
    }
  }
  return [...ids].map((id) => apiStore.get(id)).filter((p): p is ApiProfile => p !== undefined);
}

/** Query keys a GraphQL server reads a document, its variables, its operation or a stored document
 *  from (Relay and Hot Chocolate name a persisted operation `id`; Apollo's by `persistedQuery`). */
const GRAPHQL_QUERY_KEYS = new Set(['query', 'operationname', 'operation_name', 'variables', 'extensions', 'graphql', 'id', 'documentid', 'doc_id', 'queryid', 'persistedquery', 'hash', 'sha256hash']);

/**
 * Whether the query strings of a GraphQL write carry nothing but the credential an API profile
 * on the host declares to go there (`auth.type: 'query'`, Contentful's `?access_token=`): one pair
 * in the URL's own query string and none a decoded `?` in the path makes, under the name the
 * profile declares (`key` when it names none), in every reading a server may make of it
 * (`queryReadings`), and that name none a GraphQL server reads a document from. Anything else
 * there may be run instead of the body, so it stays refused.
 */
function onlyProfileQueryCredential(url: string, toolContext: ToolContext | undefined): boolean {
  if (!toolContext?.apiStore) return false;
  const declared = profilesOnHost(url, toolContext.apiStore)
    .filter((p) => p.auth?.type === 'query')
    .map((p) => p.auth?.query_param ?? 'key');
  const strings = urlQueryStrings(url);
  if (strings.length !== 1) return false;
  return queryReadings(strings[0]!).every((params) => {
    const pairs = [...params];
    return pairs.length === 1 && declared.includes(pairs[0]![0]) && !GRAPHQL_QUERY_KEYS.has(queryKeyName(pairs[0]![0]));
  });
}

/** Write approvals denied in a tool batch, keyed by the batch's identity (`IAgent.approvalBatch`):
 *  a call of the same batch that waited on that question is refused without asking again. */
const deniedInBatch = new WeakMap<object, Set<string>>();
/** In-flight consent questions of a tool batch, keyed like `deniedInBatch`, by the question:
 *  parallel calls with the same question share one answer instead of asking twice. */
const pendingInBatch = new WeakMap<object, Map<string, Promise<ConsentOutcome>>>();
/** Write approvals given in a tool batch, keyed like `deniedInBatch`: per question, how many sends
 *  are left. An Allow adds as many as its question named and each send takes one, so an Allow
 *  never covers a call of another batch or a send more than it named. */
const approvedInBatch = new WeakMap<object, Map<string, number>>();
const MAX_REDIRECTS = 5;
const DEFAULT_RESPONSE_BYTES = 100_000;

// Safety-net response shaping: when an API profile defines NO `response_shape`
// and the parsed JSON is large, apply a generic structural cap so an unshaped
// heavy API (DataForSEO, Stripe list endpoints, ...) can't silently inject tens
// of KB into the context — which then re-bills via the prompt cache on every
// subsequent turn. Falls back to the raw body on any error; never worse than
// the unshaped response. Below the threshold the raw body is returned untouched.
const DEFAULT_SHAPE_THRESHOLD_CHARS = 30_000;
const DEFAULT_LARGE_RESPONSE_SHAPE: ResponseShape = {
  kind: 'reduce',
  max_array_items: 25,
  max_string_chars: 1_000,
  max_chars: 24_000,
};
// JSON bodies get a higher read ceiling than the raw-text limit: the shaping
// pass (explicit profile shape OR the safety-net cap) reduces them back down to
// a few KB, so byte-truncating a large JSON to invalid mid-cut text BEFORE it
// can be parsed + shaped would defeat the cap on exactly the heavy API pulls
// (e.g. DataForSEO bulk keyword data, routinely >100KB) that motivate it. Only
// applied when the user hasn't pinned an explicit `http_response_limit`. A
// keywords_for_keywords answer on broad seed terms came to 2.2MB, past the
// earlier 2MB, and then nothing was shaped at all; a JSON past this ceiling
// still comes back raw, with a note in front.
const JSON_SHAPE_READ_CEILING = 8_000_000;

function shouldRewriteToGet(status: number, method: string): boolean {
  if (status === 303) return method !== 'GET' && method !== 'HEAD';
  return (status === 301 || status === 302) && method !== 'GET' && method !== 'HEAD';
}

/** Same scheme and port, so the same service on a host whose name was already compared.
 *  The one exception is plain http on its default port upgraded to https on its own. The
 *  asked URL is http or https (the host policy admits nothing else), and https on the default
 *  port already matched above, so the default ports are all that is left to check. */
function sameServiceOnHost(asked: URL, next: URL): boolean {
  if (asked.protocol === next.protocol && asked.port === next.port) return true;
  return asked.port === '' && next.protocol === 'https:' && next.port === '';
}

/** The same request target: origin, path and query. A fragment is never sent. */
function sameTarget(a: string, b: string): boolean {
  const x = new URL(a);
  const y = new URL(b);
  return x.origin === y.origin && x.pathname === y.pathname && x.search === y.search;
}

/**
 * The hops that answered before a redirect ride ended in an error, first to last: every request a
 * server received, the first included. A refusal after one of them ends the call, and the call
 * still counts the request a priced API answered (the cost in the `http_request` handler).
 */
const answeredHops = new WeakMap<object, readonly string[]>();

/** {@link answeredHops} for an error a redirect ride threw; empty for any other. */
export function answeredHopsOf(err: unknown): readonly string[] {
  return typeof err === 'object' && err !== null ? answeredHops.get(err) ?? [] : [];
}

export async function fetchWithValidatedRedirects(
  url: string,
  init: RequestInit,
  // Which egress surface this ride is, AND the allowance it is entitled to —
  // REQUIRED so the `guarded` policy can open discovery reads while gating
  // full-control targets and admitting a connector to its own hosts (no safe
  // default). Re-applied per redirect hop, so an allowed host cannot 302 to a
  // forbidden one on any surface.
  call: EgressCall,
  // Only the host-policy fields are read here. Typed as the narrow structural
  // interface rather than ToolContext so a connector caller — which holds a
  // policy, not a tool context — can pass one without inventing the rest.
  ctx?: HostPolicyContext | undefined,
  // Slice B: for a capability-contract-governed write, every redirect hop must
  // ALSO stay within the contract — `isDangerous`/the consent gate only saw the
  // ORIGINAL url, so without this a 307/308 to another (network-allow-listed)
  // host would carry the POST body past the contract's host/path pin (S1).
  // Returns true if the hop is permitted. Omitted for non-contract calls (no
  // redirect-behaviour change).
  //
  // `'consent'` refuses the hop as one that needs its own approval (an interactive write whose
  // target the approval did not show), with the note that says so; `false` refuses it as
  // outside the contract.
  redirectGuard?: ((nextUrl: string, method: string) => boolean | 'consent') | undefined,
  // An engine-attached credential header whose name is NOT in the fixed
  // cross-origin drop set. `CROSS_ORIGIN_DROP_HEADERS` covers Authorization,
  // Cookie and the common `X-Api-Key`/`X-Auth-Token` spellings, but an
  // `auth.type: 'header'` profile names its own slot — `Private-Token`,
  // `X-Shopify-Access-Token`, anything — and the engine now fills it from the
  // vault on every request. One 302 off the accepted host would otherwise replay
  // that credential to the new origin, and it is exempt from the egress scan
  // precisely because the engine put it there.
  extraCredentialHeader?: string | undefined,
  // True for a header value that carries a resolved secret. On a cross-origin hop such a
  // header is dropped whatever it is called: the fixed credential set below cannot know a
  // header name the caller chose, and the secret was bound to the FIRST host only.
  carriesSecret?: ((value: string) => boolean) | undefined,
  // Returns the FINAL hop alongside the response. Callers need the URL, not
  // just the bytes: cost attribution profiles by hostname, and link extraction
  // resolves relative hrefs against it and filters on its origin — so handing
  // back the REQUESTED url lets one 302 to an attacker attribute the attacker's
  // paths to the origin the agent trusts, which it will then call WITH the
  // credentials that origin's api_profile carries. `response.url` cannot serve
  // here: fetchPinned constructs its Responses, so that field is always empty.
  //
  // Called for every redirect hop the guards above let through, with the method and headers it
  // is about to be requested with, before it is requested. What it throws stops the call there: a delegated
  // session's reader records each hop it follows as a read of its own, and does not follow a
  // hop it cannot record (`outwardReadRecorder`).
  onRedirect?: ((nextUrl: string, method: string, headers: Record<string, string>) => void) | undefined,
  // The store pass this request was minted (`core/store-pass.ts`). `fetchPinned` checks it on
  // every hop, so a redirect out of the verified store or out of `/admin/` is refused there
  // rather than followed with the credential stripped or kept.
  pass?: StorePass | undefined,
  // Called once, before it is requested, with the write a redirect of a READ carries as a method
  // override: the call's own method then says nothing about what reached a server, and a caller
  // that words a stop or a timeout by that method would call the request safe to repeat.
  onOverrideWrite?: ((write: SentWrite) => void) | undefined,
  // Called before it is requested with the hop the call's own write is sent again on, and again
  // once that hop answered (`answered`): a stop or a timeout after it names the second sending too.
  onSendAgain?: ((again: SentAgain) => void) | undefined,
  // `writeFollowedAsRead`: the first hop at which a write with a body was turned into a GET
  // because the origin changed. The write was not sent there, and the response is that GET's —
  // unless a GET from there on carried an override (`sent.again.carried`), which a server may run.
  // `sent`: the write this call sent and a server answered, with a second sending on a redirect.
  // `answered`: every hop a server answered, first to last, the final one included.
): Promise<{ response: Response; finalUrl: string; answered: readonly string[]; writeFollowedAsRead?: string; sent?: SentWrite }> {
  let currentUrl = url;
  let method = (init.method ?? 'GET').toUpperCase();
  const originalMethod = method;
  let body = init.body;
  let writeFollowedAsRead: string | undefined;
  let writeSentAgain = false;
  // The hop the call's own write is sent again on, until that hop answers (`SentWrite.again`).
  let pendingAgain: SentAgain | undefined;
  // Carried explicitly so credential headers (incl. the engine-attached OAuth2
  // Bearer) can be dropped on a cross-origin hop (mirror fetch()); see
  // redirectHopHeaders.
  let headers = flattenHeaders(init.headers);
  // The write this call sent, once a server answered it: the call's own, or the one a redirect of
  // a read carried as a method override (`overrideHop`, admitted and not yet answered). Every
  // refusal and failure after that says the write may have landed. The call's own is named as
  // the call sent it; a read with an override of its own is named by what a server reads.
  const callWrite = effectiveWriteMethod(method, headers, url, typeof body === 'string' ? body : undefined);
  const ownWrite: SentWrite | undefined = isWriteMethod(originalMethod)
    ? { method: originalMethod, url }
    : callWrite === null || isWriteMethod(callWrite) ? { method: callWrite ?? undefined, url } : undefined;
  let overrideHop: SentWrite | undefined;
  let sent: SentWrite | undefined;
  // The write last sent, by the method a server reads (`effectiveWriteMethod`; `null` for an
  // override this file cannot read), for the cap's "the same write again".
  let lastWrite: string | null | undefined = ownWrite === undefined ? undefined : callWrite;
  // The hop a write with a body was turned into a bodiless GET for, while that GET has no answer
  // yet and carries no write of its own: only a failure there is one where the write "was not
  // sent". A failure further on, or on a hop that kept an override, is worded without it.
  let unansweredDowngrade: string | undefined;
  // Every hop a server answered, for the error that ends the ride (`answeredHopsOf`).
  const answered: string[] = [];

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    try {
      assertHostPolicy(currentUrl, call, ctx);
      const requestInit: RequestInit = {
        ...init,
        method,
        headers,
      };
      if (body !== undefined) {
        requestInit.body = body;
      } else {
        delete (requestInit as { body?: unknown }).body;
      }
      // fetchPinned does the DNS-resolve + IP validation + connection-pinning in
      // one shot — no rebind window between validate and connect.
      // A hop to a store, from a request that was not one, is a redirect the engine does not follow.
      if (redirects > 0 && pass === undefined) refuseRedirectToStore(currentUrl);
      const response = await fetchPinned(currentUrl, requestInit, pass);
      answered.push(currentUrl);
      sent ??= ownWrite ?? overrideHop;
      if (pendingAgain !== undefined && sent !== undefined) sent = { ...sent, again: pendingAgain };
      if (pendingAgain !== undefined) onSendAgain?.({ ...pendingAgain, answered: true });
      pendingAgain = undefined;
      unansweredDowngrade = undefined;

      if (!REDIRECT_STATUSES.has(response.status)) {
        return {
          response,
          finalUrl: currentUrl,
          answered: [...answered],
          ...(writeFollowedAsRead === undefined ? {} : { writeFollowedAsRead }),
          ...(sent === undefined ? {} : { sent }),
        };
      }

      const location = response.headers.get('location');
      if (!location) {
        throw new Error(`Blocked: redirect without location header (${response.status})`);
      }
      if (redirects === MAX_REDIRECTS) {
        throw new Error(`Blocked: too many redirects (>${MAX_REDIRECTS})`);
      }

      const nextUrl = new URL(location, currentUrl).toString();
      if (shouldRewriteToGet(response.status, method)) {
        method = 'GET';
        body = undefined;
      }
      // Drop credential headers before a cross-origin hop (mirror fetch()) so the
      // OAuth2 Bearer / Authorization / Cookie is not replayed off-origin.
      headers = redirectHopHeaders(headers, currentUrl, nextUrl, extraCredentialHeader);
      if (carriesSecret && isCrossOriginHop(currentUrl, nextUrl)) {
        headers = Object.fromEntries(Object.entries(headers).filter(([, v]) => !carriesSecret(v)));
      }
      // A 307/308 preserves the method + body — drop the body too on a cross-origin
      // hop (e.g. an api_setup OAuth client_secret POST whose token_url issues an
      // open redirect), degrading to a bodyless GET like the 301/302/303 path.
      if (body !== undefined && isCrossOriginHop(currentUrl, nextUrl)) {
        if (isWriteMethod(method)) {
          writeFollowedAsRead = nextUrl;
          unansweredDowngrade = nextUrl;
        }
        method = 'GET';
        body = undefined;
      }
      // A GraphQL endpoint runs a mutation it finds in the URL's `query`, for a GET as for a write,
      // and a request that carries one is refused before it goes out (`graphqlUrlWrites`). A hop
      // is held to the same, whatever guard the call has: a read has none, and a redirect would
      // otherwise run the mutation without a question.
      if (isGraphqlEndpoint(nextUrl) && graphqlUrlWrites(nextUrl)) {
        if (sent !== undefined) throw new RedirectRefusedAfterWrite(sent, nextUrl, 'consent');
        throw new Error(`Blocked: redirect to ${urlForNote(nextUrl)} ${GRAPHQL_REDIRECT_REFUSAL}`);
      }
      const verdict = redirectGuard ? redirectGuard(nextUrl, method) : true;
      if (verdict !== true) {
        // Decided on the write that was SENT, not on `method`: after a 303 (or a cross-origin
        // hop) `method` is already GET, and a POST that reached the host would then read as a
        // read that was merely redirected.
        if (verdict === 'consent' || sent !== undefined) {
          throw new RedirectRefusedAfterWrite(sent ?? { method: originalMethod, url }, nextUrl, verdict === 'consent' ? 'consent' : 'grant');
        }
        throw new Error(`Blocked: redirect to ${new URL(nextUrl).hostname} is outside the workflow's capability-contract`);
      }
      // A hop that keeps a write (307/308, a bodiless write, an override that rides along) sends
      // it again. A call does that on one hop at most, whichever guard admitted it: `/items` to
      // `/items/` is one, a second is a loop. A hop to the very target it came from is a retry,
      // not a move, and is not followed at all. A method this file cannot read counts as a write.
      const hopWrite = effectiveWriteMethod(method, headers, nextUrl, typeof body === 'string' ? body : undefined);
      // The hop as its notes name it: the gate's reading, except that a body whose method cannot
      // be read is named by the write the request names, not by the strongest one it is gated
      // as (`bodyOverrideUnread`). For the notes only; every decision reads `hopWrite`.
      const hopShown = hopWrite !== null && bodyOverrideUnread(method, headers, nextUrl, typeof body === 'string' ? body : undefined)
        ? writeMethodShown(method, headers, nextUrl, typeof body === 'string' ? body : undefined)
        : hopWrite;
      if (hopWrite === null || isWriteMethod(hopWrite)) {
        // A read turns into a write on this hop only where a guard admitted it. `http_request`
        // reads a contract only for a write, so for a read it passes no guard that could, and no
        // other caller does either. Without one nobody was asked, so the hop is not requested:
        // following it would send the write without a question. A method this file cannot read
        // counts as one.
        // The caller's own hop check speaks first, with its own words (a delegated session's, a
        // discovery read's); nothing was sent on this call but the read, so its refusal is passed
        // on as it is.
        if (ownWrite === undefined && redirectGuard === undefined) {
          onRedirect?.(nextUrl, method, headers);
          throw new OverrideHopRefused(nextUrl);
        }
        if (writeSentAgain || sameTarget(currentUrl, nextUrl)) {
          // "The same" against the last write sent, as a server reads it (overrides included).
          throw new RedirectRefusedAfterWrite(sent ?? { method: originalMethod, url }, nextUrl, hopWrite === lastWrite ? 'repeat' : 'another');
        }
        writeSentAgain = true;
        lastWrite = hopWrite;
        if (ownWrite === undefined) {
          overrideHop = { method: hopShown ?? undefined, url: nextUrl, via: { method: originalMethod, url } };
          onOverrideWrite?.(overrideHop);
        } else {
          // A hop that requests a GET (a 301/302/303, or a change of origin) sends the write only
          // as an override that GET carries. A HEAD keeps its method on a redirect and is not one.
          pendingAgain = {
            method: hopShown ?? undefined,
            url: nextUrl,
            ...(method === 'GET' ? { carried: true as const } : {}),
            ...(writeFollowedAsRead === undefined || writeFollowedAsRead === nextUrl ? {} : { afterOriginChange: writeFollowedAsRead }),
          };
          onSendAgain?.(pendingAgain);
        }
        unansweredDowngrade = undefined;
      }
      try {
        onRedirect?.(nextUrl, method, headers);
      } catch (err) {
        // The hop's own refusal speaks of the hop alone. A call that has sent a write already
        // must say so, as the guard's refusal above does.
        if (sent === undefined) throw err;
        if (err instanceof DelegatedHopRefused) throw new RedirectRefusedAfterWrite(sent, nextUrl, 'delegated-write');
        if (err instanceof OutwardReadUnrecorded) throw new RedirectRefusedAfterWrite(sent, nextUrl, 'unrecorded');
        if (err instanceof PluginDoorHopRefused) throw new RedirectRefusedAfterWrite(sent, nextUrl, 'plugin-door');
        throw err;
      }
      currentUrl = nextUrl;
    } catch (err) {
      // Anything else that ends the call after a write was answered (the next host's policy, the
      // network, a redirect without a target) ends it with the note as well: the generic error
      // alone reads as "nothing happened". An abort is the caller's own limit and keeps its form.
      if (answered.length > 0 && typeof err === 'object' && err !== null) answeredHops.set(err, [...answered]);
      if (sent === undefined || err instanceof RedirectRefusedAfterWrite || init.signal?.aborted === true) throw err;
      const failed = new RedirectRefusedAfterWrite(sent, sent.via === undefined ? unansweredDowngrade : undefined, 'failed', err);
      answeredHops.set(failed, [...answered]);
      throw failed;
    }
  }

  throw new Error('Blocked: redirect handling failed');
}

export async function readBodyLimited(response: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) {
    return { text: '', truncated: false };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      const remaining = maxBytes - bytes;
      if (remaining <= 0) {
        truncated = true;
        break;
      }

      if (value.byteLength <= remaining) {
        bytes += value.byteLength;
        text += decoder.decode(value, { stream: true });
      } else {
        bytes += remaining;
        text += decoder.decode(value.subarray(0, remaining), { stream: true });
        truncated = true;
        break;
      }
    }

    text += decoder.decode();
    if (truncated) {
      try {
        await reader.cancel();
      } catch {
        // Ignore cancellation failures.
      }
    }
    return { text, truncated };
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Best-effort cleanup.
    }
  }
}

// A write approval lives with the tool batch it was given in (`approvedInBatch`), so it never
// reaches another batch, let alone another conversation. The consent questions are asked one at
// a time on the Session's prompt chain (`core/prompt-chain.ts`: the PromptStore holds one pending
// prompt per Session), and parallel calls of one batch with the same question share its answer
// (`pendingInBatch`).
/**
 * The undo class of a method's effect on the remote; `null` for the two methods this
 * tool treats as reads.
 *
 * ONE source for two questions that used to be two separate literals in this file: the
 * `undo` class this tool declares, and the method set the consent path plus the
 * request-body secret scan read.
 *
 * What that does and does NOT buy: the two answers are the same BY DERIVATION, so they
 * cannot be edited apart. Nothing stops a future change from writing a second copy of
 * the classification and reading that instead. A copy that re-enumerates the WRITES is
 * caught — it disagrees on every verb outside the enum, and the unknown-verb witness in
 * `http.test.ts` asserts that disagreement at all three sites that read it. A
 * byte-identical copy is not catchable by any test; refusing that one needs a guard over
 * the source, and there is none here.
 *
 * PUT/PATCH overwrite a resource that a prior GET can image, so they are `restorable`.
 * POST is `none`: it is as often an RPC (send, charge, trigger) as a create, and only the
 * response can tell — a POST that returned a created id is compensatable per TARGET,
 * which is the bulk ledger's call, not this declaration's. DELETE is `none`: re-creating
 * a remote resource from its image is not generally possible (the id is the server's).
 */
export function undoClassFor(method: string): 'restorable' | 'none' | null {
  const m = method.toUpperCase();
  // The READS are enumerated, not the writes. Two methods get `null`; everything else gets
  // at least `none` — it may have done something, and putting it back is not ours to
  // promise. (`types/tools.ts` defines the per-input `null` as "an input with no effect".)
  //
  // Enumerating the writes instead left `null` carrying two claims, "a read" and "a verb I
  // do not know", and handed the second one the first one's answer. Since the gate below
  // reads "has an undo class", an unknown verb was then not a write and needed no consent.
  //
  // Why THESE two, and not the four the HTTP spec calls safe: these are the two the schema
  // offers as reads. A verb that is not offered needs no classification here, and the
  // conservative answer for it is the gated one. So this list is "what this tool reads",
  // NOT "what cannot have an effect" — it does not claim to be complete, and adding a
  // method to the enum is a decision the schema test asks for by name.
  if (isReadMethod(m)) return null;
  if (m === 'PUT' || m === 'PATCH') return 'restorable';
  return 'none';
}

/**
 * A method this tool must not send without consent: everything `undoClassFor` gives an
 * undo class, which after the polarity above means everything except the two reads.
 *
 * Read by both gates below, so the set they apply and the set this tool declares as
 * having an undo class are the same set by construction rather than by agreement.
 *
 * Deliberately WIDER than "changes state on the remote", and the difference is the point:
 * for a verb the classifier does not know, we do not know that it changes anything — only
 * that we cannot rule it out. The name `isWriteMethod` IS that stronger claim and is kept
 * for continuity; read it as "not known to be a read", and resist narrowing it back to the
 * verbs we are sure about, because the write set is the open one.
 */
export function isWriteMethod(method: string): boolean {
  return undoClassFor(method) !== null;
}

/**
 * A read whose redirect carried a write as a method override (`onOverrideWrite`): the read's
 * own method says nothing about what reached a server, so a stop or a timeout says so instead of
 * calling the read safe to repeat.
 */
function carriedWriteWarning(carried: SentWrite): string {
  const via = carried.via === undefined ? '' : ` of ${carried.via.method} ${urlForNote(carried.via.url)}`;
  return `A redirect${via} carried ${sentWriteSubject(carried)} as a method override, which may already have reached the server and taken effect — check the result there before sending the request again.`;
}

/**
 * The message for a request that ran out of time. A request that can change something on the
 * other side — any method but GET and HEAD — may have been received and carried out before the
 * time ran out, and "timed out" alone reads as "did not happen". For a POST or PATCH, sending it
 * again can do it twice; PUT and DELETE are meant to be safe to repeat, but only if the server
 * keeps to that, so they are warned the same way. When the response headers had already arrived
 * (`answeredStatus`, from the final hop after any redirect) and only the body stalled, the
 * request certainly reached a server — a redirect is itself an answer to it.
 */
export function httpTimeoutMessage(timeoutMs: number, method: string, wallClock: boolean, answeredStatus?: string, carried?: SentWrite, again?: SentAgain): string {
  const base = `HTTP request timed out after ${timeoutMs}ms${wallClock ? ' (wall clock)' : ''}`;
  const verb = method.toUpperCase();
  const read = answeredStatus === undefined ? '' : ` while reading the response; the server had already answered ${answeredStatus}`;
  if (isReadMethod(verb) && carried !== undefined) return `${base}${read}. ${carriedWriteWarning(carried)}`;
  if (isReadMethod(verb)) return `${base}${read}`;
  const landed = answeredStatus === undefined
    ? `The ${verb} may still have reached the server and taken effect`
    : `The ${verb} reached the server`;
  return `${base}${read}. ${landed}${againNote(again)} — check the result there before sending it again.`;
}

/**
 * The message for a request ended because its run was stopped. The same split as
 * {@link httpTimeoutMessage}: only GET and HEAD count as reading, and every other method —
 * one this file does not know included — may have reached the server, since the stop says
 * nothing about how far the request had got.
 */
export function httpStoppedMessage(method: string, answeredStatus?: string, carried?: SentWrite, again?: SentAgain): string {
  const verb = method.toUpperCase();
  const base = `HTTP request stopped because the run was stopped`;
  const read = answeredStatus === undefined ? '' : ` while reading the response; the server had already answered ${answeredStatus}`;
  if (isReadMethod(verb) && carried !== undefined) return `${base}${read}. ${carriedWriteWarning(carried)}`;
  if (isReadMethod(verb)) return `${base}${read}. It only reads, so it can simply be repeated.`;
  const landed = answeredStatus === undefined
    ? `The ${verb} may already have reached the server and taken effect`
    : `The ${verb} reached the server`;
  return `${base}${read}. ${landed}${againNote(again)} — check the result there before sending it again.`;
}

/** A write the call sent a second time (`onSendAgain`): it is named, so the count of sendings
 *  is not one too low, and said as answered once its hop answered. */
function againNote(again: SentAgain | undefined): string {
  if (again === undefined) return '';
  return again.answered === true
    ? `, and it was sent a second time, as ${againWhere(again)}, which the server answered`
    : `, and it was being sent a second time, as ${againWhere(again)}, which may have reached the server too`;
}

/**
 * Max http_request invocations per Session. Previously enforced via the
 * module-level `sessionHttpRequestCount`; that masqueraded as per-session
 * but actually accumulated for the lifetime of the process (no reset
 * between Sessions outside the test-only `resetHttpRequestCount` helper).
 * Now charged against `agent.sessionCounters.httpRequests`, which the
 * owning Session allocates fresh on construction and the spawn-agent path
 * shares with sub-agents.
 */
export const MAX_REQUESTS_PER_SESSION = 100;

/**
 * What the model reads once this conversation or run has used its `http_request` budget (ux
 * U-010). It names the two ways on for the person, both of which a person takes, never the
 * model: a bulk run, which the owner approves before it writes, and a new chat, which starts
 * without this one's context. Task, workflow and pipeline are not named, not even as a ban: a
 * runner step gets fresh counters, so naming them would teach the model a way around the cap.
 * Without a person in the conversation (a run, a read before a write) the sentence for the
 * user has no reader, so it is conditional.
 */
export function requestLimitMessage(planLocked = false): string {
  return `Blocked: this conversation or run has reached its limit of ${String(MAX_REQUESTS_PER_SESSION)} HTTP requests (http_request); no further one goes out from it. Do not try to continue this work yourself. If a user is in this conversation, tell them in one sentence: ${planWayFor('request-limit', planLocked)}`;
}

/**
 * The refusal for a spent `http_request` budget: the model reads {@link requestLimitMessage},
 * the ledger keeps the short technical `reason`. Not through `friendlyBlockMessage`: no rule
 * there matches this reason, so the model would read the technical text, which names no way on.
 */
function blockedRequestLimit(reason: string, agent: { readonly bulkPlanModelLocked?: boolean }): never {
  throw new ToolSoftFailure(requestLimitMessage(bulkPlanLockedFor(agent)), reason);
}

/** A read before a write that the spent budget stopped; refused as the budget, not as the read. */
class RequestLimitReached extends WriteContextRefused {}

// Cross-session rate limits live on ToolContext (rateLimitProvider,
// hourlyRateLimit, dailyRateLimit). Engine-init configures them via
// applyHttpRateLimits().

/**
 * Default cross-session rate limits exposed for engine-init.ts. The
 * handler defaults to `Infinity` (i.e. no limit) when the ToolContext
 * fields are unset, so changing these only affects new orchestrator
 * instances that opt in via applyHttpRateLimits.
 */
export { HTTP_TOOL_HOURLY_LIMIT as DEFAULT_HOURLY_LIMIT, HTTP_TOOL_DAILY_LIMIT as DEFAULT_DAILY_LIMIT } from '../../core/limits.js';

// === Egress control: detect data exfiltration attempts ===

// Credential shapes that must never appear in an outbound request, chosen by
// KIND from the shared list: every provider key format (`vendor`), private-key
// blocks, JWTs, and this scan's own wider spellings (`egress-wide`). A format
// added to the shared list is scanned here without an edit in this file.
// `contextual` (URL userinfo, `Bearer …`) and `generic` (any long token) stay
// out on purpose: outbound bodies and headers legitimately carry long IDs and
// auth headers, and blocking those would refuse ordinary API calls.
const EGRESS_SHAPE_KINDS: ReadonlySet<SecretShapeKind> = new Set(['vendor', 'key-block', 'jwt', 'egress-wide']);
const SECRET_PATTERNS: ReadonlyArray<SecretShape> =
  SECRET_SHAPES.filter((s) => EGRESS_SHAPE_KINDS.has(s.kind));

/**
 * What the model reads when a request is refused for carrying a credential.
 * The scanner cannot tell a real key from a placeholder written in the same
 * format, so the text names the way out for each. For a real key the way out
 * depends on the host's profile, and the three cases get fixed sentences — no
 * profile-authored text enters this string, since it reaches the model before
 * any network call:
 * - `none`: no api_profile for the host → connect the service.
 * - `attached`: the engine attached the profile's key → the extra one is not needed.
 * - `not-attached`: a profile of an engine-attached type (bearer, header, oauth2,
 *   basic with split credentials) exists but its key was not attached → check it.
 * - `model-owned`: a profile whose auth type the engine never attaches (query,
 *   none, pre-encoded basic) → send the key the way the profile describes.
 */
export type EgressProfileState = 'none' | 'attached' | 'not-attached' | 'model-owned';
export function egressSecretRefusal(where: string, label: string, profile: EgressProfileState = 'none'): string {
  const realKey = profile === 'attached'
    ? `The engine already attaches this service's stored key to the request; leave keys out of your own headers, URL and body. `
    : profile === 'not-attached'
      ? `This service has an api_profile, but the engine did not attach its stored key to this request. Check the profile with api_setup (re-save it and accept when prompted, or store its key with ask_secret) instead of putting the key into the request. `
      : profile === 'model-owned'
        ? `This service has an api_profile whose auth type the engine does not attach. Send the key the way the profile describes (a query-parameter profile carries it in the URL), or change the profile's auth type with api_setup. `
        : `If this is a real key for the service you are calling, connect that service with api_setup instead of putting the key into the request — the engine then attaches the stored key itself. `;
  return `Blocked: ${where} appears to contain a ${label}, so this request was not sent. `
    + realKey
    + `If it is example or placeholder text, write it without the key's format (for example <your token>).`;
}

/**
 * The same refusal for outgoing mail. There is no connected-service route for a
 * key in a mail — a real key is never sent by email — so the only way out named
 * is the one for example text.
 */
export function mailSecretRefusal(tool: 'mail_send' | 'mail_reply', label: string): string {
  return `${tool} blocked: the message appears to contain a ${label}. A real key is never sent by email. `
    + `If it is example or placeholder text, write it without the key's format (for example <your token>) and send again.`;
}

/**
 * Scan a string for embedded secrets/credentials.
 * Returns the first match label or null if clean.
 */
export function detectSecretInContent(content: string): string | null {
  for (const { pattern, label } of SECRET_PATTERNS) {
    if (pattern.test(content)) {
      return label;
    }
  }
  return null;
}

/**
 * The two shapes of a GET query the exfiltration check flags; exported so a measurement can use the
 * same values. Defined with the read origin check's data shapes (`url-data.ts`), which apply them to
 * the path as well, so the two cannot drift apart.
 */
export const GET_QUERY_MAX_CHARS = ADDRESS_PART_MAX_CHARS;
export { BASE64_RUN };

/**
 * Detect GET-based data exfiltration via suspiciously long query strings
 * or base64-encoded data in URL parameters.
 */
function detectGetExfiltration(url: string): string | null {
  try {
    const parsed = new URL(url);
    // Flag query strings >500 chars (heuristic for encoded data exfil), measured on the query
    // as sent: percent-decoding only ever shortens a string (each `%XX` becomes one character or
    // one byte), so the form as sent is the upper bound and the conservative one to measure.
    if (parsed.search.length > GET_QUERY_MAX_CHARS) {
      return 'suspiciously long query string (>500 chars, possible data exfiltration)';
    }
    // Detect base64-looking blobs in URL params — in the query as sent, and in the forms
    // `urlScanForms` decodes it to (one round of percent-decoding). A run found only in a decoded
    // form must also mix upper case, lower case and digits: decoding joins the segments of an
    // encoded path (`%2F`) into one long run, and a path that lacks one of the three classes is
    // not flagged for that. A path that has all three is flagged: the same false-positive class
    // as the same path sent unencoded, but over a larger set of inputs, since it now also hits
    // when the path is encoded. Measured on sample queries in `http.test.ts` (GET_QUERY_SAMPLES).
    const [asSent, ...decoded] = urlScanForms(parsed.search);
    if (BASE64_RUN.test(asSent!) || decoded.some((form) => hasBase64ShapedRun(form))) {
      return 'base64-like data in URL parameters (possible data exfiltration)';
    }
  } catch {
    // Invalid URL — will be caught by assertHostPolicy later
  }
  return null;
}


/** Outcome of the engine-managed auth attach. */
interface AttachedAuth {
  /** Lower-cased header the engine filled. The egress scan skips exactly this one. */
  slot?: string | undefined;
  /** Set when the engine REFUSED — the handler returns this verbatim and sends nothing. */
  refusal?: string | undefined;
  /**
   * Set when the engine did not attach, for a reason worth naming. Surfaced on a 401.
   *
   * A THUNK, not a string, and both reasons came out of review rather than design.
   * Built eagerly it ran `secretStore.resolve()` on EVERY request to a model-owned
   * profile — publishing a `secretAccess` audit event for a credential the engine
   * never used, on requests that mostly did not 401. And it fixed the wording
   * before the redirect chain was known, while `redirectHopHeaders` strips
   * Authorization on a cross-origin hop: the text then claimed "you set the header
   * yourself" about a request that reached the answering host without one. Both
   * facts are settled only once the response is.
   */
  hint?: ((ctx: HintContext) => string) | undefined;
  /**
   * The store pass minted for this request (`core/store-pass.ts`): set only for a request to a
   * Shopify store that passed every condition of {@link storePassPrecheck} and the binding and
   * clearance steps at the end of the oauth2 branch. The caller hands it to the send, which
   * refuses the store without it.
   */
  pass?: StorePass | undefined;
  /**
   * For a request to a store whose token expires: renews this profile's token once, after the
   * store answered 401 to it (`store-token-refresh.ts`), with the vault view this attach read it
   * through. True when a new token is stored. Absent for any other request.
   */
  renew?: (() => Promise<StoreRefreshOutcome>) | undefined;
  /**
   * With a refusal of a store connection whose token expires: why only connecting the store again
   * helps. `ended`: the store refused the refresh, or the refresh ended the connection;
   * `client-misnamed`: the app's client is not under the provider's vault names. A bulk run halts
   * on it with a reason of its own.
   */
  reconnect?: 'ended' | 'client-misnamed' | undefined;
  /**
   * With the refusal of a store connection a chat may not read through
   * (`containedStoreScopesAllowed`): the scopes its grant records, as read for the refusal. A
   * caller that words the cause itself (the catalog read behind a keyword card) reads it here; the
   * refusal text stays the one the model gets.
   */
  scopes?: { readonly granted: unknown } | undefined;
  /**
   * The profile whose credential filled {@link slot}: set with it and only with it. For an
   * oauth2 profile it is read after the renewal, in the same synchronous stretch as the token
   * (a renewal can save the profile, and an exchange it makes can mint), so its grant is the one
   * the stored token was recorded under at that moment.
   */
  profile?: ApiProfile | undefined;
}

/** What a hint may only know once the response is back. */
interface HintContext {
  /**
   * The final hop changed origin, so `redirectHopHeaders` dropped Authorization /
   * Cookie (`CROSS_ORIGIN_DROP_HEADERS`) — a header the model set did NOT reach
   * the host that answered.
   */
  crossOriginRedirect: boolean;
}

/**
 * Attach the profile's credential to `headers` and report which slot was filled.
 *
 * Runs BEFORE the egress secret scan, which then skips the returned slot. That
 * order is deliberate: the alternative is predicting which slot is about to
 * become engine-owned so the scan can spare it, and a prediction that disagrees
 * with what the attach actually did sends the request with no credential at all.
 *
 * Three outcomes, and the difference matters:
 *   - `slot`    — attached; the scan skips it, redirects drop it cross-origin.
 *   - `refusal` — the engine says no and nothing is sent. Reserved for a profile
 *                 that is trying something it may not: a protected vault key, a
 *                 CRLF-bearing header name. These are attacks, not misconfigurations.
 *   - `hint`    — did not attach, for a reason worth naming. Nothing is dropped, the
 *                 model's own header stands, and the request proceeds exactly as
 *                 it does today; the hint rides along on a 401 so the cause is
 *                 nameable instead of silent. `custom_endpoint_ack` only exists
 *                 since 2026-07-02 and `regateMigratedApiConnections` strips it on
 *                 self→managed import, so refusing here would break integrations
 *                 that work today, on upgrade, with no action by their owner.
 *
 *                 TWO populations, and they were one line apart in intent for a
 *                 while: bearer/header decline for a RECOVERABLE reason (no
 *                 acceptance on record, no vault key, empty value), while the
 *                 model-owned shapes below — basic/pre_encoded_b64, basic with no
 *                 basic_format, query, and `none` — are working as designed and
 *                 hint anyway. A shape the engine will never attach is precisely
 *                 the one whose 401 the model cannot explain on its own.
 */
/**
 * How far before expiry an oauth2 access token is renewed.
 *
 * Derived, not chosen. The token has to stay valid through everything that
 * happens after the check:
 *   · the exchange itself — `TOKEN_EXCHANGE_TIMEOUT_MS` is 15 s
 *     (`core/oauth-token-exchange.ts`);
 *   · then the request it is attached to — `http_request` caps `timeout_ms`
 *     at 60 s and defaults to 30 s (see the tool's schema below).
 * So anything under 75 s can hand a provider a token that dies mid-call, and
 * the failure would look like a revocation rather than a race. Five minutes is
 * four times the hard cap, and it is the value the Google path has used since
 * it was written (`integrations/google/google-auth.ts`) — the one constant a
 * review of that file classified as provider-neutral rather than Google-shaped.
 *
 * ⚠ Degenerate case, named because the arithmetic hides it: a provider issuing
 * tokens shorter than this buffer would be refreshed on every single call. None
 * of the providers this engine connects does — Shopify's client-credentials
 * token lives 24 h — but a profile pointed at one would burn an exchange per
 * request rather than fail, which is the safer of the two wrong behaviours and
 * the reason there is no floor here.
 */
export const OAUTH_REFRESH_BUFFER_MS = 5 * 60 * 1000;

/**
 * The longest timeout one `http_request` fetch may be given, whatever it asks for.
 * The handler races the fetch against that timeout plus {@link HTTP_WALL_GRACE_MS},
 * so a stalled body cannot hold a session.
 */
export const HTTP_HARD_CAP_MS = 60_000;

/** How far past its timeout the handler's wall timer lets a fetch run before it gives up on it. */
export const HTTP_WALL_GRACE_MS = 1000;

/**
 * The name `api_setup` registers under. A literal, because a static import of
 * `api-setup.ts` from this module is a cycle — the same reason the renewal below
 * imports it dynamically. Pinned by a test against `apiSetupTool.definition.name`
 * rather than trusted, since a rename here fails open: the gate would stop finding
 * the tool and every renewal would quietly refuse.
 */
const API_SETUP_TOOL_NAME = 'api_setup';

/**
 * Whether a token may be renewed on THIS caller's behalf.
 *
 * Pure and exported so a test can assert the decision without performing it. The
 * renewal writes secrets and posts a client secret; a test that could only reach
 * this judgement by running it would have to run that too.
 *
 * TWO conditions, answering two different questions, and an agent can pass one
 * and fail the other:
 *
 * **1. The right.** Tool scoping in this engine is keyed on `definition.name`
 * (`tools/resolve-tools.ts › resolveTools`, and `tools/resolve-tools.ts › withinSurface` for
 * what a derived list may hold), so
 * calling another tool's handler directly walks past it. Without this check an
 * `http_request` would carry out the write side of `api_setup` for a caller that
 * does not hold `api_setup` — and two populations are exactly in that state:
 * `roles.ts`'s `collector` (which describes itself as writing only to memory), and
 * every workflow step, because `INLINE_CORE_TOOLS` never admits `api_setup` and
 * the step's tools are filtered to that set. So the renewal is allowed only where
 * the caller could have run `fetch_token` itself, which means it adds no right.
 * That is also why it is not enough to read `toolContext.tools`: `session.ts`
 * fills that with the UNSCOPED registry.
 *
 * **2. The guards.** `fetch_token` dereferences two things it is handed:
 * `agent.sessionCounters.httpRequests`, the per-session HTTP budget, and
 * `agent.toolContext`, which it passes to `exchangeToken` as the carrier of the
 * egress controls. A fabricated agent — `{ secretStore } as IAgent` is one that
 * exists — satisfies the compiler and neither of those.
 *
 * ⚠ The runtime checks below look redundant against the types, and are not:
 * `IAgent` declares both fields non-optional, so an `as IAgent` cast is a promise
 * the type system then stops questioning. This is the one place that has to
 * distrust it.
 *
 * ⚠ Condition 2 is UNREACHABLE through `http_request`, and that is the honest
 * description of what it is for. The handler dereferences `agent.toolContext`
 * and `agent.sessionCounters.httpRequests` itself, both before it ever calls the
 * attach — so an agent missing either cannot arrive here by that route. The only
 * other caller is `attachStoredCredential`, the bulk worker effect's entry
 * point, and its fabricated agent is missing BOTH at once. So no behavioural
 * test can separate the two halves, and the predicate tests are the only
 * witnesses that can exist for them. That was measured, after a count of killed
 * mutants said "2" and a count of distinct WITNESSES said "2, both of one kind":
 * the attempt to add an effect-level witness failed on unmutated code, at the
 * handler's own counter check, which is how the unreachability was found.
 *
 * It stays because it is the barrier for the next caller that does not come
 * through the handler — and one exists today.
 *
 * ⚠ The paragraph above is a claim about code that can move, and it is anchored
 * on SYMBOLS rather than line numbers for that reason — but it is NOT pinned by
 * a test, and a reader should know which of the two it is. It cannot be. If the
 * handler's two reads were moved BELOW the attach, the renewal would become
 * reachable for such an agent and this condition would then decline it
 * silently: no exchange, no log, which is observably identical to the handler
 * having thrown first. The only difference would be where the throw comes from,
 * and asserting that pins an unguarded dereference a future cleanup should be
 * free to fix. So the same masking that makes the witness impossible makes the
 * detector impossible, and this is prose on purpose rather than prose for want
 * of effort.
 *
 * ⚠ And condition 2 is NECESSARY, not SUFFICIENT — said plainly because the
 * cheap reading of it is that a caller which passes carries real guards. It
 * refuses a dereference that would throw, and it refuses the fabricated agent
 * that exists today. It cannot certify that a `toolContext` it was handed
 * actually holds a network policy or a rate-limit provider, because a real agent
 * may legitimately have neither set. Nothing here can close that; the durable
 * answer is an authorization recorded when the work is PLANNED and carried by
 * the effect, rather than inferred at runtime from an object's shape.
 */
export function mayRenewOAuthUnattended(agent: import('../../types/index.js').IAgent): boolean {
  // Condition 2 reads first for legibility only. An earlier comment claimed
  // that asking condition 1 first would throw a TypeError on a fabricated
  // agent; it would not, because condition 1 carries its own `typeof` guard
  // before it calls anything. Both orders are safe, and saying otherwise
  // invented a correctness reason for a formatting choice.
  const counters: unknown = agent.sessionCounters;
  if (typeof counters !== 'object' || counters === null) return false;
  if (typeof (counters as { httpRequests?: unknown }).httpRequests !== 'number') return false;
  const toolContext: unknown = agent.toolContext;
  if (typeof toolContext !== 'object' || toolContext === null) return false;

  if (typeof agent.getAvailableTools !== 'function') return false;
  return agent.getAvailableTools().some((t) => t.definition.name === API_SETUP_TOOL_NAME);
}

/**
 * The way forward for a profile whose renewal would swap a user's authorization for an app token,
 * as one sentence: `fetch_token` ends with it, and so does the 401 reminder of a built-in
 * provider's profile, so the two never name different ways for the same profile.
 * `preset` is the profile's built-in provider, or undefined.
 */
export function delegatedRenewalWay(profile: ApiProfile, preset: OAuthPreset | undefined, apiStore: Parameters<typeof sharesAnotherGrant>[0] | undefined): string {
  return DELEGATED_RENEWAL_WAYS[delegatedRenewalKind(profile, preset, apiStore)](profile.id);
}

const DELEGATED_RENEWAL_WAYS = {
  owner: (): string => 'This connection needs re-authorizing by the person who owns it: say so, and do not edit the profile to make the exchange pass.',
  shares: (): string => 'It shares the connection of another profile through this provider and renews through it: set auth.oauth.grant_type to "refresh_token" with api_setup update. Do not remove auth.oauth.refresh_token_key or connect it on its own, that would end the sharing.',
  // The connect call is worded by `connectCallText`, as everywhere that sends the model there.
  removeFirst: (id: string): string => `Remove auth.oauth.refresh_token_key with api_setup update, then, to connect it, ${connectCallText(id)} While the profile names a refresh slot of its own, a connect stores the refresh token where this profile does not read it, and it ends here again.`,
  connect: (id: string): string => `To connect it, ${connectCallText(id)}`,
} as const;

function delegatedRenewalKind(profile: ApiProfile, preset: OAuthPreset | undefined, apiStore: Parameters<typeof sharesAnotherGrant>[0] | undefined): keyof typeof DELEGATED_RENEWAL_WAYS {
  if (preset === undefined) return 'owner';
  // A preset profile that reads its refresh token from a name of its own: a connect stores the
  // token under the derived name and, since this profile does not read that one, leaves it
  // without a grant type again (`readersRefreshSlot`, the OAuth callback). Sending it to
  // connect alone would bring it back here; the field has to go first. Unless the slot is
  // another profile's grant this one shares through the same provider: that sharing is on
  // purpose, and what it lacks is the grant type, not a connection of its own.
  const ownReadSlot = readersRefreshSlot(profile) !== refreshTokenKey(profile.id);
  if (ownReadSlot && apiStore !== undefined && sharesAnotherGrant(apiStore, profile)) return 'shares';
  return ownReadSlot ? 'removeFirst' : 'connect';
}

/**
 * The 401 reminder of a built-in provider's profile whose renewal would swap a user's grant:
 * the way {@link delegatedRenewalWay} names, and, where that way ends in connect, what to
 * make of connect calling the profile connected. Only here, not in fetch_token: fetch_token can be
 * called with no 401 before it, and "just refused" would be false there.
 */
export function presetDelegatedReminder(profile: ApiProfile, preset: OAuthPreset, apiStore: Parameters<typeof sharesAnotherGrant>[0] | undefined): string {
  const kind = delegatedRenewalKind(profile, preset, apiStore);
  const afterConnect = kind === 'connect' || kind === 'removeFirst'
    ? ' If connect answers that this profile is already connected, that is the token this API just refused: show the user the link from that answer. Do not offer to renew the token instead; fetch_token refuses for this profile.'
    : '';
  return `\n\n**[Agent reminder: OAuth2 401, and fetch_token is the wrong move here]**\nThis URL maps to api_profile "${profile.id}". An exchange for it would replace a token somebody is relying on with an app-level one that can see different data, and the old access does not come back. Do not call api_setup fetch_token for it as the profile stands, and change nothing on the profile beyond the step below. ${DELEGATED_RENEWAL_WAYS[kind](profile.id)}${afterConnect} The engine has written the details to its log.`;
}

/**
 * The 401 reminder of a profile set up through a provider this engine no longer has
 * (`retiredPresetIdOf`): nothing renews its token here, and nothing on the profile changes that.
 * Only the profile id is named; the store pins its shape.
 */
export function retiredProviderReminder(profileId: string): string {
  return `\n\n**[Agent reminder: OAuth2 401, and this connection cannot be renewed here]**\nThis URL maps to api_profile "${profileId}". It was set up through a built-in provider this engine no longer has, so no token is requested for it: do not call api_setup fetch_token or connect for it, and do not edit the profile to make a renewal pass. Tell the user. Another way of signing in to the same API replaces this connection, because one host holds one profile: ask the user first, then delete this profile and create the new one.`;
}

/**
 * Did a USER give this grant, so that an app-level token would replace their consent?
 *
 * Two marks, either suffices: `oauth_grant.origin === 'callback'` (only the callback
 * writes it; an incoming value is discarded on create and update) and a BUILT-IN preset
 * (`builtInPresetOf`: an oauth2 profile whose `auth.oauth.preset_id` the register knows, or `retiredPresetIdOf`:
 * one this engine once shipped): the built-in presets are
 * authorization-code flows, and the preset also marks a profile that re-entered the store
 * without its grant record (a JSON in the apis directory). A preset whose provider issues
 * app tokens would be refused here too, so adding one means revisiting this.
 *
 * ⚠ Known presets only, and the ones this engine once shipped (`retiredPresetIdOf`): a
 * provider removed from the register leaves profiles whose grant a user gave through it.
 * A profile may be saved naming a provider this engine never had (the save only notes it),
 * and `connect` refuses such a profile — so reading any `preset_id` as a user's consent
 * would refuse an app-only profile's exchange and send it to a `connect` that cannot run.
 *
 * ⚠ NOT "has an `oauth_grant`": `fetch_token` writes one after every successful exchange,
 * app-only profiles included (`written`, `connected_by`), and the renewal on attach runs the
 * same handler — so that test would refuse an app-only profile's second token. A profile
 * with neither mark is an app-only profile and is not told apart from one.
 *
 * The one place this question is answered: the unattended gate, the 401 reminder and
 * `fetch_token` itself (`api-setup.ts`) all ask it here.
 */
export function oauthGrantIsUserDelegated(profile: {
  auth?: { type?: string | undefined; oauth?: { preset_id?: string | undefined } | undefined } | undefined;
  oauth_grant?: { origin?: 'callback' | undefined } | undefined;
}): boolean {
  if (profile.oauth_grant?.origin === 'callback') return true;
  return builtInPresetOf(profile) !== undefined || retiredPresetIdOf(profile) !== undefined;
}

/**
 * Whether this PROFILE may be renewed unattended — a different question from
 * whether the CALLER may trigger one, which is why it is a second predicate and
 * not another condition in the first.
 *
 * One thing is being protected, in two shapes: a token a USER consented to must
 * never be swapped, unattended, for an app-level one. `fetch_token` posts a
 * client-credentials grant for an absent `grant_type` and for an explicit
 * `client_credentials` (any other value but `refresh_token` is posted unchanged
 * and rejected) — so wherever the stored token came from a human at a consent
 * screen, that default is the swap.
 *
 * Allowed, because neither can be that swap:
 *   · `grant_type: 'refresh_token'` — presents the user's own grant back;
 *   · `grant_type: 'client_credentials'`, explicitly chosen, on a profile with
 *     no callback and no built-in preset behind it;
 *   · neither of those, no refresh token, and no callback or built-in preset
 *     behind it — the hand-built app-only profile this piece exists for,
 *     Shopify's shape.
 *
 * Refused:
 *   · anything `oauthGrantIsUserDelegated` marks (a callback, or a built-in
 *     preset) that is not a refresh-token grant;
 *   · a stored refresh token with a `grant_type` that is neither
 *     `refresh_token` nor `client_credentials`, an absent one included — the
 *     older, hand-configured version of the same ambiguity, and for any other
 *     named value an exchange no renewal here can run.
 *
 * ⚠ The second refusal used to be the only one, and the first version of this
 * comment argued that it sufficed: a profile with no refresh token "can only
 * mean client_credentials". That is true of a profile somebody BUILT, and false
 * of one `connect` produced — a provider that answers the authorization-code
 * exchange without a refresh token (no `offline_access`, say) leaves exactly
 * that shape, and since the callback writes `token_expires_at` there is now a
 * reader to act on it. The missing discriminator was never the grant type; it
 * was whether a human had been sent to a consent screen, which only
 * `oauth_grant.origin` records.
 *
 * A model calling `fetch_token` by hand could do all of this until `fetch_token`
 * asked `oauthGrantIsUserDelegated` itself: a client-credentials exchange for a
 * user-delegated grant is now refused there too, by hand or not. What stays open by
 * hand is the hand-configured shape above (a stored refresh token, no grant type),
 * which only the 401 reminder discourages.
 */
export function oauthProfileMayBeRenewedUnattended(
  profile: {
    auth?: { type?: string | undefined; oauth?: { grant_type?: string | undefined; refresh_token_key?: string | undefined; preset_id?: string | undefined } | undefined } | undefined;
    oauth_grant?: { origin?: 'callback' | undefined } | undefined;
  },
  hasStoredRefreshToken: boolean,
): boolean {
  const grantType = profile.auth?.oauth?.grant_type;
  // The only grant that presents the user's own authorization back to the
  // provider. It replaces nothing it did not come from, so where it is named
  // there is nothing to decide.
  if (grantType === 'refresh_token') return true;
  // Past this line the exchange is one the profile cannot mean well: an absent
  // grant type makes `fetch_token` post CLIENT-CREDENTIALS, and a named one that
  // is neither of the two it supports is simply posted and rejected. So the
  // question is no longer "which grant type" but "whose token would that
  // replace", and `oauthGrantIsUserDelegated` answers it. Its load-bearing half
  // is `oauth_grant.origin`: the engine writes it, a value arriving in a create
  // or update is discarded (`api-setup.ts`, the update path reads the stored
  // record back over it), and `callback` means a human sat at the provider's
  // consent screen for this. Its other half, a built-in preset, lives in
  // model-authorable `auth.oauth`.
  //
  // ⚠ What this does NOT claim, because an earlier version of this comment did:
  // that the engine-owned half is asked FIRST. It is asked second. An injected
  // `api_setup update` setting `grant_type: 'refresh_token'` passes the clause
  // above and never reaches this one — and that is deliberate, because the
  // ordering is what lets a connected profile renew at all. What the engine-owned
  // half protects against is the CLIENT-CREDENTIALS swap specifically, not every
  // model-authored edit: a refresh-token grant presents a token from the
  // profile's own slot and `fetch_token` refuses when that slot is empty, so the
  // worst an inside edit buys is an exchange the caller could have run by hand —
  // which `mayRenewOAuthUnattended` already established it may.
  if (oauthGrantIsUserDelegated(profile)) return false;
  if (grantType === 'client_credentials') return true;
  return !hasStoredRefreshToken;
}

/**
 * The sentence a delegated 401 reminder ends with when the token went out as `Authorization: Bearer`:
 * shared by {@link oauth401Reminder} and a built-in provider's reminder, so both say it alike.
 * A choice between constants on `auth.header_name`; no part of its value reaches the text.
 */
export function oauth401DelegatedHeaderHint(profile: { auth?: { header_name?: string | undefined } | undefined }): string {
  return typeof profile.auth?.header_name !== 'string' || profile.auth?.header_name.toLowerCase() === 'authorization' ? '\nIf the connection was authorized moments ago and still gets 401, re-authorizing will not help either: the token went out as `Authorization: Bearer`, and some APIs want it in a header of their own. Then the profile needs `auth.header_name`; say so rather than setting it yourself.' : '';
}

/**
 * The reminder appended to a 401 from an OAuth2 api_profile, outside the untrusted-data wrap
 * (see the call site for why it is fixed text with the profile id as its only interpolation).
 * `wouldSwap` is {@link oauthFetchTokenWouldSwapDelegatedAccess} for this profile. Exported so a
 * test can hold the exact text the model reads.
 */
export function oauth401Reminder(profile: { id: string; auth?: { header_name?: string | undefined } | undefined }, wouldSwap: boolean): string {
  return wouldSwap
    ? `\n\n**[Agent reminder — OAuth2 401, and fetch_token is the WRONG move here]**\nThis URL maps to api_profile "${profile.id}". An exchange for it would replace a token somebody is relying on with an app-level one that can see different data, and the old access does not come back. Do NOT call api_setup fetch_token for it, and do not edit the profile to make the renewal pass: say that this connection needs re-authorizing and leave it to the person who owns it. The engine has written the details to its log.${oauth401DelegatedHeaderHint(profile)}`
    : `\n\n**[Agent reminder — OAuth2 401 on a managed-OAuth api_profile]**\nThis URL maps to api_profile "${profile.id}" (auth.type=oauth2 with token_url configured). The vault's access_token is almost certainly expired. Recover with:\n  api_setup({ action: "fetch_token", id: "${profile.id}" })\nThat uses the stored client_id + client_secret to mint a fresh access_token via the OAuth grant — no user interaction required. Do NOT walk the user through "re-paste a token from the provider admin UI" — 2026-era providers (TikTok and others) don't expose long-lived tokens there anymore.${typeof profile.auth?.header_name !== 'string' || profile.auth?.header_name.toLowerCase() === 'authorization' ? '\nIf fetch_token already succeeded moments ago and this request still got 401, minting again will not help: the token went out as `Authorization: Bearer`, and some APIs want it in a header of their own. Check the API\'s docs and set `auth.header_name` on this profile.' : ''}`;
}

/**
 * Would running `fetch_token` for this profile replace a token a USER consented
 * to with an app-level one?
 *
 * The same question the unattended gate asks, factored out because a SECOND
 * place has to ask it: the 401 reminder further down tells the model to run
 * `fetch_token`, outside the untrusted-data wrap, as system guidance. Without
 * this, declining a renewal only moved the swap one model turn later — the token
 * stays stale, the provider answers 401, and the engine itself instructs the
 * model to perform exactly what the gate refused.
 *
 * ⚠ The two populations OVERLAP; they are not the same set, and an earlier
 * version of this comment said they were. The gate is asked behind
 * `typeof token_expires_at === 'number'` and never looks at `token_url`; the
 * reminder requires `token_url` and never looks at the expiry. So a profile with
 * a token_url and no recorded expiry reaches the reminder and never the gate,
 * and one with an expiry and no token_url reaches the gate and never the
 * reminder. Neither contains the other — which is a reason to ask the same
 * question in both places, not a reason to believe one answer covers both.
 *
 * Narrower than the gate on purpose, and the narrowing is counted rather than
 * assumed: the gate also refuses a grant type no exchange can run, which is
 * posted verbatim and refused — useless by hand, not destructive. Silencing the
 * reminder for that shape would withhold the one action that surfaces it.
 */
export function oauthFetchTokenWouldSwapDelegatedAccess(
  profile: {
    auth?: { type?: string | undefined; oauth?: { grant_type?: string | undefined; preset_id?: string | undefined } | undefined } | undefined;
    oauth_grant?: { origin?: 'callback' | undefined } | undefined;
  },
  hasStoredRefreshToken: boolean,
): boolean {
  const grantType = profile.auth?.oauth?.grant_type;
  // Only an absent or explicit client-credentials grant POSTS one. Any other
  // value is posted verbatim and refused, which is useless rather than
  // destructive — and silencing the reminder for it would withhold the one
  // action that at least reports the real problem.
  if (grantType !== undefined && grantType !== 'client_credentials') return false;
  // A human was sent to a consent screen for this (or the profile is a preset's).
  if (oauthGrantIsUserDelegated(profile)) return true;
  // And the OTHER half of the gate's refused set, which the first version of
  // this predicate missed: a hand-configured profile holding a refresh token it
  // never declared. Its access token is a user's too — somebody pasted it — and
  // `fetch_token` would overwrite it with an app-level one. `grantType` is
  // necessarily absent here; an explicit `client_credentials` on such a profile
  // is a renewal the gate PERMITS, so discouraging the manual one would
  // contradict what the engine already does by itself.
  return grantType === undefined && hasStoredRefreshToken;
}

/**
 * What the vault holds in a profile's refresh slot, and WHOSE it is.
 *
 * Three values, not a boolean, because a token this engine wrote and recorded
 * belongs to a grant the engine has an opinion about, and one that merely sits
 * there was put there by somebody. The diagnosis below says which; it is a fact
 * about the profile that nothing else reports.
 *
 * Read through `recordedWrites` and not through `oauth_grant.written` directly.
 * That reader exists because a profile can arrive from `JSON.parse(raw) as
 * ApiProfile` with no schema check — `_admit` validates the id, the slot and the
 * host and says nothing about this field — so `written` can be a string, and
 * `(x ?? []).find` on a string is a TypeError. The attach is not inside a
 * try/catch, so that throw would fail EVERY request to such a profile, while the
 * delete path tolerated the same record in the same run. Two readers of one
 * field, one tolerant and one not, is the defect; there is now one reader.
 */
export function oauthRefreshSlotState(
  profile: ApiProfile,
  slot: string,
  storedValue: string | null,
): 'empty' | 'engine-written' | 'foreign' {
  if (storedValue === null || storedValue === '') return 'empty';
  const recorded = recordedWrites(profile).find((w) => w.name === slot);
  return recorded !== undefined && recorded.fp === tokenFingerprint(storedValue)
    ? 'engine-written'
    : 'foreign';
}

/**
 * What was refused and what is true about the profile — and deliberately NOT
 * what to do about it.
 *
 * ⚠ THIS IS THE FOURTH VERSION, AND THE FIRST THREE EACH PRESCRIBED A REMEDY
 * THAT WAS WRONG FOR A REACHABLE STATE. That history is the design, so it is
 * written down rather than summarised:
 *
 *   · V1 branched on `origin` and the grant type, and told a profile HOLDING a
 *     hand-stored refresh token that the provider had returned none.
 *   · V2 asked "is a token stored" first, and told the one shape the callback
 *     itself manufactures — second consent, no new refresh token, the dead first
 *     one still in the slot — to declare `grant_type: 'refresh_token'`, putting
 *     that dead token back into an unattended exchange.
 *   · V3 enumerated five shapes and five remedies. A review found two of them
 *     wrong: for a connected profile whose NAMED slot holds a usable token it
 *     said to remove the pointer to it — an executable instruction, to a model
 *     holding `api_setup update`, that disconnects the only working credential;
 *     and in the case it WAS written for, the remedy it promised cannot work,
 *     because the callback deletes `grant_type` for that same profile and no
 *     `api_setup update` of `refresh_token_key` restores it.
 *
 * The pattern across all three is one thing: **a remedy is a claim about the
 * NEXT state, and every version checked the current one.** "Remove this field
 * and the renewal will find the token" requires simulating what the gate says
 * afterwards. Three attempts got that wrong in three different places, which is
 * not a reason to write a fourth sentence — it is the measurement that says a
 * hand-written remedy per shape cannot be kept true here.
 *
 * So this function states FACTS and prescribes no profile edit. A fact cannot be
 * wrong about a state transition, because it makes no claim about one.
 *
 * It carries TWO imperatives, which an earlier version of this comment denied:
 * a negative one ("do not resolve this by running the exchange"), true for every
 * refused shape by construction because the refusal IS that; and a positive one
 * that escalates to a human rather than naming an edit. Both live in
 * `DECLINED_DIAGNOSIS_TAIL`, which is a constant precisely so a test can hold
 * the whole closing sentence rather than scan it for banned words.
 *
 * ⚠ If the per-shape remedy comes back, the sentence that must survive with it
 * is this one: **a remedy is a claim about the NEXT state, and all three earlier
 * versions checked the current one.** "Remove this field and the renewal will
 * find the token" requires simulating what the gate answers afterwards. It needs
 * the next state COMPUTED AND ASSERTED, not described. It is written here
 * because a comment that points elsewhere for its one load-bearing lesson points
 * into a file this function's next rewrite does not touch.
 */
/**
 * The closing sentence, as an exported CONSTANT and not a template.
 *
 * Exported because the test that keeps a remedy out of this line checks that the
 * emitted string ENDS with exactly this and that everything before it is a
 * clause from a closed set. A constant tail plus an allowlisted head is a
 * structure a prescription cannot be appended to; the first version of that test
 * was a list of four banned English phrases, and a review wrote a complete
 * destructive instruction in the JSON call form this file uses everywhere —
 * `api_setup({ action: "update", … })` — which contains none of the four and
 * passed all 376 tests. A blocklist of spellings was never the property.
 *
 * ⚠ It makes no per-shape claim, and an earlier version did: it said the
 * decision "depends on whether the stored token is still live at the provider",
 * which is false for every refusal whose slot is EMPTY — six of the twenty-five
 * refused shapes, including the one this whole piece exists for — and false
 * again for a grant type no exchange can run, where liveness decides nothing.
 * One register below the removed imperatives, the same defect.
 */
export const DECLINED_DIAGNOSIS_TAIL = 'Renewing it unattended is refused. Do NOT resolve this by calling api_setup fetch_token — that is the exchange being refused, and running it by hand runs it. Which change is right depends on facts this engine does not have, so put it in front of the person who owns the connection.';

/**
 * One fact about a refused profile, as DATA rather than as a sentence.
 *
 * ⚠ This indirection is the fifth attempt at one property, and the first four
 * failed the same way, so the reason is written here rather than inferred.
 *
 * The property: this line may state facts and must not prescribe a profile
 * edit, because a model holding `api_setup update` reads it. V1 banned four
 * English phrases — defeated by writing the prescription in this repo's JSON
 * call form. V2 allowlisted CLAUSE PATTERNS over a list of eight fixture shapes
 * — defeated three ways, one of them a clause keyed on `base_url`, a field the
 * fixtures never varied. V3 added `base_url` to the fixture axes — defeated by a
 * clause keyed on `token_url` instead.
 *
 * That is not a sequence of oversights, it is a loop that cannot terminate:
 * **the author of the next clause picks the condition, and a guard over inputs
 * can only cover the conditions somebody already thought of.** A profile has
 * `name`, `description`, `vault_keys`, `custom_endpoint_ack`, `rate_limit` and
 * more; every one is an axis, and enumerating them is a race against the next
 * edit.
 *
 * So the set being closed is the FACTS, not the inputs. `declinedFacts` may
 * return only members of this union, `renderDeclinedFact` is an exhaustive
 * switch over it, and **a free string cannot be pushed at all**. A new clause is
 * now a new `kind` — a typed, visible addition that the test's exhaustiveness
 * check and its kind-sequence assertion both see, rather than a `facts.push`
 * that has to be unlucky enough to fire inside somebody's fixture list.
 */
export type DeclinedFact =
  | {
      readonly kind: 'consent';
      /** `callback`: a user authorized it at the provider (the engine-written `oauth_grant.origin`).
       *  `preset`: no such record, but it goes through a built-in provider, whose tokens only a
       *  user's authorization issues — the reason the gate refuses it (`oauthGrantIsUserDelegated`).
       *  `none`: neither. */
      readonly consent: 'callback' | 'preset' | 'none';
      /** The built-in provider's id, set only with `preset`; it is one of the register's own ids or a retired one. */
      readonly preset: string | undefined;
    }
  | { readonly kind: 'grant'; readonly named: string | undefined; readonly runnable: boolean }
  | { readonly kind: 'slot'; readonly slot: string; readonly derived: string; readonly diverges: boolean }
  | {
      readonly kind: 'occupancy';
      readonly slot: string;
      /** False when `slot` is the engine-derived name, which is never hostile. */
      readonly diverges: boolean;
      readonly state: 'empty' | 'engine-written' | 'foreign';
      readonly recorded: 'no-refresh' | 'connected' | 'other';
    };

/** The facts of a refused renewal, in the order they are read out. */
export function declinedFacts(
  profile: ApiProfile,
  slotState: 'empty' | 'engine-written' | 'foreign',
): readonly DeclinedFact[] {
  const named = profile.auth?.oauth?.grant_type;
  const derived = refreshTokenKey(profile.id);
  const rawSlot: unknown = profile.auth?.oauth?.refresh_token_key;
  const slot = typeof rawSlot === 'string' ? rawSlot : derived;
  const state = profile.oauth_grant?.state;
  // A provider this engine once shipped refuses for the same reason as one it has.
  const presetId = builtInPresetOf(profile)?.id ?? retiredPresetIdOf(profile);
  return [
    profile.oauth_grant?.origin === 'callback'
      ? { kind: 'consent', consent: 'callback', preset: undefined }
      : presetId !== undefined
        ? { kind: 'consent', consent: 'preset', preset: presetId }
        : { kind: 'consent', consent: 'none', preset: undefined },
    { kind: 'grant', named, runnable: named === undefined || named === 'refresh_token' || named === 'client_credentials' },
    { kind: 'slot', slot, derived, diverges: slot !== derived },
    {
      kind: 'occupancy',
      slot,
      diverges: slot !== derived,
      state: slotState,
      // Only claimed when the slot the ENGINE writes is the slot being read;
      // otherwise the record says nothing about what is in this one.
      recorded: slot === derived && (state === 'no-refresh' || state === 'connected') ? state : 'other',
    },
  ];
}

/**
 * One fact as the operator reads it.
 *
 * The DERIVED name is printed unshaped and the PROFILE's name is shaped, and the
 * asymmetry is the point: the derived name is built by this engine from an id
 * that `_admit` pins, so it is never hostile — and shaping it was a regression,
 * because `refreshTokenKey` appends 14 characters, so any id over 50 characters
 * produced a name over the 64-character vault-key bound and the engine reported
 * its OWN slot as unprintable. `refresh_token_key` comes from the profile and
 * stays shaped.
 */
export function renderDeclinedFact(fact: DeclinedFact): string {
  switch (fact.kind) {
    case 'consent':
      if (fact.consent === 'callback') return 'a user authorized it at the provider';
      if (fact.consent === 'preset') {
        return `no consent flow is recorded behind it, but it goes through the built-in provider "${shapedForLog(fact.preset, PRESET_ID_PATTERN, 64)}", whose tokens only a user's authorization issues`;
      }
      return 'no consent flow is recorded behind it';
    case 'grant':
      if (fact.named === undefined) {
        return 'it declares no auth.oauth.grant_type, so an exchange here would post a client-credentials grant';
      }
      return fact.runnable
        ? `it declares auth.oauth.grant_type "${shapedForLog(fact.named, GRANT_TYPE_SHAPE, 40)}"`
        : `it declares auth.oauth.grant_type "${shapedForLog(fact.named, GRANT_TYPE_SHAPE, 40)}", which is neither "refresh_token" nor "client_credentials", so no exchange here can run it`;
    case 'slot':
      return fact.diverges
        ? `its refresh token is read from "${shapedForLog(fact.slot, VAULT_NAME_SHAPE, 80)}" while an exchange here stores one under "${shapedForLog(fact.derived, DERIVED_NAME_SHAPE, 80)}"`
        : `its refresh token is read from "${shapedForLog(fact.derived, DERIVED_NAME_SHAPE, 80)}"`;
    case 'occupancy': {
      const shown = fact.diverges
        ? shapedForLog(fact.slot, VAULT_NAME_SHAPE, 80)
        : shapedForLog(fact.slot, DERIVED_NAME_SHAPE, 80);
      if (fact.state === 'engine-written') return `"${shown}" holds a token this engine stored for an earlier exchange`;
      if (fact.state === 'foreign') return `"${shown}" holds a token this engine has no record of storing`;
      if (fact.recorded === 'no-refresh') return `"${shown}" is empty, and the record says the authorization returned no refresh token — a provider issues one only when the authorization asked for a scope that grants it, offline_access for example`;
      if (fact.recorded === 'connected') return `"${shown}" is empty although the record says an exchange stored a refresh token there, so the vault lost it or cannot be read`;
      return `"${shown}" is empty`;
    }
  }
}

export function oauthRenewalDeclinedDiagnosis(
  profile: ApiProfile,
  slotState: 'empty' | 'engine-written' | 'foreign',
): string {
  return `${declinedFacts(profile, slotState).map(renderDeclinedFact).join('; ')}. ${DECLINED_DIAGNOSIS_TAIL}`;
}

/**
 * One renewal per profile at a time.
 *
 * Not a nicety: `api_setup` has no in-flight guard of its own — the comment at
 * its concurrency re-read says so, and what it guarantees is that an overlapping
 * exchange cannot record a FALSE revocation, not that overlap does not happen.
 * Before this, N concurrent `http_request` calls against one expiring profile
 * started N exchanges, each presenting the same refresh token. A provider that
 * rotates rejects all but one; on a provider with reuse detection, the whole
 * grant dies. The in-repo precedent is `integrations/google/google-auth.ts ›
 * refreshInFlight`, and this is that shape.
 *
 * Keyed by profile id, so it bounds by the number of profiles. The entry is
 * removed when the renewal settles, which makes the map a coalescer and not a
 * cache: a later request renews again.
 */
const oauthRenewalsInFlight = new Map<string, Promise<void>>();

/**
 * How long a profile is held back after a failed renewal. Fixed, not doubling: the
 * renewal runs only inside a five-minute buffer before expiry, so a growing period
 * would soon reach past the expiry itself, and from then on every request goes out
 * with a dead token until a renewal succeeds. One minute bounds the posts to about
 * one a minute per profile and set of inputs in this process (the minute starts
 * when the exchange returns), and keeps a recovered provider at most a minute away.
 */
export const OAUTH_RENEWAL_BACKOFF_MS = 60 * 1000;

/**
 * Profiles held back, keyed by profile id: after a failed renewal, or after a
 * successful one that left the profile still due ({@link holdAfterSuccess}). An
 * entry is removed when a renewal succeeds and leaves the profile no longer due;
 * one whose period has passed stays until then, and only counts failures for the
 * log line.
 */
const oauthRenewalBackoff = new Map<string, {
  inputs: string;
  /** `failed`: the renewal failed. `still-due`: it succeeded, but the profile still reads as due. */
  reason: 'failed' | 'still-due';
  failures: number;
  until: number;
}>();

/**
 * What a renewal for this profile is made of, as one fingerprint: the profile's
 * whole `auth.oauth` block and the refresh token the attach already read. Two
 * renewals with the same fingerprint post the same exchange.
 *
 * `auth.oauth` carries `token_expires_at`, which every successful exchange and the
 * OAuth callback rewrite, so a new consent or a manual `fetch_token` changes the
 * fingerprint without this module having to be told. Taken from values the attach
 * holds anyway: no extra vault read, so no extra `secretAccess` event.
 */
export function oauthRenewalInputs(profile: ApiProfile, storedRefresh: string | null): string {
  return tokenFingerprint(`${JSON.stringify(profile.auth?.oauth ?? null)}\u0000${storedRefresh ?? ''}`);
}

/** How many profiles are held back right now. For tests of the map's size. */
export function oauthRenewalBackoffSizeForTests(): number {
  return oauthRenewalBackoff.size;
}

/** Forget every hold. The map is module state, so tests must not share it. */
export function resetOAuthRenewalBackoffForTests(): void {
  oauthRenewalBackoff.clear();
}

/** The two stores the attach already holds, handed to the renewal so it reads the same ones. */
interface OAuthRenewalStores {
  readonly apiStore: NonNullable<ToolContext['apiStore']>;
  readonly secretStore: NonNullable<import('../../types/index.js').IAgent['secretStore']>;
}

/**
 * After a renewal that SUCCEEDED: should the profile be held anyway?
 *
 * Yes when the profile still reads as due, because then the next request would
 * renew again, and the one after it, with nothing in between. It reads as due when
 * the exchange's new expiry never reached the profile (its save was refused), or
 * when the provider issues tokens that live less than the refresh buffer.
 *
 * The hold ends at least the longest fetch ({@link HTTP_HARD_CAP_MS} plus
 * {@link HTTP_WALL_GRACE_MS}) before the NEW token expires, so a request attached
 * while it holds is fetched on a valid token. Not covered: a request that waits for
 * a person after the attach and before it is sent (any prompt on that path, such as
 * a write confirmation or the check on a GET that looks like exfiltration); that
 * wait has no limit, and a token shorter-lived than it can expire meanwhile. The lifetime comes
 * from the exchange ({@link exchangedTokenExpiryFor}), not from the profile, which
 * in the refused-save case still describes the old token. Without a known lifetime
 * there is no bound, so there is no hold.
 *
 * The inputs are taken AFTER the renewal: the exchange may have stored a rotated
 * refresh token, and the next attach fingerprints what is there then.
 */
function holdAfterSuccess(
  profileId: string,
  stores: OAuthRenewalStores,
  newExpiry: number | 'unknown' | undefined,
): { inputs: string; ms: number } | null {
  const profile = stores.apiStore.get(profileId);
  const due = profile?.auth?.oauth?.token_expires_at;
  if (profile === undefined || typeof due !== 'number' || Date.now() < due - OAUTH_REFRESH_BUFFER_MS) return null;
  if (typeof newExpiry !== 'number') return null;
  const ms = Math.min(OAUTH_RENEWAL_BACKOFF_MS, newExpiry - HTTP_HARD_CAP_MS - HTTP_WALL_GRACE_MS - Date.now());
  if (ms <= 0) return null;
  const slot = profile.auth?.oauth?.refresh_token_key ?? refreshTokenKey(profile.id);
  return { inputs: oauthRenewalInputs(profile, stores.secretStore.resolve(slot)), ms };
}

/**
 * Renew an oauth2 access token that is about to expire, by running the SAME
 * exchange the `api_setup` tool runs — deliberately by calling that handler
 * rather than by extracting its body into a shared function.
 *
 * The exchange carries a guarantee this path must not re-implement: when two
 * exchanges for one profile overlap, the provider rejects the one that lost as
 * spent, and `api_setup` re-reads the slot before recording anything — "if the
 * slot no longer holds what went out, the rejection says nothing about what it
 * holds now, so it is no revocation". An extracted copy would be identical
 * today and would hold that line in one of two places tomorrow. A call IS the
 * same code.
 *
 * The import is dynamic because `api-setup.ts` imports this module, so a static
 * one is a cycle. That moves a load failure from build time to the first
 * refresh — which is why a test drives this path for real rather than mocking
 * the module.
 *
 * Returns nothing and throws nothing: a failed renewal leaves the vault as it
 * was and the caller attaches whatever is there. That is deliberate. The buffer
 * means the stored token is still valid at this moment, so a provider hiccup
 * must not turn into a refusal — and the existing 401 path already says what to
 * do if it really is dead. This path records no verdict of its own; the handler
 * it calls is the only thing that writes state, and it writes no revocation it
 * has not proven.
 *
 * After a failed renewal the profile is held back: no further renewal POST goes
 * out for it until a waiting period passes, as long as the renewal's inputs are
 * the same ({@link oauthRenewalInputs}). The period is one minute
 * ({@link OAUTH_RENEWAL_BACKOFF_MS} says why it does not grow). A change of input
 * lifts it at once: a new consent or a manual `fetch_token` rewrites
 * `token_expires_at`, and an edit to the profile's `auth.oauth` or a newly stored
 * refresh token changes the rest. What it does not see is a change outside those
 * inputs — any other profile field, a client
 * secret replaced in the vault, a setting fixed at the provider, a provider that
 * recovers. Those wait out the minute; reading the client credentials on every
 * request to see them would cost two vault reads, and two audit events, per call.
 *
 * Before this, a renewal that kept failing was retried on every request inside
 * the buffer, at up to sixteen seconds each, and a token endpoint that hangs is
 * never charged to the session budget, so nothing else bounded it.
 *
 * A successful renewal can hold too, when the profile still reads as due
 * afterwards; {@link holdAfterSuccess} sizes that hold by the new token's lifetime.
 *
 * The hold is a cost bound, not a verdict. It lives in this process only and
 * records nothing; the request still goes out with the stored token, exactly as
 * after a failed renewal; and a manual `fetch_token` is never held, so whoever
 * acts on the failure is not blocked by it.
 */
async function renewExpiringOAuthToken(
  profileId: string,
  agent: import('../../types/index.js').IAgent,
  inputs: string,
  stores: OAuthRenewalStores,
): Promise<void> {
  if (!mayRenewOAuthUnattended(agent)) {
    // Silent on purpose, and this is the one refusal that should be: it is the
    // ordinary state of a scoped caller, not a fault. The request goes out with
    // the stored token and the existing 401 path says what to do — which is what
    // happened before this renewal existed at all.
    return;
  }

  const running = oauthRenewalsInFlight.get(profileId);
  if (running !== undefined) return running;

  const held = oauthRenewalBackoff.get(profileId);
  if (held !== undefined && held.inputs === inputs && Date.now() < held.until) {
    const why = held.reason === 'failed'
      ? `${String(held.failures)} consecutive renewal(s) with these inputs failed`
      : 'the last renewal succeeded, but the profile still reads as due for renewal';
    process.stderr.write(
      `[lynox:http] oauth token renewal skipped for profile "${profileId}": ${why}; `
      + `the next is not attempted before ${new Date(held.until).toISOString()}. The stored token is attached unchanged.\n`,
    );
    return;
  }

  const run = runOAuthRenewal(profileId, agent).then((result) => {
    if (result.ok) {
      const after = holdAfterSuccess(profileId, stores, result.expiry);
      if (after === null) oauthRenewalBackoff.delete(profileId);
      else oauthRenewalBackoff.set(profileId, { inputs: after.inputs, reason: 'still-due', failures: 0, until: Date.now() + after.ms });
      return;
    }
    // Counted per input, for the log: a failure after the inputs changed starts again at one.
    const failures = (held !== undefined && held.reason === 'failed' && held.inputs === inputs ? held.failures : 0) + 1;
    oauthRenewalBackoff.set(profileId, { inputs, reason: 'failed', failures, until: Date.now() + OAUTH_RENEWAL_BACKOFF_MS });
  }).finally(() => {
    oauthRenewalsInFlight.delete(profileId);
  });
  oauthRenewalsInFlight.set(profileId, run);
  return run;
}

/**
 * The renewal itself. Never rejects — see the contract on the caller above.
 * `ok` only when the exchange answered `Token exchange OK`; `expiry` is then the
 * new token's expiry as the exchange computed it.
 */
async function runOAuthRenewal(
  profileId: string,
  agent: import('../../types/index.js').IAgent,
): Promise<{ ok: boolean; expiry?: number | 'unknown' | undefined }> {
  // TWO catches, not one, and the split is the point. A first draft wrapped both
  // steps together — which would have swallowed a failing import as if it were a
  // provider hiccup, leaving a packaging defect invisible for as long as nobody
  // looked. That is the same silent fallback that let a shipping gap live in this
  // repo for four months; it does not get rebuilt here.
  let mod: typeof import('./api-setup.js');
  try {
    mod = await import('./api-setup.js');
  } catch (err) {
    // A module that will not load is a build or packaging defect, not a
    // transient. It cannot be retried into working and it must not be quiet.
    process.stderr.write(
      `[lynox:http] oauth token renewal unavailable: api_setup did not load (${err instanceof Error ? err.message : String(err)}). `
      + `Profile "${profileId}" keeps its stored token until it expires; renew with api_setup fetch_token.
`,
    );
    return { ok: false };
  }

  // The RETURN VALUE is read, because almost every failure IS one. Discarding it
  // made every refusal silent while a comment claimed the two catches above
  // meant a non-transient failure "must not be quiet".
  //
  // ⚠ Two things that comment got wrong, both found by review rather than by a
  // measurement of mine:
  //
  //   · It said the branch "throws nowhere". It does: `secretStore.set` is
  //     called unguarded for the access token, and again for a rotated refresh
  //     token, in the `fetch_token` success path. The count behind the wrong
  //     claim was of `throw` STATEMENTS, which is not the same question as what
  //     can throw — and a failing vault write after the provider has already
  //     rotated is the worst outcome this path has, because the presented
  //     refresh token is spent and the new one was not stored. So the catch
  //     logs rather than swallowing.
  //   · It filtered on `Error:`, and nine of this branch's returns do not start
  //     that way — including every `Token exchange failed with HTTP …`, which is
  //     the provider rejecting the refresh token and therefore the LIKELIEST
  //     renewal failure of all. The success shape is the narrow one, so that is
  //     what gets matched instead.
  // The renewal posts to the provider and may rotate the refresh token there: an outward
  // write that runs inside this call, past the dispatch that records a mandate's writes. So
  // it is recorded here, the same way (`audit-log.ts`): no row, no renewal — the request
  // continues on the stored token.
  const trail = beginRenewalTrail(agent, profileId);
  if (trail === 'refused') {
    writeRenewalFailure(profileId, 'refused', 'the renewal could not be recorded in the instance log', agent);
    return { ok: false };
  }
  let ended = false; // one outcome per attempt, though a later step of the try can still throw
  const endTrail = (phase: AuditPhase): void => {
    if (trail === null || ended) return;
    ended = true;
    try { agent.toolContext?.auditLog?.record({ ...trail, phase }); } catch { /* the attempt row stands alone */ }
  };
  try {
    // Outside the run's member-connection notes: a refusal here goes to stderr below, and the
    // request still goes out on the stored token, so it must not halt the run as "not used".
    // When that token has already expired (or the slot is empty), the request then fails on its
    // own answer, and the run reports that answer, without the member's line.
    const answer = await outsideMemberNotes(() => mod.apiSetupTool.handler({ action: 'fetch_token', id: profileId }, agent));
    endTrail('returned');
    if (typeof answer !== 'string' || !answer.startsWith('Token exchange OK')) {
      // stderr, not a refusal to the model: the request continues on the stored
      // token, which is valid for at most the buffer, and may already have
      // expired (the renewal also runs past expiry). This is what lets an
      // operator tell a renewal that was refused from one that never ran.
      writeRenewalFailure(profileId, 'refused', typeof answer === 'string' ? answer : String(answer), agent);
      return { ok: false };
    }
    return { ok: true, expiry: mod.exchangedTokenExpiryFor(profileId) };
  } catch (err) {
    // A throw here is a vault write that failed, or something under the exchange
    // that it does not convert. Either way it must not be silent: the request
    // continues on the stored token, but the grant may now be broken in a way
    // only a log will show.
    endTrail('failed');
    writeRenewalFailure(profileId, 'threw', err instanceof Error ? err.message : String(err), agent);
    return { ok: false };
  }
}

/** The `attempt` row of a mandate's renewal, `null` for anyone else, `'refused'` when it
 *  cannot be written. Same action as the tool call it stands in for. */
function beginRenewalTrail(
  agent: import('../../types/index.js').IAgent,
  profileId: string,
): import('../../core/audit-log.js').AuditEntry | null | 'refused' {
  const principal = agent.principal;
  if (isOwnerPrincipal(principal)) return null;
  const log = agent.toolContext?.auditLog ?? null;
  if (log === null) return 'refused';
  const entry = {
    principal,
    action: 'api_setup:fetch_token',
    target: `api_setup renewal ${profileId}`,
    phase: 'attempt' as const,
    correlationId: newCorrelationId(),
    runId: agent.currentRunId,
  };
  try {
    log.record(entry);
  } catch {
    return 'refused';
  }
  return entry;
}

/**
 * One sink for a failed renewal, so the two shapes cannot drift apart.
 *
 * The detail is MASKED and stripped of control characters, and neither is
 * decoration:
 *   · `exchangeToken` puts the RAW `token_url` into its failure message, and
 *     `vetTokenEndpoint` in that same file says why that matters — "the raw
 *     value can hold anything somebody pasted, including a credential". Nothing
 *     masks `process.stderr.write`, so masking has to happen at the call.
 *   · the same string can carry a provider's own text, and a newline in it would
 *     forge a log line.
 */
function writeRenewalFailure(
  profileId: string,
  kind: 'refused' | 'threw',
  detail: string,
  agent: import('../../types/index.js').IAgent,
): void {
  let masked = detail;
  try {
    masked = agent.secretStore?.maskAll?.(detail) ?? maskEngineEnvSecrets(detail);
  } catch {
    // A masker that throws must not turn a log line into a failed request; the
    // unmasked string is then NOT written, because the whole point of this step
    // is that the raw value may hold a credential.
    masked = '<detail withheld: masking failed>';
  }
  const oneLine = masked.replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').slice(0, 300);
  process.stderr.write(
    `[lynox:http] oauth token renewal ${kind} for profile "${profileId}": ${oneLine}\n`,
  );
}

/**
 * Keep the connection this call's host resolves to on the call's ledger row
 * (`core/call-connection.ts` says what the stamp does and does not mean). The same
 * synchronous lookup the attach below makes, done first and on its own so it holds
 * whether or not a credential is attached: a profile without engine-managed auth,
 * or an agent without a vault, still talks to that connection. Written before the
 * attach's own refusals and the handler's later ones, so those calls carry it too;
 * the handler's earlier refusals (rate limits, a CRLF header) come first and do not.
 * Nothing from the tool input but the URL's host reaches it,
 * and the host only selects among profiles the user saved. Outside a tool call (a
 * bulk run's worker effect) the note is a no-op.
 */
function stampResolvedConnection(url: string, apiStore: NonNullable<ToolContext['apiStore']>): void {
  let profile: ReturnType<NonNullable<ToolContext['apiStore']>['getByHostname']>;
  try {
    profile = apiStore.getByHostname(new URL(url).hostname);
  } catch {
    return;
  }
  if (!profile) return;
  // Observability must never break the request it observes: a store that cannot
  // answer `created_at` still yields the id, with the timestamp unknown.
  let createdAt: string | null = null;
  try {
    createdAt = apiStore.connectionCreatedAt(profile.id) ?? null;
  } catch {
    createdAt = null;
  }
  // The grant is on the profile the lookup returned, so it needs no second read that could fail.
  const grantId = profile.oauth_grant?.grant_id;
  noteCallConnection({ id: profile.id, createdAt, grantId: typeof grantId === 'string' && grantId !== '' ? grantId : null });
}

/** Constant-time comparison of two hex digests. */
function digestsEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Query parameter names that would carry a credential past the header the pass checks. */
const QUERY_CREDENTIAL = /token|key|secret|password|passwd|auth|signature|session/i;

/**
 * The cheap conditions under which a request to a Shopify store may get a pass at all (Appendix
 * B, B3 steps 1–5 and 6a), in that order; `null` when all hold. Reads no vault and asks nobody.
 *
 *  1. a provisioned managed instance (the control-plane env is there);
 *  2. the shell-exec sidecar (`ToolContext.shellIsolation`), which contains what a store returns;
 *  3. exactly one profile on the host, of the store preset, whose own parameter derives exactly
 *     this host (`presetStoreHost`);
 *  4. no credential in the query;
 *  5. no credential header the model wrote itself;
 *  6a. no refusal of the control plane that still holds.
 */
function storePassPrecheck(url: string, headers: Record<string, string>, toolContext: ToolContext | undefined): string | null {
  const setupRefusal = storeSetupRefusal(toolContext);
  if (setupRefusal !== null) return setupRefusal;
  const apiStore = toolContext!.apiStore;
  let parsed: URL;
  try { parsed = new URL(url); } catch { return SHOPIFY_NOT_SET_UP; }
  const host = normalizeHostForMatch(parsed.hostname);
  const profile = apiStore?.getByHostname(parsed.hostname);
  const preset = profile?.auth?.type === 'oauth2' ? OAUTH_PRESETS.get(profile.auth.oauth?.preset_id ?? '') : undefined;
  if (profile === undefined || preset?.apiOnDerivedHost !== true || presetStoreHost(profile) !== host) {
    return 'requests to a Shopify store go only through a store connected with api_setup action "connect" (one connection per store), and this request has none. Do not send the token yourself; ask the user to connect the store.';
  }
  for (const name of parsed.searchParams.keys()) {
    if (QUERY_CREDENTIAL.test(name)) return 'a request to a Shopify store may not carry a credential in its address. Remove it; the engine attaches the store connection itself.';
  }
  for (const name of Object.keys(headers)) {
    // The name printed is the entry of the fixed set it matched, never the model's own spelling:
    // a header name the set does not hold never reaches this text.
    const known = name.toLowerCase();
    if (STORE_CREDENTIAL_HEADERS.has(known)) return `a request to a Shopify store may not carry a credential header of its own (${known}). Remove it; the engine attaches the store connection itself.`;
  }
  return storeClearanceHeld(toolContext!);
}


/**
 * The tail of the store pass (the clearance, step 6b, and the mint), the only place a request pass is
 * minted. Called by {@link attachEngineManagedAuth} after every refusal of the oauth2 branch and
 * the binding, in this order:
 *
 *  1. the container: the request's thread, or its bulk run. A request with neither is refused —
 *     what a store returns has to stay somewhere it can be found again. So is one without the
 *     stores step 3 writes to. These checks write nothing, so they come before step 2;
 *  2. the control plane's clearance, once per boot. It records the instance as one that holds a
 *     store connection, so every refusal that writes nothing comes before it;
 *  3. the containment row (`core/containment.ts`), and for a thread its `skip_extraction`, so the
 *     readers of private mode stand down as well. Written BEFORE the pass exists: a request whose
 *     row cannot be written is refused, and a request that fails after it leaves the row set;
 *  4. the pass.
 *
 * ⛔ Nothing may be inserted between 3 and 4 that can refuse without meaning it — a refusal
 * there leaves a container contained for a request that was never sent, which is the safe
 * direction, but a mint moved before 3 is a pass without a row (`store-pass-guards.test.ts`).
 *
 * The exchange of a store's token (the OAuth callback) is not a request for the store's data
 * and does not contain anything.
 */
async function mintStorePassFor(
  toolContext: ToolContext,
  container: StoreContainer,
  connection: ContainedConnection,
  /** The store host the binding was checked for (`presetStoreHost`): recorded with the containment row. */
  storeHost: string,
  origin: string,
  slot: string,
  value: string,
): Promise<{ pass: StorePass } | { refusal: string }> {
  const target: { kind: 'thread' | 'bulk_run'; id: string } | null = 'bulkRunId' in container
    ? (container.bulkRunId !== '' ? { kind: 'bulk_run', id: container.bulkRunId } : null)
    : (container.threadId !== undefined && container.threadId !== '' ? { kind: 'thread', id: container.threadId } : null);
  if (target === null) {
    return { refusal: 'a request to a Shopify store is sent only for a chat or a bulk run, and this one runs for neither, so nothing was sent. Make the request from a chat.' };
  }
  const containment = toolContext.containment;
  // Without engine.db there is a containment reader (history.db's copy) but no clearance, and
  // `contain` would throw: refused here, before anything is asked.
  if (!containment || !toolContext.exactClearance) return { refusal: CONTAINMENT_UNWRITABLE };
  const threads = target.kind === 'thread' ? toolContext.threadStore : null;
  if (target.kind === 'thread' && !threads) return { refusal: CONTAINMENT_UNWRITABLE };
  // 1b. A connection being erased contains nothing new. Asked before the clearance, which writes;
  // engine.db's trigger refuses the row in step 3 too, for a mark set during that await.
  if (containment.erasing(connection)) return { refusal: CONNECTION_ERASING };
  // 1c. One store per connection and one connection per run: a container that holds this
  // connection at another store host, or a run that holds another connection, gets nothing. Asked
  // before the clearance too, since it writes nothing; `contain` refuses the same pairs in its
  // transaction, for a row written during the await.
  let hostRefusal: StoreAttachHostRefusal | null;
  try {
    hostRefusal = containment.attachRefusal(target, connection, storeHost);
  } catch {
    return { refusal: CONTAINMENT_UNWRITABLE };
  }
  if (hostRefusal !== null) return { refusal: hostRefusal === 'other_host' ? STORE_HOST_CHANGED : STORE_SECOND_CONNECTION };
  const clearance = await toolContext.exactClearance.ensure();
  if (!clearance.ok) return { refusal: clearanceRefusalText(clearance.reason, toolContext.exactClearance.heldRefusal()) };
  try {
    containment.contain(target, connection, storeHost);
    // Read back in both records: `INSERT OR IGNORE` swallows a refused row as well.
    if (!containment.holds(target, connection, storeHost)) throw new Error('the containment row did not hold');
    // This call contained its own chat: that alone does not hold it later (`refuseIfContainedAtSend`).
    if (target.kind === 'thread') noteOwnContainment(connection);
    if (threads) {
      // Read back, not trusted: an UPDATE of a thread row that does not exist (the session's
      // insert is best-effort) changes nothing and throws nothing.
      if (threads.getThread(target.id)?.skip_extraction !== 1) threads.updateThread(target.id, { skip_extraction: true });
      if (threads.getThread(target.id)?.skip_extraction !== 1) throw new Error('the private flag did not hold');
    }
  } catch (err) {
    // A mark set while the clearance was asked is refused by engine.db's trigger: said as what it
    // is, so a bulk run halts on the erasure and not on a record it could write later.
    if (containment.erasing(connection)) return { refusal: CONNECTION_ERASING };
    if (err instanceof StoreAttachHostError) return { refusal: err.refusal === 'other_host' ? STORE_HOST_CHANGED : STORE_SECOND_CONNECTION };
    return { refusal: CONTAINMENT_UNWRITABLE };
  }
  return { pass: mintStorePass(origin, slot, value) };
}

const CONTAINMENT_UNWRITABLE = 'this engine could not record that this chat or run reads the store, so nothing was sent to the store. Try again later.';

/**
 * The refusal a chat gets for a store connection granted a scope outside the list
 * (`containedStoreScopesAllowed`), naming those scopes, or one whose grant names no scopes.
 * The way out is in its order: the app in Shopify decides what the token holds, so it is limited
 * first, and only then is the store connected again; a connect alone gets the same scopes back. The
 * owner does both; a person with access is told that the owner has to.
 */
export function storeScopesRefusal(profileId: string, granted: unknown, owner: boolean): string {
  const beyond = scopesBeyondContained(granted);
  const head = beyond === null
    ? `the Shopify store connection of api_profile "${profileId}" was connected before lynox recorded what a connection may read, so a chat reads nothing through it and nothing was sent to the store. `
    : `the Shopify store connection of api_profile "${profileId}" was granted more than a chat may read through (${beyondList(beyond)}), so a chat reads nothing through it and nothing was sent to the store. `;
  return head + (owner
    ? 'Tell the user to limit the store\'s app in Shopify to scopes for products, files, inventory and translations, then connect the store again with api_setup action "connect".'
    : 'Tell the user that the owner of this lynox instance has to limit the store\'s app in Shopify to scopes for products, files, inventory and translations, then connect the store again.');
}

function beyondList(beyond: { named: readonly string[]; others: boolean }): string {
  if (beyond.named.length === 0) return 'scopes this engine does not name';
  return beyond.others ? `${beyond.named.join(', ')} and others` : beyond.named.join(', ');
}

/** The store refusals a bulk run halts on by name, keyed by their text (each one constant). */
const STORE_ATTACH_REFUSALS: ReadonlyMap<string, StoreAttachRefusal> = new Map<string, StoreAttachRefusal>([
  [SHOPIFY_SELF_HOSTED, 'shopifySelfHosted'],
  [SHOPIFY_NOT_SET_UP, 'shopifyNotSetUp'],
  [SHOPIFY_UNCONFIRMED, 'shopifyUnconfirmed'],
  [SHOPIFY_NOT_CLEARED, 'shopifyNotCleared'],
  [CONTAINMENT_UNWRITABLE, 'containmentUnwritable'],
  [CONNECTION_ERASING, 'connectionErasing'],
  [STORE_HOST_CHANGED, 'containedTarget'],
  [STORE_SECOND_CONNECTION, 'containedTarget'],
]);

/**
 * The cause behind a refusal of {@link attachEngineManagedAuth}, when it is one of the store's
 * own: compared to the whole text, with or without the `Error: ` the refusal carries. Null for
 * any other refusal (no connection, a credential of the request's own, a profile's).
 */
export function storeAttachRefusal(refusal: string): StoreAttachRefusal | null {
  return STORE_ATTACH_REFUSALS.get(refusal.startsWith('Error: ') ? refusal.slice('Error: '.length) : refusal) ?? null;
}

/**
 * Whether the switch of {@link storeExchangePassFor}'s step 0 is on, read at each call. The one
 * reading of it: the exchange asks it, and so do the session that decides whether the system
 * prompt names the store preset (`core/session.ts`) and {@link storeConnectOff}, which names the
 * cause on the pages. Those only follow it; the exchange is the boundary.
 */
export function shopifyExchangeSwitchOn(): boolean {
  const sw = process.env['LYNOX_SHOPIFY_EXCHANGE'];
  return sw === '1' || sw === 'true';
}

/**
 * Why a store connect on this instance ends in a refusal whatever the request carries, for the
 * pages that offer the connect and the page that refuses it: a self-hosted instance first, since
 * no switch changes that (step 1 of {@link storeExchangePassFor} refuses it once the switch is
 * on), then the switch of step 0; `null` when neither holds. It decides nothing:
 * {@link storeExchangePassFor} stays the boundary.
 */
export function storeConnectOff(): 'self_hosted' | 'switched_off' | null {
  if (controlPlaneFromEnv() === null) return 'self_hosted';
  return shopifyExchangeSwitchOn() ? null : 'switched_off';
}

/**
 * Why {@link storeExchangePassFor} minted no pass, for the connect callback's page: the switch is
 * off, a self-hosted instance, a managed one that misses a part, the control plane did not answer
 * or refused, or the callback, its token URL and the profile on the host are not one store.
 */
export type StoreExchangeRefusal = 'switched_off' | 'self_hosted' | 'not_set_up' | 'unconfirmed' | 'not_cleared' | 'not_this_store' | 'erasing';

/**
 * The token exchange's pass (PRD Appendix B4), for the connect callback alone, once the store's
 * signature on the callback held (`callback`). When any condition fails, the cause instead
 * ({@link StoreExchangeRefusal}), and the exchange is then refused as before. In this order:
 *  0. the switch `LYNOX_SHOPIFY_EXCHANGE` is on (`1` or `true`); off by default;
 *  1. a provisioned managed instance, with the clearance and the store binding;
 *  2. the shell-exec sidecar;
 *  3. exactly the callback's profile on the host, of the store preset, whose own parameter
 *     derives this host (`presetStoreHost` is `null` for any other preset), and the token URL is
 *     that store's token endpoint;
 *  4. the connection is not being erased (`containment-erasure.ts`);
 *  6. the control plane's clearance, which records the instance as one that holds a store
 *     connection. `ensure` refuses during a refusal's backoff without a call (6a) and asks once
 *     otherwise (6b). It runs before the exchange, because the exchange needs the pass: a failed
 *     exchange has set the record all the same, which then means "an exchange was sent".
 * The pass covers `body`, the exchange's body as `serializeTokenBody` writes it.
 */
export async function storeExchangePassFor(
  callback: VerifiedStoreCallback,
  tokenUrl: string,
  body: string,
  toolContext: ToolContext | undefined,
): Promise<StorePass | StoreExchangeRefusal> {
  if (!shopifyExchangeSwitchOn()) return 'switched_off';
  if (controlPlaneFromEnv() === null) return 'self_hosted';
  if (!toolContext?.exactClearance || !toolContext.storeBindingDigest) return 'not_set_up';
  if (toolContext.shellIsolation.kind !== 'sidecar') return 'not_set_up';
  let parsed: URL;
  try { parsed = new URL(tokenUrl); } catch { return 'not_this_store'; }
  const origin = storeOriginOf(parsed);
  if (origin === null || origin !== callback.origin || parsed.pathname !== STORE_EXCHANGE_PATH || parsed.href.includes('?')) return 'not_this_store';
  const profile = toolContext.apiStore?.getByHostname(parsed.hostname);
  if (profile === undefined || profile.id !== callback.profileId || presetStoreHost(profile) !== normalizeHostForMatch(parsed.hostname)) return 'not_this_store';
  // 4. The connection is not being erased: no token is fetched for it while its mark stands.
  if (toolContext.containment?.erasing({ kind: 'api', connectionId: profile.id }) === true) return 'erasing';
  const clearance = await toolContext.exactClearance.ensure();
  if (!clearance.ok) return clearanceRefusalCause(clearance.reason, toolContext.exactClearance.heldRefusal());
  return mintStoreExchangePass(origin, body);
}

async function attachEngineManagedAuth(
  url: string,
  headers: Record<string, string>,
  toolContext: ToolContext | undefined,
  agent: import('../../types/index.js').IAgent,
  /** The request may change something there ({@link isWriteMethod} of the method sent). */
  write: boolean,
  /** What a request to a store is contained under (`core/containment.ts`): the calling agent's
   *  thread ({@link containerOf}), or a bulk run's id. Every caller names it; the source guard
   *  (`store-pass-guards.test.ts`) lists each with its rule. */
  container: StoreContainer,
): Promise<AttachedAuth> {
  // A request to a Shopify store goes out only under a store pass (`core/shopify-host.ts`): checked
  // here, before the profiles, the vault and the `!apiStore || !vault` exit below, so it holds whatever
  // the request carries and whether or not a profile exists. `http_request`, the write-context
  // reads and a bulk run's requests all pass through here before they send.
  // Whether this request goes to a Shopify store. Such a request goes out only under a store
  // pass (B3): the cheap conditions are checked here, before the profiles, the vault and the
  // `!apiStore || !vault` exit below; the binding and the control plane's clearance at the end
  // of the oauth2 branch, after its cheaper refusals.
  const toStore = isShopifyAdminUrl(url);
  if (toStore) {
    const early = storePassPrecheck(url, headers, toolContext);
    if (early !== null) return { refusal: `Error: ${early}` };
  }
  const vault = agent.secretStore;
  const apiStore = toolContext?.apiStore;
  if (apiStore) stampResolvedConnection(url, apiStore);
  // A profile on a provider's API host that does not go through the provider: saved before
  // `api_setup` refused one, or loaded from a file. Its writes are refused before its credential
  // is read and before the write question, with or without a vault: the provider's customer text
  // and write question are about writes and a connection with write access. Its reads go on as
  // before. (A write that names a vault secret itself is asked about that secret first, in
  // agent.ts, before this runs.) Looked up for a write only, and only the URL parse is caught:
  // anything else that throws while the profiles are looked up fails the write rather than
  // letting it through, and a read never looks.
  let astray: { profile: ApiProfile; provider: OAuthPreset } | undefined;
  let parsed = true;
  try { new URL(url); } catch { parsed = false; } // invalid URL — assertHostPolicy reports it downstream
  if (write && parsed && apiStore) {
    for (const p of profilesOnHost(url, apiStore)) {
      const provider = providerNotFollowed(p);
      if (provider) { astray = { profile: p, provider }; break; }
    }
  }
  if (astray && write) {
    return { refusal: `Error: writes to ${astray.provider.label} go through this engine's built-in "${astray.provider.id}" provider, which shows the user what lynox may do there and asks each write with what it sends. api_profile "${astray.profile.id}" signs in another way, so this write was not sent; reading through it works as before. To write, change this profile with api_setup action "update" to auth.type "oauth2" with auth.oauth.preset_id "${astray.provider.id}" (one host holds one profile), then connect it with api_setup action "connect"; it reads again once it is connected.` };
  }
  // A store request past the precheck needs the vault for its pass: without one this instance
  // misses a part, and the request would otherwise go on without a pass and be refused as a page.
  if (toStore && (!apiStore || !vault)) return { refusal: `Error: ${SHOPIFY_NOT_SET_UP}` };
  if (!apiStore || !vault) return {};

  let profile: ReturnType<NonNullable<ToolContext['apiStore']>['getByHostname']>;
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
    profile = apiStore.getByHostname(hostname);
  } catch {
    return {}; // invalid URL — assertHostPolicy reports it downstream
  }
  if (!profile) {
    // Two profiles on one host — only the boot can leave that behind, since a
    // save of the second is refused. The engine used to attach whichever had
    // loaded last, silently. Now it attaches nothing and says why, but only when
    // a credential is at stake: two public (`none`) profiles on one host have
    // nothing to mix up, and blocking their requests would help no one.
    const conflict = apiStore.getHostConflict(hostname);
    const credentialed = conflict?.some((id) => {
      const type = apiStore.get(id)?.auth?.type;
      return type !== undefined && type !== 'none';
    });
    if (conflict && credentialed) {
      // The model cannot know which of the two is still wanted, so the text sends
      // it to the user rather than to a delete.
      return { refusal: `Error: more than one api_profile maps to ${hostname} (${conflict.join(', ')}), so the engine cannot tell which stored credential this request should carry, and it sends none. Ask the user which profile to keep; the other one then has to be deleted or given a different base_url.` };
    }
    return {};
  }
  const auth = profile.auth;
  if (!auth) return {};
  // A provider on the host it derives (Shopify): the profile's base has to be the store its own
  // parameter derives, over https. `slotMayReach` below keeps the token off any other host as
  // well; this says why, where its sentence would point at the base the request goes to.
  const attachPreset = auth.type === 'oauth2' && auth.oauth?.preset_id !== undefined ? OAUTH_PRESETS.get(auth.oauth.preset_id) : undefined;
  if (attachPreset?.apiOnDerivedHost === true && presetStoreHost(profile) === null) {
    return { refusal: `Error: api_profile "${profile.id}" connects one ${attachPreset.label} store, and its base_url is not https on the store its auth.oauth.preset_params derive. The token was not attached. Make the two name the same store with api_setup action "update".` };
  }
  // Before any vault read or renewal: a profile that will be refused here costs no secret access.
  if ((auth.type === 'header' || auth.type === 'oauth2') && typeof auth.header_name === 'string' && isRequestShapingHeaderName(auth.header_name)) {
    return { refusal: shapingSlotRefusal(profile.id) };
  }
  // Every read below, the renewal's included, goes through the profile's view: a profile a
  // mandate wrote does not get the environment's values or a preset account's credentials.
  // A release of the owner's name to such a profile counts for the grant it was given to: the
  // reader is the run's principal. And only for a request to the base it was given for: the
  // profile is found by hostname, so another port of the host reaches it too.
  const readCtx = {
    principal: agent.principal,
    ends: toolContext?.mandateEnds ?? null,
    releases: requestMatchesBase(profile, url) ? toolContext?.secretReleases ?? null : null,
  };
  const secretStore = secretsForProfile(vault, profile, apiStore, readCtx);
  // Where the profile's own secrets may go: the destinations each is bound to, and those of the
  // releases that stand for this reader. The attach never widens one.
  const bindCtx: BindingCtx = { bindings: toolContext?.vaultNameBindings ?? null, store: vault, read: readCtx };
  /** The first of `names` this profile may not send to `url` as a secret of its own, if any. A name
   *  the profile's view withholds is left to the withheld answer below, which says why. */
  const unboundOf = (names: ReadonlyArray<string | undefined>): string | undefined =>
    unboundName(apiStore, names.filter((n) => typeof n !== 'string' || withheldFrom(vault, profile, apiStore, [n], readCtx).length === 0), profile, url, 'request', bindCtx);

  /** The profile as it stood when its credential was read: re-read after the oauth2 renewal. */
  let held: ApiProfile = profile;
  /** Replace the slot case-insensitively so no second, differently-cased entry survives. */
  const put = (name: string, value: string): AttachedAuth => {
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === name.toLowerCase()) delete headers[k];
    }
    headers[name] = value;
    return { slot: name.toLowerCase(), profile: held };
  };
  /** The first of `names` that holds a token this request may not carry to `url`, if any. */
  const slotOffGrant = (names: ReadonlyArray<string | undefined>): string | undefined =>
    names.find((n): n is string => typeof n === 'string' && !slotMayReach(apiStore, n, 'request', url, profile, bindCtx));

  // The engine is about to hand a stored credential to this host, so the host must
  // be vetted or carry a recorded human acceptance. `isVettedEgressHost`, not
  // `isAllowlistedEndpoint`: the latter also vouches for `*.openai.azure.com`, a
  // namespace ANY account can register (see its own docstring). Under the broader
  // check, a prompt-injected agent could point a profile at `x.openai.azure.com`,
  // save it with no human prompt because it reads as allowlisted, and have the
  // engine attach a vault credential to an attacker's host — past the scan that
  // would otherwise have caught it, since the engine's own slot is exempt.
  // Same question api_setup asks when it decides whether to prompt for acceptance.
  // They must agree: when they did not, the attach demanded an ack that api_setup
  // would never create — see isVettedEgressHost.
  const hostVetted = isVettedEgressHost(url) || isEndpointAcked(profile.custom_endpoint_ack, url);

  if (auth.type === 'oauth2') {
    // Wave 5d runtime egress gate (base_url parity with fetch_token). A profile can
    // enter the store without passing the save-time gate (loadFromDirectory at boot,
    // or a JSON dropped into the apis dir), so re-verify here, fail-closed.
    if (!hostVetted) {
      return { refusal: `Error: api_profile "${profile.id}" maps to a non-vetted sub-processor (${hostname}) with no recorded acceptance — refusing to attach the managed access_token to that host. Re-save the profile via api_setup({ action: "update", ... }) and accept controller-responsibility when prompted to unblock.` };
    }
    // HTTPS only, like basic, bearer and header. The access token is a bearer
    // credential that holds until it expires, so "rotatable" is no reason to send it
    // in clear. Before the revoked-grant check and the renewal below: a request that
    // will be refused must not read the vault or run an exchange first.
    if (!url.toLowerCase().startsWith('https://')) {
      return { refusal: `Error: api_profile "${profile.id}" uses a stored access token — refusing to attach it over a non-HTTPS URL. Use https://.` };
    }
    // A connection someone else made with their own login is theirs: said here, with who and
    // which, before anything below reads the vault or falls to "no access token".
    const memberRefusal = refuseMemberConnection(profile, agent.principal, toolContext?.mandateEnds ?? null);
    if (memberRefusal !== null) return { refusal: memberRefusal };
    // Before the revoked-grant check and the renewal: a request this refuses reads nothing.
    const offGrant = slotOffGrant([accessTokenKey(profile.id)]);
    if (offGrant !== undefined) {
      // A store's own connection asked for a path its token does not go to: said as that, since the
      // general text below ("to its base_url") is true of the host and wrong about the path.
      const store = storePathRefusal(profile, url);
      return { refusal: store ?? slotReachRefusal(profile.id, offGrant, hostname, clientlessSlot(apiStore, offGrant)) };
    }
    // A revoked grant is said so here, before a request goes out, rather than
    // after it comes back 401 — where the hint below would call it an expired
    // token and send the model to fetch_token, which cannot help. Only while the
    // vault still holds the token that was rejected (or none): a different one
    // is the way back, and it is also how a verdict another process reached on
    // a stale view of the vault steps aside once this one holds the newer token.
    // And only for a refresh-token profile — the only kind a revocation is ever
    // recorded for; one moved to client credentials since has no refresh token
    // to hand back, and the text would send the user after one.
    if (hasRevokedGrant(profile)) {
      const refreshKey = profile.auth?.oauth?.refresh_token_key ?? refreshTokenKey(profile.id);
      const current = secretStore.resolve(refreshKey);
      if (current === null || tokenFingerprint(current) === profile.oauth_grant?.revoked_fp) {
        // A provider this engine once shipped: neither a new consent nor a pasted token renews
        // it here, so the refusal names the way that exists (the 401 reminder's, as fixed text).
        // Its one value is the profile id, which the store admits only in its pinned shape
        // (`PROFILE_ID_PATTERN`, at save and at load); nothing the provider sent goes in.
        if (retiredPresetIdOf(profile) !== undefined) {
          return { refusal: `Error: the provider rejected the stored refresh token of api_profile "${profile.id}" as revoked or expired, and this profile was set up through a built-in provider this engine no longer has, so it cannot be renewed here. Do not ask the user for a token, and do not call api_setup fetch_token or connect for it. Tell the user. Another way of signing in to the same API replaces this connection, because one host holds one profile: ask the user first, then delete this profile and create the new one.` };
        }
        // Both values are profile-controlled and this refusal is the model's to read,
        // outside the untrusted-data wrap: `revokedGrantMessage` shapes them, for this
        // caller and for `fetch_token` alike.
        return { refusal: revokedGrantMessage(
          profile.id,
          refreshKey,
          refreshTokenKey(profile.id),
          profile.oauth_grant?.revoked_at,
          OAUTH_PRESETS.get(profile.auth?.oauth?.preset_id ?? '') !== undefined,
        ), reconnect: attachPreset?.expiringParam !== undefined && attachPreset.apiOnDerivedHost === true ? 'ended' : undefined };
      }
    }
    // Profile drives — the agent should NOT have to remember which vault key holds
    // the current access_token. Prevents two failure modes: a stale key re-referenced
    // after api_setup recreated the profile (staging 2026-05-18: fetch_token had
    // written SHOPIFY_SEO_ACCESS_TOKEN, the agent kept reaching for
    // SHOPIFY_ACCESS_TOKEN → 401 forever), and rotation, where every later request
    // should pick up a freshly minted token automatically.
    // Renew before attaching, not after a 401 comes back. Two reasons it has to
    // be here rather than in a worker: a worker would have to know every profile
    // and guess a frequency, and it would keep alive connections nobody uses —
    // for a 24-hour token that is a daily exchange, and a daily secret write, for
    // a shop untouched for months. This runs only for a token about to be used.
    //
    // Ordered after the revoked-grant check, and that order is LOAD-BEARING:
    // it is least-secret-exposure. A path that is going to refuse must not read
    // the client secret.
    //
    // ⚠ The first draft of this comment claimed the opposite — that the order was
    // "a cost and clarity choice, not a correctness property" — on the strength of
    // a mutation that survived. The mutation survived because the test vault's
    // `resolve` is silent and publishes nothing, so the quantity the swap changes
    // was not one the instrument could report. Measured properly, by recording
    // what `resolveSecretRefs` is asked for: in this order a refused request
    // reads neither the client id nor the client secret; with the two swapped it
    // reads both.
    //
    // ⚠ NOT "resolves nothing", which an earlier wording claimed and this file's
    // own test contradicts — the revoked-grant check above reads the refresh key
    // itself, deliberately, to decide whether the recorded revocation still
    // applies. The property is about the CLIENT SECRET, and it is narrower than
    // the first wording: inside `fetch_token` several other refusals do come
    // after those reads, so this order buys the revoked case and not a general
    // rule.
    //
    // `fetch_token` does short-circuit on a revoked grant before it POSTs and
    // before any secret WRITE (`api-setup.ts`, "posting the very token the
    // provider already rejected only repeats the rejection"). What it does not sit
    // before is the READS: client_id and client_secret are resolved first, then
    // the refresh token, and only then does it return. Each resolve publishes a
    // `secretAccess` audit event in the real store, so the swap buys three vault
    // reads of a credential on a request that was never going to be sent.
    // A chat reads a store only through a connection whose token cannot read customers, orders or
    // deliveries (`containedStoreScopesAllowed`). Asked before the renewal and the access token is
    // read, so a refused request renews nothing, contains nothing and sends nothing; asked again
    // below, after the renewal's await. A bulk run is not held here: what it reads stays on the
    // run's own page and never enters a chat.
    if (toStore && 'threadId' in container && !containedStoreScopesAllowed(profile.oauth_grant?.granted_scope)) {
      return { refusal: `Error: ${storeScopesRefusal(profile.id, profile.oauth_grant?.granted_scope, isOwnerPrincipal(agent.principal))}`, scopes: { granted: profile.oauth_grant?.granted_scope } };
    }
    const expiresAt = profile.auth?.oauth?.token_expires_at;
    // A store preset's token is never renewed by the exchange below (B3): only the callback mints
    // it, and it binds it to the store there. A store whose tokens expire is refreshed in the
    // engine instead (`store-token-refresh.ts`), under a pass that only a connection whose binding
    // holds gets, and the refresh binds the new token again. Asked before the refresh slot is
    // read, so a store connection costs no vault read for the exchange's checks.
    if (attachPreset?.apiOnDerivedHost === true && typeof expiresAt === 'number' && Date.now() >= expiresAt - OAUTH_REFRESH_BUFFER_MS) {
      if (attachPreset.expiringParam !== undefined && toolContext !== undefined) {
        const { refreshStoreToken, storeClientMisnamedText } = await import('../../core/store-token-refresh.js');
        const outcome = await refreshStoreToken(profile.id, 'due', { toolContext: { ...toolContext, apiStore }, secretStore, principal: agent.principal, runId: agent.currentRunId });
        // Named, not silent: a token that cannot be renewed for this reason would fail on its own
        // within minutes, with nothing to say why.
        if (outcome === 'client-misnamed') return { refusal: `Error: ${storeClientMisnamedText(profile.id, false)}`, reconnect: 'client-misnamed' };
        if (outcome === 'erasing') return { refusal: `Error: ${CONNECTION_ERASING}` };
      } else {
        process.stderr.write(`[lynox:http] oauth token renewal skipped for profile "${profile.id}": a store connection is renewed by connecting it again\n`);
      }
    } else if (typeof expiresAt === 'number' && Date.now() >= expiresAt - OAUTH_REFRESH_BUFFER_MS) {
      // Asked HERE rather than inside the renewal because only this scope can
      // answer the second argument: whether the vault actually holds a refresh
      // token for this profile. The profile can NAME a slot that is empty.
      const refreshSlot = profile.auth?.oauth?.refresh_token_key ?? refreshTokenKey(profile.id);
      // ONE vault read, two questions. The gate needs only "is something there",
      // the diagnosis needs "and whose is it" — reading the slot twice would be
      // two `secretAccess` audit events for one answer.
      //
      // ⚠ The gate is handed `stored !== null`, NOT `slotState !== 'empty'`, and
      // the difference is one value: `oauthRefreshSlotState` reads an EMPTY
      // STRING as empty, while the expression this replaced counted it as a
      // stored token. Routing the gate through the three-valued state would have
      // flipped a hand-built profile with `''` in its slot from refused to
      // PERMITTED — a permissive change, in a security gate, as a side effect of
      // a logging refactor. `SecretStore.set` has no empty-value guard, so the
      // value is reachable. Whether `''` should mean "no token" is a real
      // question and not this change's to answer.
      const stored = secretStore.resolve(refreshSlot);
      const slotState = oauthRefreshSlotState(profile, refreshSlot, stored);
      if (oauthProfileMayBeRenewedUnattended(profile, stored !== null)) {
        await renewExpiringOAuthToken(profile.id, agent, oauthRenewalInputs(profile, stored), { apiStore, secretStore });
      } else {
        process.stderr.write(
          `[lynox:http] oauth token renewal declined for profile "${profile.id}": ${oauthRenewalDeclinedDiagnosis(profile, slotState)}\n`,
        );
      }
    }

    // The renewal above is the one await on this path before the token is read: it may have saved
    // the profile, and an exchange it made may have minted. Read the profile again here, with no
    // await between this and the token read below, so the grant reported with the slot is the one
    // the token was stored under. A profile removed meanwhile keeps the one this attach began with.
    held = apiStore.get(profile.id) ?? profile;
    // The scopes asked again on the profile as read now: a connect may have saved a wider grant
    // with its own token and binding while the renewal above waited.
    if (toStore && 'threadId' in container && !containedStoreScopesAllowed(held.oauth_grant?.granted_scope)) {
      return { refusal: `Error: ${storeScopesRefusal(profile.id, held.oauth_grant?.granted_scope, isOwnerPrincipal(agent.principal))}`, scopes: { granted: held.oauth_grant?.granted_scope } };
    }
    const tokenKey = accessTokenKey(profile.id);
    const resolved = secretStore.resolve(tokenKey);
    if (!resolved) {
      return { refusal: `Error: api_profile "${profile.id}" is oauth2 but the vault has no access_token under "${tokenKey}". Mint one first with: api_setup({ action: "fetch_token", id: "${profile.id}" }). Requires client_id + client_secret already stored under the keys configured in auth.oauth.` };
    }
    // Some APIs take the access token in a header of their own and answer
    // `Authorization: Bearer` with 401, so the grant succeeds and every request
    // after it fails. `header_name` names that header, and the token goes in raw,
    // as for a `header` profile. Unset, or set to Authorization itself, it stays
    // `Bearer`, which is what every profile saved before this sent.
    // Same name check as the `header` branch below: the name comes from the profile.
    // `typeof` first: a file-loaded profile is unvalidated, `.test(123)` passes on "123",
    // and `.toLowerCase()` below would then throw instead of refusing.
    if (auth.header_name !== undefined && (typeof auth.header_name !== 'string' || !HTTP_HEADER_NAME.test(auth.header_name))) {
      return { refusal: `Error: api_profile "${profile.id}" has an auth.header_name that is not a valid header name, so the access token was not attached. Fix it with api_setup action="update" (for example "X-Api-Key").` };
    }
    const ownHeader = auth.header_name !== undefined && auth.header_name.toLowerCase() !== 'authorization'
      ? auth.header_name
      : undefined;
    // An account connected through a built-in provider takes its token as `Bearer`, or in the
    // header the provider itself names (Shopify): the header name a profile names is the model's
    // choice, and it would reach the provider on every request, a bulk run's included, where no
    // question shows it.
    if (ownHeader !== undefined && auth.oauth?.preset_id !== undefined) {
      return { refusal: `Error: api_profile "${profile.id}" is connected through a built-in provider and names its own header for the token (auth.header_name), which nothing shows before it is sent, so the token was not attached. Remove auth.header_name with api_setup action="update".` };
    }
    // A built-in provider that documents its own token header gets it, set by the provider and not
    // by the profile. Held to the same name checks as a profile's: a header that reshapes the
    // request is refused even from here.
    const presetHeader = attachPreset !== undefined ? presetTokenHeaderName(attachPreset) : undefined;
    if (presetHeader !== undefined && (!HTTP_HEADER_NAME.test(presetHeader) || isRequestShapingHeaderName(presetHeader))) {
      return { refusal: `Error: the built-in provider "${attachPreset?.id ?? ''}" names a token header this engine does not send, so the access token of api_profile "${profile.id}" was not attached.` };
    }
    const tokenHeader = presetHeader !== undefined && presetHeader.toLowerCase() !== 'authorization' ? presetHeader : ownHeader;
    const oauthSlot = tokenHeader ?? 'Authorization';
    const oauthValue = tokenHeader !== undefined ? resolved : `Bearer ${resolved}`;
    // The vault value came back from a token endpoint; it enters a header here.
    if (/[\r\n\0]/.test(oauthValue)) {
      return { refusal: `Error: api_profile "${profile.id}" holds an access token containing CRLF/null — refusing to send it. Mint a new one with api_setup({ action: "fetch_token", id: "${profile.id}" }).` };
    }
    if (toStore) {
      // Step 7: the token in the slot is the one the callback bound to this profile and store.
      const storeHost = presetStoreHost(profile);
      const origin = storeHost === null ? null : `https://${storeHost}`;
      // From the profile as read after the refresh above, with the token: a refresh binds its new
      // token in the same save, and the profile this attach began with still holds the old binding.
      const bound = held.oauth_grant?.store_binding;
      const digest = origin === null ? null : toolContext?.storeBindingDigest?.(profile.id, origin, resolved) ?? null;
      if (storeHost === null || origin === null || typeof bound !== 'string' || digest === null || !digestsEqual(digest, bound)) {
        // An expiring connection whose binding a refresh took away ended there: a bulk run says so.
        const ended = typeof bound !== 'string' && attachPreset?.expiringParam !== undefined && (held.oauth_grant?.state === 'refresh-dead' || typeof held.auth?.oauth?.token_expires_at === 'number');
        return { refusal: `Error: the Shopify store connection of api_profile "${profile.id}" is not the one this engine connected, so nothing was sent to the store. Connect it again with api_setup action "connect".`, reconnect: ended ? 'ended' : undefined };
      }
      // Step 6b, the containment and the pass: after every refusal above, so a request refused
      // there records nothing and contains nothing (`mintStorePassFor`). The pass's own checks
      // (path, encoding, access tokens, `store-pass.ts`) run at the send, after this: a request
      // they refuse has contained the chat without anything sent, the safe direction.
      const minted = await mintStorePassFor(toolContext!, container, { kind: 'api', connectionId: profile.id }, storeHost, origin, oauthSlot, oauthValue);
      if ('refusal' in minted) return { refusal: `Error: ${minted.refusal}` };
      const renew = attachPreset?.expiringParam !== undefined && toolContext !== undefined
        ? async (): Promise<StoreRefreshOutcome> => {
          const { refreshStoreToken } = await import('../../core/store-token-refresh.js');
          return refreshStoreToken(profile.id, 'unauthorized', { toolContext: { ...toolContext, apiStore }, secretStore, principal: agent.principal, runId: agent.currentRunId });
        }
        : undefined;
      return { ...put(oauthSlot, oauthValue), pass: minted.pass, renew };
    }
    return put(oauthSlot, oauthValue);
  }

  if (auth.type === 'basic' && auth.basic_format === 'user_pass_split') {
    // The model CANNOT do this one itself: Basic is base64(user:pass) and it never
    // holds either half, only `secret:NAME` refs resolved after it has composed the
    // header. You cannot Base64-encode a value you do not have.
    if (!hostVetted) {
      return { refusal: `Error: api_profile "${profile.id}" maps to a non-vetted sub-processor (${hostname}) with no recorded acceptance — refusing to attach the stored credentials to that host. Re-save the profile via api_setup({ action: "update", ... }) and accept controller-responsibility when prompted to unblock.` };
    }
    // HTTPS only, as for every stored credential. This one is a long-lived password
    // the operator typed once; `getByHostname` keys on hostname alone, so without
    // this an `http://` URL to the same host would ship it clear.
    if (!url.toLowerCase().startsWith('https://')) {
      return { refusal: `Error: api_profile "${profile.id}" uses stored credentials — refusing to attach them over a non-HTTPS URL. Use https://.` };
    }
    // Explicit keys win; otherwise the first two `vault_keys` IN ORDER. A profile
    // carrying both would otherwise authenticate as whichever the array listed first.
    const userKey = auth.username_key ?? auth.vault_keys?.[0];
    const passKey = auth.password_key ?? auth.vault_keys?.[1];
    if (!userKey || !passKey) {
      return { refusal: `Error: api_profile "${profile.id}" is basic/user_pass_split but does not name two vault keys. Set auth.username_key and auth.password_key (or list both in auth.vault_keys, username first) via api_setup({ action: "update", ... }).` };
    }
    const protectedKeys = [userKey, passKey].filter(k => isProtectedSecretWrite(k));
    if (protectedKeys.length > 0) {
      return { refusal: protectedKeyRefusal(profile.id, protectedKeys.map((k) => shapedForLog(k, VAULT_NAME_SHAPE, 80)).join(' + ')) };
    }
    const offGrant = slotOffGrant([userKey, passKey]);
    if (offGrant !== undefined) return { refusal: slotReachRefusal(profile.id, offGrant, hostname, clientlessSlot(apiStore, offGrant)) };
    const unbound = unboundOf([userKey, passKey]);
    if (unbound !== undefined) return { refusal: `Error: ${unboundNameText(unbound, profile.id)}` };
    const user = secretStore.resolve(userKey);
    const pass = secretStore.resolve(passKey);
    // Truthiness, not a null check: an EMPTY vault value would ship
    // `Basic base64("ck:")` — a half-credential that reads as an auth failure
    // rather than as a missing secret.
    if (!user || !pass) {
      const withheld = withheldFrom(vault, profile, apiStore, [userKey, passKey], readCtx);
      if (withheld.length > 0) return { refusal: `Error: api_profile "${profile.id}": ${withheldText(withheld, !requestMatchesBase(profile, url))}` };
      const missing = [user ? null : userKey, pass ? null : passKey]
        .filter((k): k is string => typeof k === 'string')
        .map((k) => shapedForLog(k, VAULT_NAME_SHAPE, 80))
        .join(' + ');
      return { refusal: `Error: api_profile "${profile.id}" is basic/user_pass_split but the vault has no usable value for ${missing}. Ask the user for the credential with ask_secret, then retry.` };
    }
    return put('Authorization', `Basic ${Buffer.from(`${user}:${pass}`, 'utf-8').toString('base64')}`);
  }

  if (auth.type === 'bearer' || auth.type === 'header') {
    // The last two types the model still had to attach by hand — and the reason a
    // bexio connection could not be made at all on 2026-08-08. The model CAN compose
    // these (the value goes on the wire as-is), but it cannot survive doing so: it
    // holds only a `secret:NAME` ref that agent.ts resolves before this handler runs,
    // so the scanner sees the real credential, and for a token shaped like one it
    // knows (a JWT, `ghp_…`, `sk-…`) it blocks the request to the very host the
    // operator authorised. bexio issues JWTs, so `bearer` there had NO working path.
    //
    // Below this line every exit is a `hint`, not a `refusal`, except the three that
    // catch a profile reaching for something it may not have.
    const tokenKey = auth.vault_keys?.[0];
    if (!tokenKey) {
      return { hint: () => `api_profile "${profile.id}" is auth.type="${auth.type}" but names no vault key, so the engine could not attach the credential. Set auth.vault_keys: ["YOUR_KEY_NAME"] via api_setup({ action: "update", ... }) and store the value with ask_secret.` };
    }
    // The same bound the oauth2 branch has, but the oauth2 branch gets it elsewhere:
    // its key is derived from the profile id, and the ApiStore admission gate refuses an
    // oauth2 profile whose derived slot is protected (`protectedDerivedSlot`), so
    // no such profile reaches this function. Deriving alone bounds nothing — the id
    // is the agent's too. This name comes from the PROFILE, which a prompt-injected agent can author:
    // without it, `vault_keys: ['ANTHROPIC_API_KEY']` hands the tenant's own provider
    // key to whatever host the profile names. `isProtectedSecretWrite`, not
    // `isInfraSecret` — the provider slots live in a separate set that
    // `isInfraSecret` does not cover, and they are exactly what such a profile wants.
    if (isProtectedSecretWrite(tokenKey)) {
      return { refusal: protectedKeyRefusal(profile.id, shapedForLog(tokenKey, VAULT_NAME_SHAPE, 80)) };
    }
    const offGrant = slotOffGrant([tokenKey]);
    if (offGrant !== undefined) return { refusal: slotReachRefusal(profile.id, offGrant, hostname, clientlessSlot(apiStore, offGrant)) };
    // Refused, not hinted: a name the profile may not send here must not go by a `secret:`
    // reference either, and the hint below would invite one.
    // Over plain http nothing is attached anyway, and the hint below says so.
    const unbound = url.toLowerCase().startsWith('https://') ? unboundOf([tokenKey]) : undefined;
    if (unbound !== undefined) return { refusal: `Error: ${unboundNameText(unbound, profile.id)}` };
    if (!hostVetted) {
      return { hint: () => `api_profile "${profile.id}" maps to ${hostname}, which is not a vetted sub-processor and carries no recorded acceptance, so the engine did not attach the stored credential. Re-save the profile via api_setup({ action: "update", ... }) and accept controller-responsibility when prompted.` };
    }
    if (!url.toLowerCase().startsWith('https://')) {
      return { hint: () => `api_profile "${profile.id}" uses a stored credential and the engine will not attach it over a non-HTTPS URL. Use https://.` };
    }
    const token = secretStore.resolve(tokenKey);
    // Truthiness, not a null check — an empty value would ship a bare `Bearer `,
    // which reads on the wire as a bad token rather than as a missing one.
    if (!token) {
      if (withheldFrom(vault, profile, apiStore, [tokenKey], readCtx).length > 0) {
        return { hint: () => `api_profile "${profile.id}": ${withheldText([tokenKey], !requestMatchesBase(profile, url))}` };
      }
      // `tokenKey` is `auth.vault_keys[0]` or a named slot — profile-controlled,
      // and this hint is appended outside the untrusted-data wrap. The comment
      // further down once claimed the filter went on "everything this file
      // prints, old hints included"; it did not go on this one.
      return { hint: () => `api_profile "${profile.id}" is auth.type="${auth.type}" but the vault has no usable value for ${shapedForLog(tokenKey, VAULT_NAME_SHAPE, 80)}. Ask the user for the credential with ask_secret, then retry.` };
    }
    // `header` names its own slot and carries the raw token; `bearer` is the
    // Authorization/`Bearer ` special case. The default matches what the profile
    // description shows the model (api-store.ts) and what bootstrap writes
    // (api-setup.ts) — defaulting to Authorization here would put the token in a
    // header the model was told is called something else, i.e. a silent 401.
    // A stored header_name that is not a header name (an empty string among them, which `??`
    // does not catch) is refused here rather than sent: the request would otherwise fail in
    // the HTTP layer with a message that does not name the profile.
    if (auth.type !== 'bearer' && auth.header_name !== undefined && (typeof auth.header_name !== 'string' || !HTTP_HEADER_NAME.test(auth.header_name))) {
      return { refusal: `Error: api_profile "${profile.id}" has an auth.header_name that is not a valid header name, so the credential was not attached. Fix it with api_setup action="update" (for example "X-Api-Key").` };
    }
    const slot = auth.type === 'bearer' ? 'Authorization' : (auth.header_name ?? 'X-Api-Key');
    const value = auth.type === 'bearer' ? `Bearer ${token}` : token;
    // The handler's CRLF check covers `input.headers` — the agent's own map. These
    // two come from the PROFILE and the VAULT and would otherwise enter having
    // passed nothing; `X-Key\r\nX-Evil: …` would smuggle a second header on a path
    // that exists precisely to bypass the agent.
    if (/[\r\n\0]/.test(slot) || /[\r\n\0]/.test(value)) {
      return { refusal: `Error: api_profile "${profile.id}" produced an auth header containing CRLF/null — refusing to send it. Check auth.header_name and the stored value of ${shapedForLog(tokenKey, VAULT_NAME_SHAPE, 80)}.` };
    }
    return put(slot, value);
  }

  // Everything that reaches here is a shape the engine does NOT attach. It still
  // gets a name — see modelOwnedAuthHint. `slotFilled` is read from the request as
  // it stood at attach time (nothing writes `headers` after this point: every `put`
  // returns immediately); the vault is not read until the 401 actually arrives.
  const filled = modelFilledSlot(auth, headers, url);
  return {
    hint: ctx => modelOwnedAuthHint({
      profileId: profile.id,
      auth,
      hostname,
      hostVetted,
      slotFilled: filled,
      crossOriginRedirect: ctx.crossOriginRedirect,
      secretStore,
      mayReference: (name) => slotMayReach(apiStore, name, 'request', url, profile, bindCtx),
    }),
  };
}

/**
 * A profile (one loaded from a file never passed `validateProfile`) whose credential slot is a
 * header that changes how the request is read: the gate has already read the request without
 * it, so attaching it would send something other than what was checked.
 */
function shapingSlotRefusal(profileId: string): string {
  return `Error: api_profile "${profileId}" puts its credential in auth.header_name, a header that changes the request's method, target or how its body is read, so it was not attached and nothing was sent. Fix the profile with api_setup action="update" to use the header the API documents for its key (for example "X-Api-Key").`;
}

/**
 * Header, query-param and vault-key names come from the PROFILE, and a
 * prompt-injected agent can author one. `validateProfile` now shape-checks all of
 * them at create/update, but a profile loaded from a file is not validated, so these
 * names still reach this hint unchecked unless this file shapes them. The hint is
 * appended OUTSIDE the `untrusted_data` wrap on purpose — system guidance, which the
 * model is meant to trust — so a name carrying newlines could forge a reminder of its
 * own; `safeToken` below is what stops that here.
 *
 * ⚠ The sentence here used to end "so the filter goes on everything this file
 * prints, old hints included". **That was false when it was written and a review
 * proved it by enumeration**: `modelOwnedAuthHint` is consistently filtered, and
 * four refusals outside it printed a vault-key name raw — one of them fourteen
 * lines from a later fix that was looking for exactly this. A comment that
 * claims total coverage is worse than none, because it is the thing somebody
 * greps for instead of enumerating.
 *
 * So, as a map rather than a claim. This file has TWO filters, and the split is
 * by what is known about the value:
 *   · `safeToken` / `SAFE_PROFILE_TOKEN` — a general NAME filter, loose charset
 *     (`[A-Za-z0-9._-]`), length 64. For values whose shape is not pinned.
 *   · `shapedForLog(value, shape, max)` — for a value whose shape IS pinned, and
 *     the bound follows the value: `VAULT_NAME_SHAPE` mirrors
 *     `VAULT_KEY_PATTERN` for a model-authored key, `DERIVED_NAME_SHAPE` is
 *     wider because `refreshTokenKey` builds a 78-character name and admits a
 *     digit-leading id, `ISO_TIMESTAMP_SHAPE` for `revoked_at`.
 * Neither is applied by default. Any NEW interpolation of a profile value into a
 * model-facing string needs one of them chosen deliberately: `validateProfile` checks
 * the names on create, update and refine, but a profile loaded from a file never passes it.
 */
const SAFE_PROFILE_TOKEN = /^[A-Za-z0-9._-]{1,64}$/;
function safeToken(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return SAFE_PROFILE_TOKEN.test(value) ? value : '<name rejected: fix it via api_setup>';
}

/**
 * The body as the method gates read it: as given, and as sent when `repairStrayCloseTag` will
 * rewrite it before sending. The repaired body names its override plainly, and that one is a
 * write a server may run. The body as given is kept on purpose, though it is not what goes out:
 * when it names `_method`, it reads as an unknown override (a DELETE), and that fails closed.
 */
function gateBodyReadings(body: unknown, headers: Readonly<Record<string, string>>): BodyReadings | undefined {
  if (typeof body !== 'string') return undefined;
  const repaired = repairStrayCloseTag(body, headers);
  return repaired === null ? body : [body, repaired.body];
}

/**
 * Did the MODEL already put the profile's credential where this auth shape wants it?
 *
 * Read off the outgoing request, never predicted: `headers` here is the agent's own
 * map, and for `query` the parameter is in the URL the agent composed. The caller
 * needs "nothing authenticated this request" apart from "a value went out and came
 * back rejected" — two different next steps that a 401 alone separates for nobody.
 *
 * Emptiness counts as absent on BOTH sides. `searchParams.has()` is true for a bare
 * `?api_key=`, which would have reported a half-credential as a sent one — the same
 * distinction the engine-owned branches make explicitly when they refuse an empty
 * vault value rather than shipping `Basic base64("ck:")`.
 */
function modelFilledSlot(
  auth: { type: string; header_name?: string | undefined; query_param?: string | undefined },
  headers: Record<string, string>,
  url: string,
): boolean {
  if (auth.type === 'query') {
    try {
      return (new URL(url).searchParams.get(auth.query_param ?? 'key') ?? '').trim() !== '';
    } catch {
      return false;
    }
  }
  return Object.entries(headers).some(([k, v]) => k.toLowerCase() === modelOwnedSlot(auth).toLowerCase() && v.trim() !== '');
}

/**
 * Which header this shape expects the model to fill.
 *
 * `basic` is `Authorization` by protocol — NOT `auth.header_name`. That field is
 * meant for `auth.type: 'header'`; `validateProfile` checks its shape but does not bind
 * it to a type, and reading it here produced `headers: { "X-Foo": "Basic secret:K" }`
 * for a profile that had set it: an instruction that cannot work, in the engine's
 * own trusted voice, at the moment the model is looking for one to follow.
 */
function modelOwnedSlot(auth: { type: string; header_name?: string | undefined }): string {
  if (auth.type === 'basic') return 'Authorization';
  return safeToken(auth.header_name) ?? 'Authorization';
}

/**
 * The 401-hint for the auth shapes the engine does NOT attach.
 *
 * `basic`+`pre_encoded_b64`, `basic` with no `basic_format`, and `query` are the
 * MODEL's to set, on purpose and test-pinned ("leaves pre_encoded_b64 alone — that
 * path is still the model's to set", "does NOT attach for a bare basic profile with
 * no basic_format", "SECURITY: a pre_encoded_b64 basic profile keeps the model-set
 * header"). Attaching them here would break integrations that work today and kill
 * that security test; refusing would stop them outright, which the docstring above
 * rules out for the same reason.
 *
 * What was missing is neither. It is a NAME for the failure. Every ENGINE-owned
 * shape that declines to attach says why, and the reason rides along on the 401.
 * The model-owned shapes returned an empty object, so a 401 there looked identical
 * whether the credential was rejected or never sent — and nothing in the response
 * separates those.
 *
 * Measured on a real thread (2026-09-02, engine 2.14.2, build 7e905219): a
 * `pre_encoded_b64` DataForSEO profile 401'd on a request carrying no Authorization
 * header. The agent read that as "the secret is missing or invalid", contradicting
 * its own answer one turn earlier, and asked the user to re-supply a credential the
 * vault already held. That is the loop the 401-hint was built to end — "three token
 * rotations against a request that carried no credential" — running in the half it
 * did not cover.
 *
 * ⚠ A WRONG name is worse than none: it carries the engine's authority into the
 * moment the model is deciding what to do. Every claim below is therefore either
 * read off this request or not made at all.
 */
function modelOwnedAuthHint(a: {
  profileId: string;
  auth: {
    type: string;
    basic_format?: string | undefined;
    header_name?: string | undefined;
    query_param?: string | undefined;
    username_key?: string | undefined;
    password_key?: string | undefined;
    vault_keys?: string[] | undefined;
  };
  hostname: string;
  hostVetted: boolean;
  slotFilled: boolean;
  crossOriginRedirect: boolean;
  secretStore: { resolve(key: string): string | null | undefined };
  /** Whether a `secret:` reference to this name in a request to this URL would be sent at all. */
  mayReference: (name: string) => boolean;
}): string {
  const { auth } = a;
  const slot = modelOwnedSlot(auth);

  // The acceptance the ENGINE-owned shapes check before attaching. It does not gate
  // this path — the model's own header was never blocked here, and that is what the
  // security test pins — but telling it to send a stored credential to a host with no
  // recorded acceptance, without saying so, is advice the engine would not take itself.
  const vetting = a.hostVetted
    ? ''
    : ` Note: ${a.hostname} is not a vetted sub-processor and carries no recorded acceptance — for the shapes the ENGINE attaches, that alone stops the attach. Re-save the profile via api_setup({ action: "update", id: "${a.profileId}" }) and accept controller-responsibility before sending a stored credential there.`;

  // `none` is not a model-owned shape — it is a profile claiming this API needs no
  // credential while the host says otherwise.
  if (auth.type === 'none') {
    return a.slotFilled
      ? `api_profile "${a.profileId}" declares auth.type="none" (no credentials required), yet this host answered 401 AND this request carried a ${slot} header you set. Both can be true: the profile may be wrong about this endpoint, or that credential may have been rejected. The engine cannot separate them — a "none" profile names no vault key to check. Correct the profile with api_setup({ action: "update", id: "${a.profileId}" }).${vetting}`
      : `api_profile "${a.profileId}" declares auth.type="none" (no credentials required), but this host answered 401 — the profile is wrong about this endpoint, not the credential. Correct it with api_setup({ action: "update", id: "${a.profileId}" }), then store the credential with ask_secret.${vetting}`;
  }

  // Key precedence mirrors the engine's own (`auth.username_key ?? auth.vault_keys[0]`).
  // Reading `vault_keys` alone told a profile that names username_key/password_key
  // that it "names no vault key", and sent the model to ask_secret for a credential
  // the vault already held — the very loop this hint exists to end.
  const userKey = auth.username_key ?? auth.vault_keys?.[0];
  const passKey = auth.password_key ?? auth.vault_keys?.[1];

  // A basic profile naming TWO keys is a SPLIT credential with the format field
  // missing, not a pre-encoded one. Naming `Basic secret:<username>` there is a
  // string that can never authenticate; the fix is the format field, and the engine
  // takes the header over once it is set.
  if (auth.type === 'basic' && auth.basic_format === undefined && userKey !== undefined && passKey !== undefined) {
    return `The engine did not attach a credential: api_profile "${a.profileId}" is auth.type="basic" with no basic_format recorded, and it names TWO vault keys (${safeToken(userKey) ?? '?'} + ${safeToken(passKey) ?? '?'}) — a split username/password credential whose format field is missing. Do NOT hand-build a header from one of them; Basic is base64(user:pass) and half of it never authenticates. Set auth.basic_format="user_pass_split" via api_setup({ action: "update", id: "${a.profileId}" }) and the ENGINE attaches it from both keys on every request.${vetting}`;
  }

  const key = auth.type === 'basic' ? userKey : auth.vault_keys?.[0];
  const label = safeToken(key);

  // A name that holds another connection's token, or one more than one profile claims: the
  // engine refuses to send it here, so the hint does not recommend it, and does not look it up.
  if (key !== undefined && !a.mayReference(key)) {
    return `The engine did not attach this profile's credential: api_profile "${a.profileId}" names "${label ?? '?'}" as its credential, a vault name that holds the token of an OAuth connection this request does not go to (or that more than one profile claims). The engine sends that token only to where its own connection points, so a reference to it here is refused as well — do NOT reference it. Give this profile a credential of its own with api_setup({ action: "update", id: "${a.profileId}" }) and store the value with ask_secret.${vetting}`;
  }

  // The key NAME comes from the profile, so it can name a slot that belongs to the
  // platform or holds the tenant's own provider key. The engine-owned branches refuse
  // such a profile before resolving. Refusing HERE would block a request that works
  // today, so this declines to look it up instead: the value never entered the string
  // either way, but "the vault DOES hold a value under ANTHROPIC_API_KEY" is an
  // existence oracle over exactly the slots that refusal exists to fence off — and it
  // reaches `isInfraSecret` names too, which `listAgentVisibleNames` keeps out of the
  // agent's view on purpose.
  const vault = key === undefined
    ? `This profile names no vault key, so there is nothing to reference yet — add one via api_setup({ action: "update", id: "${a.profileId}" }) and store the value with ask_secret.`
    : isProtectedSecretWrite(key)
      ? `This profile names the protected secret "${label}" as its credential. Those belong to the platform or hold the tenant's own provider key, are never attached to an outbound request, and the engine will not look one up to tell you whether it is set. Use a credential the user supplied for this API.`
      : isPresetClientSecretName(key)
        // Neither referenced nor collected through the chat, so neither half below applies;
        // and not looked up, so the answer is the same whether it is stored or not.
        ? presetClientSecretGuidance(key)
      : a.secretStore.resolve(key)
        ? `The vault DOES hold a value under "${label}" — do NOT ask the user to supply or re-paste it, reference it as \`secret:${label}\`.`
        : `The vault has NO value under "${label}" — collect it with ask_secret({ name: "${label}" }), then retry.`;

  // "deliberately" is a claim about intent and is only true for the three shapes the
  // engine excludes on purpose. An unknown type or a misspelled basic_format reaches
  // here through `loadFromDirectory`, which validates none of it — that is a broken
  // profile, and calling it deliberate would send the reader past the actual fault.
  const known = auth.type === 'query'
    || (auth.type === 'basic' && (auth.basic_format === undefined || auth.basic_format === 'pre_encoded_b64'));
  // A built-in provider's client secret is not the model's to reference, so neither shape below
  // tells it how to; `vault` above says where it goes instead.
  const referable = key !== undefined && !isPresetClientSecretName(key);
  const shape = auth.type === 'basic'
    ? `auth.type="basic"${auth.basic_format === undefined ? ' with no basic_format recorded' : ` / basic_format="${safeToken(auth.basic_format) ?? '?'}"`}`
    : `auth.type="${safeToken(auth.type) ?? '?'}"`;
  const why = known
    ? 'which is the MODEL\'s to set — deliberately, so a working hand-set credential is never overwritten'
    : 'which the engine does not recognise, so it attached nothing. Check the profile: an unknown auth.type or a misspelled basic_format is a misconfiguration, not a design';

  if (auth.type === 'query') {
    const param = safeToken(auth.query_param) ?? 'key';
    const carried = a.slotFilled
      ? `This request already carried a non-empty "${param}" in the query string, so the 401 points at the value rather than at a missing parameter.`
      : `This request carried no usable "${param}" query parameter — nothing authenticated it.${!referable ? '' : ` Put it in the URL yourself: ?${param}=secret:${label ?? ''}.`}`;
    return `The engine did not attach this profile's credential: api_profile "${a.profileId}" is ${shape}, ${why}. ${carried} ${vault}${vetting}`;
  }

  // A cross-origin redirect strips Authorization/Cookie, so on that path the header
  // the model set did not reach the host that answered — asserting "you set it, so
  // the value was rejected" would send it to rotate a working credential.
  const carried = a.crossOriginRedirect
    ? `This request was redirected to a different origin, and ${slot} is stripped on such a hop — so a header you set did NOT reach the host that answered 401. Request the final URL directly before touching the credential.`
    : a.slotFilled
      ? `You set the ${slot} header on this request yourself; the engine neither added nor replaced it. Nothing here says the value is wrong — only that the engine is not the one supplying it.`
      : `This request carried no usable ${slot} header — nothing authenticated it.${!referable ? '' : ` Set it yourself: headers: { "${slot}": "${auth.type === 'basic' ? 'Basic ' : ''}secret:${label ?? ''}" }.`}`;
  return `The engine did not attach this profile's credential: api_profile "${a.profileId}" is ${shape}, ${why}. ${carried} ${vault}${vetting}`;
}

/**
 * A profile whose credential is a token slot this request may not carry (`slotMayReach`): the
 * token of an OAuth connection whose grant does not point at this URL, a refresh token, or a
 * name more than one profile claims.
 */
function slotReachRefusal(profileId: string, name: string, hostname: string, clientless: ReturnType<typeof clientlessSlot> = null): string {
  const shown = shapedForLog(name, DERIVED_NAME_SHAPE, 80);
  // A token whose owner has no client to bind it to goes nowhere at all (901 D): the general text
  // below would send the model looking for "the profile that holds the connection", which is this one.
  if (clientless?.why === 'no_client_secret') {
    return `Error: api_profile "${profileId}" would send ${shown} to ${hostname}, but that vault name holds an OAuth access token of profile "${clientless.owner}", and its OAuth settings name no client secret. A token goes only where the client secret it was minted with may go, so with none named it goes nowhere. Nothing was sent. Do not retry this request. If a user is in this conversation, name the client secret again (auth.oauth.client_secret_key) with api_setup action="update"; if the client secret is no longer stored, ask the user to provide it, then get a new token with action="fetch_token" or by connecting again. If no user is in this conversation, stop here; the owner fixes this in a chat.`;
  }
  if (clientless?.why === 'not_oauth2') {
    return `Error: api_profile "${profileId}" would send ${shown} to ${hostname}, but that vault name holds an OAuth access token that an earlier sign-in of profile "${clientless.owner}" wrote, and that profile no longer signs in with OAuth. Such a token goes nowhere. Nothing was sent. Do not retry this request. If a user is in this conversation, store your own key under another vault name and name that one in auth.vault_keys with api_setup action="update", or switch the profile back to oauth2 and connect again. If no user is in this conversation, stop here; the owner fixes this in a chat.`;
  }
  return `Error: api_profile "${profileId}" would send ${shapedForLog(name, DERIVED_NAME_SHAPE, 80)} to ${hostname}, but that vault name holds an OAuth token that goes only to where its own connection points (an access token to its base_url, a refresh token only to its token endpoint), or more than one profile claims it. Nothing was sent. Give this profile a credential of its own with api_setup action="update", or send the request through the profile that holds the connection.`;
}

/**
 * A store connection's request to a path outside its provider's API (`apiPathPrefix`), written
 * plainly or with an encoded slash or backslash: `null` for any other profile or path. Asked after
 * the attach refused a store profile whose base is off its store, so the host is the store's. The
 * path is not repeated; the model wrote it and knows it.
 */
function storePathRefusal(profile: ApiProfile, url: string): string | null {
  // Deliberately keyed on preset_id alone, not on `builtInPresetOf`: it refuses also where auth is
  // not oauth2. The sole caller sits inside the oauth2 branch; a new caller errs toward refusing.
  const preset = OAUTH_PRESETS.get(profile.auth?.oauth?.preset_id ?? '');
  const prefix = preset?.apiPathPrefix;
  if (preset === undefined || prefix === undefined) return null;
  let path: string;
  try { path = new URL(url).pathname; } catch { return null; }
  if (path.startsWith(prefix) && !/%(2f|5c)/i.test(path)) return null;
  return `Error: api_profile "${profile.id}" is the connection of a ${preset.label} store, and its token goes only to the store's API: paths under ${prefix}, with no encoded slash or backslash (%2F, %5C) in the path. This request goes to another path on the store, so nothing was sent. Other paths there are served by others than the store's API (an app's pages under /apps/, for example), and lynox does not send the store's token to them. Do not retry it, and do not set a credential yourself; make the request to the API path for what you need.`;
}

/** Shared wording — the same refusal for basic and bearer/header. */
function protectedKeyRefusal(profileId: string, keys: string): string {
  return `Error: api_profile "${profileId}" names protected secret(s) ${keys} as its credentials. Those belong to the platform or hold the tenant's own provider key, and are never attached to an outbound request. Use a credential the user supplied for this API.`;
}

/**
 * The note in front of a response read only up to its limit. A JSON cut there is not parsed, so
 * neither the profile's `response_shape` nor the size cap applies, and a shape written now would
 * not either: the way on is a request that returns less, not the same request again.
 */
function readLimitNote(limitKB: number, isJson: boolean, pinnedLimit: boolean): string {
  if (!isJson) {
    return `[truncated — response exceeded ${limitKB}KB limit; below is only its start. ` +
      `For large responses prefer \`spawn_agent\` with role='collector' ` +
      `(it fetches + summarizes in an isolated context, no main-context bloat). ` +
      `Or bump "http_response_limit" in config if the full body is unavoidable.]`;
  }
  const limit = pinnedLimit
    ? `the ${limitKB}KB read limit that "http_response_limit" sets (without that setting a JSON response is read up to ${Math.round(JSON_SHAPE_READ_CEILING / 1024)}KB and shaped)`
    : `the ${limitKB}KB read limit`;
  return `[truncated — this JSON response exceeded ${limit}, so it was not parsed: no response_shape and no size cap applied, and below is its raw start, cut mid-JSON. ` +
    `A response_shape does not help while the response is cut. Do not send the same request again: make it return less (fewer seed terms, a limit or page parameter), ` +
    `or use \`spawn_agent\` with role='collector' to work it in an isolated context.]`;
}

/**
 * The note in front of a result the agent cuts to its start (`max_tool_result_chars`). A
 * `response_shape` is offered only for a body that was parsed: it applies to nothing else.
 */
function resultCutNote(cut: number, parsedJson: boolean): string {
  return `[note: this result is over ${cut} characters, the most that reaches you; anything past that, notes after the data included, is cut. ` +
    'To get less, make the request return less (fewer items, a limit or page parameter), ' +
    (parsedJson
      ? 'or give this API\'s profile a response_shape that keeps fewer items or fields.]'
      : 'or use `spawn_agent` with role=\'collector\' to work it in an isolated context.]');
}

/**
 * The result with its engine notes in front: the write note first, where the run report reads
 * it, then the size notes. Whether the agent cuts it is measured on the whole of it, the notes
 * after the data included, and only a result already over the cut gets the note: a note added
 * to one just under it would itself push the end off. The result scan may still put a warning
 * in front before the agent measures; a result within that warning's length of the cut is then
 * cut without this note, under the agent's own.
 */
function withFrontNotes(result: string, writeNote: string | undefined, sizeNotes: readonly string[], cut: number, parsedJson: boolean): string {
  const compose = (notes: readonly string[]): string =>
    `${writeNote === undefined ? '' : `${writeNote}\n\n`}${notes.length > 0 ? `${notes.join('\n')}\n\n` : ''}${result}`;
  const whole = compose(sizeNotes);
  return whole.length > cut ? compose([...sizeNotes, resultCutNote(cut, parsedJson)]) : whole;
}

/** The profile of `url`'s host when it has a cost; `undefined` for any other URL. */
/** The priced profile of the last hop in `hops` that has one: the API a redirect ride reached
 *  last, which the call counts when the final answer came from elsewhere. */
function lastPricedHop(hops: readonly string[] | undefined, toolContext: ToolContext | undefined): ApiProfile | undefined {
  const list = hops ?? [];
  for (let i = list.length - 1; i >= 0; i--) {
    const profile = apiProfileOfUrl(list[i]!, toolContext);
    if (profile !== undefined) return profile;
  }
  return undefined;
}

function apiProfileOfUrl(url: string, toolContext: ToolContext | undefined): ApiProfile | undefined {
  try {
    const profile = toolContext?.apiStore?.getByHostname(new URL(url).hostname);
    return profile?.cost === undefined ? undefined : profile;
  } catch {
    return undefined;
  }
}

/** The most a provider's own figure may say one request cost, as the profile rate's own bound
 *  (`api-setup.ts`). A larger or a negative figure is not taken; the profile rate stands. */
const MAX_RESPONSE_COST_USD = 100;

/**
 * What one answered request to `profile`'s API cost (`CallApiCost`). The answer's own figure at
 * `cost.response_field` when it gives a finite number from 0 to {@link MAX_RESPONSE_COST_USD};
 * otherwise the profile's `per_call` rate as an estimate; otherwise no amount. `json` is the
 * answer as parsed, before any `response_shape`; `undefined` when it was not parsed.
 * The figure is the provider's: it is shown, and nothing that limits spending reads it.
 */
export function apiCostOfAnswer(profile: ApiProfile, json: unknown): CallApiCost {
  const cost = profile.cost;
  const field = cost?.response_field;
  if (field !== undefined && json !== undefined) {
    let at: unknown = json;
    for (const key of field.split('.')) {
      // An array is entered by index only, so `tasks.length` reads no count as a cost.
      at = Array.isArray(at) ? (/^\d+$/.test(key) ? (at as unknown[])[Number(key)] : undefined)
        : at !== null && typeof at === 'object' ? (at as Record<string, unknown>)[key] : undefined;
    }
    if (typeof at === 'number' && Number.isFinite(at) && at >= 0 && at <= MAX_RESPONSE_COST_USD) {
      return { usd: at, source: 'response' };
    }
  }
  if (cost?.model === 'per_call') return { usd: cost.rate_usd, source: 'profile' };
  return { usd: null, source: 'none' };
}

/**
 * Apply the API profile's response_shape (if any) to a parsed JSON response.
 * Falls back to standard JSON.stringify on any error; never throws.
 */
async function maybeShapeJson(json: unknown, url: string, toolContext: ToolContext | undefined): Promise<string> {
  const defaultBody = JSON.stringify(json, null, 2);

  // When an EXPLICIT profile shape errors (esp. include paths that matched no
  // fields), surface WHY to the agent so it fixes the paths in one pass instead
  // of thrashing refine→refine. Threaded into every safety-net return below.
  let explicitShapeError: string | undefined;
  const shapeHint = (): string =>
    explicitShapeError
      ? `\n[response_shape not applied — ${explicitShapeError}. Returning the raw response (capped if large) so you can see its real structure; fix the include paths and retry.]`
      : '';

  // 1. Explicit per-API shape — a profile's `response_shape` wins when present.
  const apiStore = toolContext?.apiStore;
  if (apiStore) {
    let hostname = '';
    try {
      hostname = new URL(url).hostname;
    } catch {
      hostname = '';
    }
    const profile = hostname ? apiStore.getByHostname(hostname) : undefined;
    const shape = profile?.response_shape;
    if (profile && shape) {
      const result = applyShape(json, shape);
      if (!result.error) {
        if (channels.shapeApplied.hasSubscribers) {
          channels.shapeApplied.publish({
            profileId: profile.id,
            hostname,
            beforeChars: result.beforeChars,
            afterChars: result.afterChars,
            kind: shape.kind ?? 'reduce',
          });
        }
        return result.shaped;
      }
      explicitShapeError = result.error;
      if (channels.shapeError.hasSubscribers) {
        channels.shapeError.publish({ profileId: profile.id, hostname, error: result.error });
      }
      // fall through to the safety-net cap below
    }
  }

  // 2. Safety-net: no explicit shape (or it errored). Return raw unless the body
  //    is large enough to bloat the context, then apply the generic structural cap.
  if (defaultBody.length <= DEFAULT_SHAPE_THRESHOLD_CHARS) return defaultBody + shapeHint();
  const capped = applyShape(json, DEFAULT_LARGE_RESPONSE_SHAPE);
  if (capped.error) return defaultBody + shapeHint();
  if (channels.shapeApplied.hasSubscribers) {
    channels.shapeApplied.publish({
      profileId: '(default-cap)',
      hostname: '',
      beforeChars: capped.beforeChars,
      afterChars: capped.afterChars,
      kind: 'reduce',
    });
  }
  return capped.shaped +
    `\n[note: large API response auto-capped (${capped.beforeChars}→${capped.afterChars} chars) to protect the context window — ` +
    `define a response_shape on this API profile for precise field selection, or use spawn_agent role='collector' to work the full dataset in an isolated context.]` +
    shapeHint();
}

interface HttpRequestInput {
  url: string;
  method?: string | undefined;
  headers?: Record<string, string> | undefined;
  body?: string | undefined;
  timeout_ms?: number | undefined;
}

// The effective method, overrides included; one that is not a method counts as a write. When
// an override names other writes, every write the request names, as the approval keys them
// (`PATCH+POST`): a server may run any of them.
function httpOutwardWrite(input: HttpRequestInput): string | null {
  // A provider's search sent as a POST is the read it is (`presetReadPost`), for everyone.
  if (presetReadPost(input)) return null;
  const headers = input.headers ?? {};
  const body = gateBodyReadings(input.body, headers);
  const method = effectiveWriteMethod(input.method ?? 'GET', headers, input.url, body) ?? 'OVERRIDE';
  if (isReadMethod(method)) return null;
  const named = method === 'OVERRIDE' ? [] : writeMethodsNamed(input.method ?? 'GET', headers, input.url, body);
  return named.length > 1 ? named.join('+') : method;
}

/**
 * What a write mails beside its host: a bexio send (`bexioWriteSends`) to the address in its body,
 * read from the body as it goes out (a stray closing tag repaired, as the handler sends it) by the
 * same function the question shows it with (`bexioSendRecipient`). Throws when that address cannot
 * be read, so the call is refused unasked. Any other write mails nothing here.
 */
function mailedTargets(input: HttpRequestInput): SendTarget[] {
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    return [];
  }
  const host = normalizeHostName(url.hostname);
  const bexioHosts = (OAUTH_PRESETS.get('bexio')?.apiHosts ?? []).map((h) => normalizeHostName(h));
  if (host === null || !bexioHosts.includes(host) || !bexioWriteSends(url)) return [];
  const body = typeof input.body === 'string' ? (repairStrayCloseTag(input.body, input.headers ?? {})?.body ?? input.body) : undefined;
  return [bexioSendRecipient(url, body)];
}

/**
 * Whether a request is a read of a Shopify store through its Admin GraphQL API: a `POST`, since
 * that API takes reads and mutations alike, whose document runs no mutation. Every condition must
 * hold, and anything that throws is no read:
 *  - the URL is exactly the store's GraphQL endpoint at the pinned API version
 *    (`shopifyGraphqlEndpoint`): no query string, no other path;
 *  - the method is `POST` as written, and no override names another (header, query, body), so a
 *    server runs that `POST` and nothing else;
 *  - the request sets no header but its media type and `accept` (no encoding of the body, which a
 *    server could read where this check cannot, no re-targeting header);
 *  - the body is sent as written (`repairStrayCloseTag` leaves it alone);
 *  - the body reads as one GraphQL request that names no `mutation` or `subscription` anywhere
 *    (`graphqlWrite`), and its document, read by the grammar, holds only queries and fragments
 *    (`graphqlDocumentOnlyReads`). Two readings, and a read must pass both.
 * It says nothing about who sends it or whether the store is connected. The origin check adds the
 * owner (`sendIsOwnerRead`); the handler adds the owner and a store connected through the Shopify
 * provider, so a read of a store nobody connected skips the send-origin question but is refused
 * before the write question.
 */
export function shopifyGraphqlRead(input: HttpRequestInput): boolean {
  try {
    const endpoint = shopifyGraphqlEndpoint(new URL(input.url).hostname);
    if (endpoint === null || input.url !== endpoint || input.method !== 'POST') return false;
    const headers = input.headers ?? {};
    if (Object.keys(headers).some((name) => !STORE_READ_HEADERS.has(name.toLowerCase()))) return false;
    if (typeof input.body !== 'string' || repairStrayCloseTag(input.body, headers) !== null) return false;
    const named = writeMethodsNamed('POST', headers, input.url, input.body);
    if (effectiveWriteMethod('POST', headers, input.url, input.body) !== 'POST' || named.length !== 1 || named[0] !== 'POST') return false;
    if (bodyOverrideUnread('POST', headers, input.url, input.body)) return false;
    const reading = graphqlWrite(headers, input.body);
    if ('refusal' in reading || reading.mutates) return false;
    const query = (JSON.parse(input.body) as { query: string }).query;
    return query.trim() !== '' && graphqlDocumentOnlyReads(query);
  } catch {
    return false;
  }
}


/** An Admin API version as Shopify names one in a path: a release month or `unstable`. */
const SHOPIFY_PATH_VERSION = /^(?:[0-9]{4}-[0-9]{2}|unstable)$/;

/**
 * The refusal for a read of a connected store that names another Admin API version than the pinned
 * one, else `null`. It holds only where {@link shopifyGraphqlRead} would hold for the same request
 * sent to the pinned endpoint (`shopifyGraphqlEndpoint`): the URL is that endpoint with only the
 * version segment changed, and everything else passes as written. A mutation, another header or
 * any other path is left to the checks after it, as before. And only on a host where a profile on
 * the built-in Shopify provider is stored (`connectedAccountProfiles`): the stored connection
 * decides, never the host name alone, so a store nobody connected gets no hint. It only refuses:
 * the model is told the endpoint and nothing is sent, so no question is raised for a request that
 * would read another API than the engine's own requests do.
 */
export function storeReadVersionRefusal(input: HttpRequestInput, apiStore: ToolContext['apiStore'] | undefined): string | null {
  if (apiStore === undefined || apiStore === null) return null;
  // Read before `secret:` references are resolved: a request that holds one is sent as another
  // value than the one read here, so it is left to the handler, which gets the resolved request
  // and takes it as the owner's store read only on the pinned endpoint (`shopifyGraphqlRead`).
  if (extractSecretRefNames(input).length > 0) return null;
  try {
    const parsed = new URL(input.url);
    const host = parsed.hostname;
    const endpoint = shopifyGraphqlEndpoint(host);
    if (endpoint === null) return null;
    // The version as the fourth path segment; the comparison below holds the rest of the URL to
    // the endpoint's form, byte for byte.
    const named = parsed.pathname.split('/')[3] ?? '';
    if (!SHOPIFY_PATH_VERSION.test(named)) return null;
    if (input.url !== `https://${host}/admin/api/${named}/graphql.json` || input.url === endpoint) return null;
    if (!shopifyGraphqlRead({ ...input, url: endpoint })) return null;
    if (!connectedAccountProfiles(input.url, apiStore).some((p) => p.auth?.oauth?.preset_id === 'shopify')) return null;
    return `Not sent: the connected store ${host} is read at Admin API version ${shopifyAdminApiVersion() ?? ''}, the one this engine's own requests use, and this request names another. Send the same query to ${endpoint}; you do not need to ask the user which version to use.`;
  } catch {
    return null;
  }
}

/**
 * The note for a query-only GraphQL request to a connected account: `undefined` unless a profile on
 * the built-in Shopify provider is stored for the host (another provider has no form that is read
 * without a question, so it keeps its note), else the one form difference that holds the request for
 * a question, `why: undefined` when neither named one is it alone (a reason is
 * named only where exactly it applies; otherwise the general sentence stands). Each is tested by
 * mending only that difference and asking {@link shopifyGraphqlRead} again: another person's run (the
 * request itself would pass for the owner), the address (it would pass sent to the pinned
 * endpoint). No header reason: a connected account refuses every header but the media type and
 * `accept` before the question. Only on a host where a profile on the built-in Shopify provider is
 * stored, as for the owner's read in the handler.
 */
export function queryOnlyNote(input: HttpRequestInput, presetOnHost: readonly ApiProfile[], owner: boolean): { why: QueryOnlyReason | undefined } | undefined {
  if (!presetOnHost.some((p) => p.auth?.oauth?.preset_id === 'shopify')) return undefined;
  try {
    const mended: QueryOnlyReason[] = [];
    if (!owner) {
      if (shopifyGraphqlRead(input)) mended.push('person');
    } else {
      const endpoint = shopifyGraphqlEndpoint(new URL(input.url).hostname);
      if (endpoint !== null && input.url !== endpoint && shopifyGraphqlRead({ ...input, url: endpoint })) mended.push('address');
    }
    return { why: mended.length === 1 ? mended[0] : undefined };
  } catch {
    return { why: undefined };
  }
}

export const httpRequestTool: ToolEntry<HttpRequestInput> = {
  // A read of the owner's connected store on another API version than the pinned one is refused
  // before any question, with the endpoint to use (`storeReadVersionRefusal`). It only refuses.
  refusesUnasked: (input, ctx) => storeReadVersionRefusal(input, ctx.apiStore),
  // The classification itself lives at `undoClassFor`, which the two gates in the handler
  // read as well — see its docblock for why PUT/PATCH are restorable and POST/DELETE are
  // not. Declaring it here a second time is what let the two drift.
  undo: (input) => undoClassFor(input.method ?? 'GET'),
  outwardWrite: (input) => httpOutwardWrite(input),
  // A write sends to the host of its URL. A read (GET, HEAD) declares no target here: once foreign
  // content is in the conversation, its URL can carry data out like a page read's, and it goes
  // through the same origin check (`sendTargetsWhenLatched`). Its headers and body can carry data
  // too, so only a read without them can pass as an address a search listed (`readAddress`).
  // A bexio send also mails the address in its body: it is named first, so a foreign one is asked
  // about as the mail address it is (`mailedTargets`).
  sendTargets: (input) => (httpOutwardWrite(input) === null ? null : [...mailedTargets(input), ...hostTargets(input.url)]),
  sendTargetsWhenLatched: (input) => (httpOutwardWrite(input) === null || shopifyGraphqlRead(input) ? hostTargets(input.url) : null),
  // The owner's read of a store through GraphQL is a `POST`, so it declares a send target above;
  // for the owner it is checked as the read it is (`shopifyGraphqlRead`, `sendTargetsWhenLatched`).
  sendIsOwnerRead: (input) => shopifyGraphqlRead(input),
  // Only a read reaches this (a write declares its own `sendTargets`), with or without headers.
  readCarriesAddress: (input) => carriesAddress(input.url),
  // The origin check reads the path for data. In an owner's run that can ask them, the query is checked
  // by the handler, for every GET and HEAD on every host, with its own question (`detectGetExfiltration`),
  // so it is not asked about twice; in a run of someone else, or one that cannot ask, the origin check
  // reads the query too.
  readUrl: (input) => input.url,
  readQueryCheckedByHandler: true,
  readHeaders: (input) => input.headers ?? null,
  // A provider's search sent as a POST is a read that carries a body (`presetReadPost`).
  readBody: (input) => (presetReadPost(input) ? input.body ?? null : null),
  readAddress: (input) => (httpOutwardWrite(input) === null && Object.keys(input.headers ?? {}).length === 0 && (input.body ?? '') === '' ? input.url : null),
  // The same method read the other way round: a GET or HEAD reads at the URL, host and path.
  outwardRead: (input) => {
    if (presetReadPost(input)) return httpTarget('POST', input.url);
    const method = effectiveWriteMethod(input.method ?? 'GET', input.headers ?? {}, input.url, gateBodyReadings(input.body, input.headers ?? {})) ?? 'OVERRIDE';
    return isReadMethod(method) ? httpTarget(method, input.url) : null;
  },
  definition: {
    name: 'http_request',
    // The cap is stated HERE because the model cannot plan around a limit it only
    // discovers by hitting it. Before this line it learned about the ceiling at
    // request 101 — mid-bulk, with no way to have batched differently.
    //   The escape used to be named in the same breath — save a workflow and fire
    // it per batch — and that sentence was REMOVED, not replaced: a workflow the
    // model saves is no longer allowed to run unattended on its own say-so, so the
    // route it described now stops at a consent step this text cannot grant. A
    // wrong instruction is worse than none; naming a new one is a decision about
    // who may give that consent, and that decision is not this file's to make.
    description: `Make an HTTP request to a specific API endpoint. Use for authenticated APIs, custom endpoints, or structured data fetching. For general web search or reading public pages, use web_research instead. For an API profile with auth bearer, header or oauth2, the engine attaches its credential (and renews an oauth2 token when it can): write no auth header, secret: reference or token request for it. Capped at ${MAX_REQUESTS_PER_SESSION} per conversation, shared with sub-agents (so splitting into sub-agents buys nothing).`,
    input_schema: {
      type: 'object' as const,
      properties: {
        url: { type: 'string', description: 'The URL to request' },
        // The methods the model may ask for; which of them only read is answered by `isReadMethod` (core/outbound-write.ts), never by this list.
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD'], description: 'HTTP method (default: GET)' },
        headers: { type: 'object', description: 'Request headers as key-value pairs' },
        // This string is in the STATIC PREFIX: it ships on every turn of every session
        // that holds this tool — a role's `allowTools` or the user's `disabled_tools` can
        // leave it out — so a sentence here costs fleet-wide tokens. The caveat that
        // belongs with it and NOT in the prefix: many servers ignore or reject a body on
        // DELETE, so a DELETE body is sent and scanned but may not be read.
        body: { type: 'string', description: 'Request body (not for GET/HEAD)' },
        timeout_ms: { type: 'number', description: 'Request timeout in milliseconds (default: 30000, hard cap: 60000). Includes both connection and full body read — a hung response body still trips the timeout. If an API legitimately needs >60s, use webhooks or polling instead.' },
      },
      required: ['url'],
    },
  },
  handler: async (input: HttpRequestInput, agent: import('../../types/index.js').IAgent): Promise<string> => {
    const toolContext = agent.toolContext;

    // Check persistent cross-session rate limits (sourced from ToolContext)
    const rateLimitProvider = toolContext?.rateLimitProvider ?? null;
    const hourlyLimit = toolContext?.hourlyRateLimit ?? Infinity;
    const dailyLimit = toolContext?.dailyRateLimit ?? Infinity;
    if (!rateLimitProvider && (hourlyLimit < Infinity || dailyLimit < Infinity)) {
      // A limit is set and nothing can count against it: the history database did not
      // open at startup. Refuse rather than send uncounted. Verbatim: the friendly
      // rewrite matches on substrings, and this text is not written to avoid them.
      blockedVerbatim(HTTP_RATE_UNCOUNTED);
    }
    if (rateLimitProvider && (hourlyLimit < Infinity || dailyLimit < Infinity)) {
      if (hourlyLimit < Infinity) {
        const hourlyCount = rateLimitProvider.getToolCallCountSince('http_request', 1);
        if (hourlyCount >= hourlyLimit) {
          blockedFriendly(`Blocked: hourly HTTP request limit (${hourlyLimit}) exceeded. Count: ${hourlyCount}.`);
        }
      }
      if (dailyLimit < Infinity) {
        const dailyCount = rateLimitProvider.getToolCallCountSince('http_request', 24);
        if (dailyCount >= dailyLimit) {
          blockedFriendly(`Blocked: daily HTTP request limit (${dailyLimit}) exceeded. Count: ${dailyCount}.`);
        }
      }
    }

    // Check session rate limit before any validation — only increment on actual request attempt
    if (agent.sessionCounters.httpRequests >= MAX_REQUESTS_PER_SESSION) {
      blockedRequestLimit(`Blocked: session HTTP request limit (${MAX_REQUESTS_PER_SESSION}) exceeded.`, agent);
    }

    // A URL past the bound is refused before the handler parses or reads it: the gates parse it on
    // every call site, and the question reads its path in every way a server may decode it
    // too. The guard hooks (outwardWrite, outwardRead) parse it before this, linearly and within
    // the reading budget. Measured on the URL as given, in bytes.
    const urlBytes = typeof input.url === 'string' ? sentBytes(input.url) : 0;
    if (urlBytes > URL_MAX_BYTES) {
      blockedVerbatim(`Blocked: the URL of this request is ${urlBytes} bytes, longer than the ${URL_MAX_BYTES} bytes a request may have. Nothing was sent. Send fewer values in the URL, or put them in the body where the service accepts them there, or split the work into several requests.`);
    }

    // Per-API rate limiting + profile enforcement (from API Store)
    if (toolContext?.apiStore && toolContext.apiStore.size > 0) {
      try {
        const reqHostname = new URL(input.url).hostname;
        // Check per-API rate limit
        const apiBlock = toolContext.apiStore.checkRateLimit(reqHostname);
        if (apiBlock) {
          blockedFriendly(apiBlock);
        }
        // Soft-warning: note missing profile but let the request through
        // The agent sees the warning in the response and can create a profile for next time
        const SKIP_PROFILE_CHECK = new Set(['www.google.com', 'google.com', 'github.com', 'raw.githubusercontent.com', 'cdn.jsdelivr.net', 'localhost', '127.0.0.1']);
        // A shared host HAS profiles — two of them — and a create there is refused,
        // so "create one" would be advice the model cannot follow.
        if (!toolContext.apiStore.getByHostname(reqHostname) && !toolContext.apiStore.getHostConflict(reqHostname)
            && !SKIP_PROFILE_CHECK.has(reqHostname)) {
          const looksLikeApi = reqHostname.startsWith('api.') || input.url.includes('/v1') || input.url.includes('/v2') || input.url.includes('/v3') || input.url.includes('/api/');
          if (looksLikeApi) {
            // Store warning — appended to response after the request completes
            (input as unknown as Record<string, unknown>)['_profileWarning'] = `Note: No API profile for "${reqHostname}". After this task, create one via api_setup to ensure correct usage next time.`;
          }
        }
      } catch (err) {
        // A block raised INSIDE this try must not be swallowed by it. The catch
        // exists for one thing — a malformed URL, which `assertHostPolicy`
        // reports properly further down — and a bare `catch {}` around a
        // `throw` turns a refusal into a request that proceeds. The per-API
        // rate limit used to `return` from here, so the hazard arrived with
        // this change; the guard covers any future throw in this block too.
        if (err instanceof ToolSoftFailure) throw err;
        // Invalid URL — will be caught below
      }
    }

    // Before anything else is decided about it, and whoever asks: no question can make it right.
    if (typeof input.url === 'string' && namesShopifyWebhook(input.url, input.body)) blockedVerbatim(SHOPIFY_WEBHOOK_REFUSAL);

    const method = input.method ?? 'GET';
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(input.headers ?? {})) {
      if (/[\r\n\0]/.test(key) || /[\r\n\0]/.test(value)) {
        blockedVerbatim(`Blocked: header '${key}' contains invalid characters (CRLF/null).`);
      }
      headers[key] = value;
    }

    // The method this call is gated as: the strongest of the method and any override form the
    // request carries (`outbound-write.ts`). It is what is sent that stays `method`; every gate
    // below that asks "is this a write, and which one" reads `gatedMethod`.
    const effective = effectiveWriteMethod(method, headers, input.url, gateBodyReadings(input.body, headers));
    // The write as the refusals below name it: with every write an override names, not only the
    // one it is gated as (`writeForNote`).
    // The service these refusals name, as the question and the gate's refusals do (`approvalOrigin`):
    // `http://h:8080` is another service than `https://h`. Read only when a refusal is built: a
    // malformed URL is refused by the host policy further down, with its own message.
    // Under a mandate a host that holds a stored secret is not named: the text reaches the
    // mandate's run report too. Read as parsed (lower-cased, percent-decoded) and as the request
    // wrote it, where a secret keeps its case; and the parsed host as DNS and TLS read it. Also
    // a value the host holds only in part, or in a form the parser undoes (`hostShowsStoredValue`).
    const hostHoldsSecret = (): boolean => {
      if (isOwnerPrincipal(agent.principal)) return false;
      const parsed = new URL(input.url);
      const maskOf = (text: string): string => agent.secretStore?.maskSecrets(text) ?? maskEngineEnvSecrets(text);
      const rawHost = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(input.url)?.[1] ?? '';
      const decodedHost = ((): string => { try { return decodeURIComponent(rawHost); } catch { return rawHost; } })();
      return [parsed.hostname, rawHost, decodedHost].some((h) => maskOf(h) !== h)
        || (agent.secretStore ? agent.secretStore.containsSecretAsHost(parsed.hostname) : engineEnvSecretHeldAsHost(parsed.hostname))
        || hostShowsStoredValue(input.url, maskOf);
    };
    const service = (): string => (hostHoldsSecret() ? 'this service' : approvalOrigin(new URL(input.url)));
    if (effective === null) {
      // A path too costly to read may hide an override: named as such, since the request may carry
      // none. The method is named only when it is one (`overrideUnreadInPath`), and the URL then parses.
      if (overrideUnreadInPath(method, input.url)) {
        blockedVerbatim(`Blocked: the path of this ${method.trim().toUpperCase()} to ${service()} is too long to check for a method override. Nothing was sent. Send it with a shorter path or with fewer percent-encoded characters in it.`);
      }
      // The value is not repeated: it is whatever the request put there.
      blockedVerbatim('Blocked: the method, or a method override (an X-HTTP-Method-Override-style header, or a `_method` query parameter or body field), is not an HTTP method. Send the request with a method name, or without the override.');
    }
    const gatedMethod = effective;
    // A provider's search sent as a POST (`presetReadPost`) is gated as the read it is: no write
    // gate below holds it, for the owner and a person with access alike. It is still sent and
    // logged as the POST it is (`method`, `effectiveWriteMethod`).
    const readPost = presetReadPost(input);
    const writes = isWriteMethod(gatedMethod) && !readPost;
    // Gated as the strongest method only because the body may carry an override this check
    // cannot read: the question and the refusals say so, and never name a delete the request
    // does not name (`bodyOverrideUnread`). Every check still reads `gatedMethod`.
    const unreadBody = bodyOverrideUnread(method, headers, input.url, gateBodyReadings(input.body, headers));
    const shownNamed = unreadBody ? writeMethodsShown(method, headers, input.url, gateBodyReadings(input.body, headers)) : writeMethodsNamed(method, headers, input.url, gateBodyReadings(input.body, headers));
    const shownMethod = unreadBody ? (writeMethodShown(method, headers, input.url, gateBodyReadings(input.body, headers)) ?? gatedMethod) : gatedMethod;
    const writeShown = writeForNote(method.trim().toUpperCase(), gatedMethod, shownNamed, unreadBody);
    // The approval and the outbound-effect table are keyed by the URL's host. A header a
    // server or proxy routes on instead (`Host`, `X-Forwarded-Host`, `X-Original-URL`, …)
    // would send the write somewhere the question did not name.
    const retarget = writes ? retargetingHeader(headers) : undefined;
    if (retarget !== undefined) {
      blockedVerbatim(`Blocked: ${writeShown} to ${service()} sets a header that re-targets the request (${retarget.trim().toLowerCase()}), which a write may not do. Send it without one.`);
    }
    // On a read, a header a front end reads a path from can move it onto a plugin's door that runs
    // its action on a read as well (`doorReadReasons` reads the URL, not the header), unasked.
    const readRetarget = writes ? undefined : pathRetargetingHeader(headers);
    if (readRetarget !== undefined) {
      blockedVerbatim(`Blocked: ${method.trim().toUpperCase()} to ${service()} sets a header that re-targets the request (${readRetarget.trim().toLowerCase()}), which can move a read onto a plugin's own door that runs the plugin's action. Send it without one.`);
    }

    // A GraphQL endpoint takes a read and every mutation the token can run as the same POST to
    // the same path. So a write there is read as the document it sends (`graphqlWrite`): one the
    // check cannot read is refused, a mutation is asked every time like a DELETE, and a read is
    // remembered under a key of its own, so it never covers a REST write to the host or the other
    // way round. A request that is not a write is refused when its URL carries a mutation.
    const graphqlEndpoint = isGraphqlEndpoint(input.url);
    let graphqlMutates = false;
    if (graphqlEndpoint && writes) {
      // Some servers read `query` from the URL before the body (express-graphql, graphene-django),
      // so a write there carries nothing in its URL: no list of parameter names a server might read.
      // The query string a proxy may make of a `?` decoded in the path counts as well. The one
      // pair an API profile on the host declares for its credential is no document
      // (`onlyProfileQueryCredential`): without it such a profile could write nothing there.
      if (urlQueryStrings(input.url).some((search) => search !== '') && !onlyProfileQueryCredential(input.url, toolContext)) {
        blockedVerbatim(`Blocked: ${writeShown} to ${service()} is a GraphQL write with a query string, which a server may run instead of the body. Put the arguments in the JSON body and a credential in a header.`);
      }
      const reading = graphqlWrite(headers, input.body);
      if ('refusal' in reading && jsonObjectNotGraphql(input.body)) {
        blockedVerbatim(`Blocked: ${writeShown} to ${service()} ${GRAPHQL_NOT_A_REQUEST_REFUSAL}`);
      }
      if ('refusal' in reading) {
        blockedVerbatim(`Blocked: ${writeShown} to ${service()} is a GraphQL request this check cannot read: ${reading.refusal}. Send one JSON object with a query string and Content-Type: application/json.`);
      }
      // No translation is written to a Shopify store from this tool, whatever the answer to a
      // question: the store grants the translation scope for the whole shop (templates, policies,
      // notifications), and no answer here narrows that. The whole body is read
      // (`translationWriteReading`), not the query alone; `graphqlWrite` above made sure it is a
      // string, and anything else is refused as unreadable.
      if (isShopifyAdminUrl(input.url)) {
        const translation = typeof input.body === 'string' ? translationWriteReading(input.body) : 'unreadable';
        if (translation === 'names') blockedVerbatim(`Blocked: ${writeShown} to ${service()} ${SHOPIFY_TRANSLATION_WRITE_REFUSAL}`);
        if (translation === 'unreadable') blockedVerbatim(`Blocked: ${writeShown} to ${service()} ${SHOPIFY_UNREADABLE_WRITE_REFUSAL}`);
      }
      graphqlMutates = reading.mutates;
    } else if (graphqlEndpoint && graphqlUrlWrites(input.url)) {
      // Not a write (the branch above takes those), so no override names one: the method as gated.
      blockedVerbatim(`Blocked: ${gatedMethod} to ${service()} carries a GraphQL mutation in its URL, which is not sent this way. Send it as a POST with a JSON body, so it can be asked.`);
    }

    // A contained chat reads its store and writes nowhere, not even to the store: many writes
    // there send data on to an address the request names or make it public, and a list of them
    // would let through every one it misses. The dispatch reads the call as the model gave it
    // (`containedCallRefusal`); this reads the request as it goes out, with what the engine
    // resolved into it and the body as the sender will repair it.
    if (chatIsContained(agent) && containedStoreWrite(method, headers, input.url, input.body, gateBodyReadings(input.body, headers))) {
      blockedVerbatim(CONTAINED_WRITE_REFUSAL_AT_SEND);
    }

    // A write to an account connected through a provider preset, by anyone: the owner and a
    // mandate alike (PRD customer-granted-operator-access §3.13, "Schreiben": a mandate writes in
    // every connected account with the owner's scopes). What holds such a write is the consent
    // gate below, which asks each one with what it sends and remembers no answer, and grants none
    // by contract; a mandate's write is recorded in the actor trail (`ToolEntry.outwardWrite`).
    // Every profile on the host counts, a host two profiles share included, and the host is read
    // without trailing root dots, which name the same host to DNS and a different key to the
    // profile map.
    const presetOnHost = writes ? presetProfilesOnHost(input.url, toolContext) : [];
    // A provider's API host (`apiHosts`) is a connected account by its host, not by a stored
    // profile: a write there goes through a profile on the host, which `attachEngineManagedAuth`
    // holds to the provider. With no profile on the host there is no account to read the write's
    // context from and no credential of the engine's to send, so the write is refused before
    // anything else is decided. Reads are not held.
    const claimant = writes ? hostClaimant(input.url) : undefined;
    if (claimant !== undefined && (!toolContext?.apiStore || profilesOnHost(input.url, toolContext.apiStore).length === 0)) {
      // The way out is the same for the owner and a mandate: a mandate connects an account through
      // a preset on a profile it wrote itself (§3.13, N10a). A run without a profile store has
      // nowhere to keep a profile.
      const wayOut = !toolContext?.apiStore
        ? 'This run has no api_profile store, so it cannot write there.'
        : `To write there, set up a profile with api_setup, auth.type "oauth2" and auth.oauth.preset_id "${claimant.id}"${presetParamsForModel(claimant) === '' ? '' : ` and auth.oauth.preset_params ${presetParamsForModel(claimant)}`}, then connect it with api_setup action "connect".`;
      blockedVerbatim(`Blocked: ${writeShown} to ${service()} writes to ${claimant.label}, which goes through this engine's built-in "${claimant.id}" provider: it shows the user what lynox may do there and asks each write with what it sends. No api_profile on this host goes through it, so nothing was sent. ${wayOut}`);
    }
    // A write to a connected account is shown with everything the request puts on the wire, as
    // the customer text says: the path and the query as sent (the query's values on the
    // instance, `queryBlock` below), the body, and no header of the request's own. So refused,
    // before the credential is attached (a refused write renews no token):
    //  - a path or query the question could not show as sent: percent-encoded (the raw and the
    //    decoded form differ), longer than the question shows, or a query pair outside a plain
    //    `key=value` shape. A plain one stays possible, which bexio's search needs for its
    //    `limit`, `offset` and `order_by`;
    //  - a header the request sets, except `content-type` and `accept` with a value from a fixed
    //    list (`UNSHOWN_HEADER_VALUES`). Those are sent as the list spells them, name included:
    //    letter case and spacing are free text too.
    // The header the token goes in is the credential's own business: a connected profile that
    // names one of its own is refused where every request attaches it (`attachEngineManagedAuth`).
    if (presetOnHost.length > 0) {
      const target = new URL(input.url);
      const sentTarget = `${target.pathname}${target.search}`;
      if (sentTarget.includes('%') || sentTarget.length > MAX_SHOWN_TARGET
        || !target.search.slice(1).split('&').every((pair) => pair === '' || PLAIN_QUERY_PAIR.test(pair))) {
        blockedVerbatim(`Blocked: ${writeShown} to ${service()} writes to a connected account with a path or query the approval question cannot show as sent (percent-encoded, longer than ${MAX_SHOWN_TARGET} characters, or a query value other than letters, digits and _). Nothing was sent. Put the values in the body, and keep the query to plain key=value pairs.`);
      }
      const unshown: string[] = [];
      for (const [k, v] of Object.entries(input.headers ?? {})) {
        const name = k.trim().toLowerCase();
        const value = v.trim().toLowerCase().replace(/\s*;\s*/g, '; ');
        if (UNSHOWN_HEADER_VALUES.get(name)?.has(value)) {
          delete headers[k];
          headers[name] = value;
        } else {
          unshown.push(name);
        }
      }
      if (unshown.length > 0) {
        blockedVerbatim(`Blocked: ${writeShown} to ${service()} writes to a connected account and sets headers the approval question does not show (${unshown.join(', ')}). Nothing was sent. Send it without them; content-type application/json and accept application/json are fine.`);
      }
    }

    // Engine-managed auth runs BEFORE the egress scan, and reports back the slot
    // it actually filled. The scan then skips exactly that slot.
    //
    // The ordering is the whole design. Attaching after the scan needs someone to
    // PREDICT, before the fact, which slot is about to be engine-owned so the scan
    // can spare it — and a prediction that disagrees with the attach is a request
    // sent with no credential at all. Attaching first replaces the prediction with
    // an observation: `attachedAuthSlot` is set by the code that did the attaching.
    //
    // It also makes the change additive. When the engine cannot attach — no
    // acceptance recorded, no vault key, no `secretStore` on this agent — nothing
    // is dropped, the model's own header stands and is scanned exactly as it is
    // today. A profile that works now keeps working; `custom_endpoint_ack` only
    // exists since 2026-07-02 and the self→managed migration strips it on purpose,
    // so anything else would break live integrations on upgrade.
    // What the gates above read off the headers, and the redirect guard below reads again. The
    // attach sets a header (replacing one of the same name), and a slot named like a method
    // override, a routing header or the body's type would change that reading after it was
    // checked; `gateReading` (`outbound-write.ts`) is compared before and after.
    const readingNow = (): string => gateReading(method, headers, input.url, gateBodyReadings(input.body, headers));
    const readBeforeAttach = readingNow();
    const auth = await attachEngineManagedAuth(input.url, headers, toolContext, agent, writes, containerOf(agent));
    // A refusal means nothing was sent — a failed call, not a quiet one. It is
    // phrased for the model (`Error: api_profile "x" is oauth2 but the vault has
    // no access_token …`), so it goes to the ledger verbatim.
    if (auth.refusal) blockedVerbatim(auth.refusal);
    if (readingNow() !== readBeforeAttach) {
      blockedVerbatim(`Blocked: the credential the engine attached for ${service()} changes the request's method, target or how its body is read, so nothing was sent. Fix the api_profile with api_setup action="update" to put the credential in the header the API documents for its key.`);
    }
    const attachedAuthSlot = auth.slot;
    // Which of the refusal's three cases this host is in — decided here, from what
    // the attach did and whether a profile exists, so no profile text is needed.
    const profileState = (): EgressProfileState => {
      if (attachedAuthSlot !== undefined) return 'attached';
      let profile;
      try {
        profile = toolContext?.apiStore?.getByHostname(new URL(input.url).hostname);
      } catch { return 'none'; }
      if (!profile) return 'none';
      const a = profile.auth;
      // Auth types the engine attaches: when one reaches here unattached (no
      // recorded acceptance, no vault value — or no secret store on this agent,
      // which ends the attach before any branch), the profile needs checking.
      const engineAttached = a?.type === 'bearer' || a?.type === 'header' || a?.type === 'oauth2'
        || (a?.type === 'basic' && a.basic_format === 'user_pass_split');
      return engineAttached ? 'not-attached' : 'model-owned';
    };

    // Egress secret scan over AGENT-SUPPLIED header values (all methods).
    // Headers are an equally valid exfil channel as bodies — `Authorization:
    // Bearer sk-ant-…` on a GET to a third-party host hands the credential
    // over just as plainly as POSTing it in JSON. The engine-managed slot above
    // is skipped: the engine put that value there from the vault, on the
    // profile-driven path, and re-scanning it would flag the profile's OWN
    // credential (a bexio PAT is a JWT). Anything the agent hand-set is what
    // we're trying to catch here, and on every other header it still is.
    for (const [headerName, headerValue] of Object.entries(headers)) {
      if (attachedAuthSlot !== undefined && headerName.toLowerCase() === attachedAuthSlot) continue;
      const headerMatch = detectSecretInContent(headerValue);
      if (headerMatch) {
        blockedVerbatim(egressSecretRefusal(`request header '${headerName}'`, headerMatch, profileState()));
      }
    }

    // Egress secret scan over the URL itself (path + query), all methods. A
    // credential smuggled into the query — `…?token=sk-ant-…` — exfiltrates just
    // like one in a header or body, and unlike the body scan the URL rides EVERY
    // method incl. GET. detectGetExfiltration's heuristics (long/base64 query)
    // don't catch a bare key that its own `-`/`_` chars break out of a base64
    // run, so scan for the explicit secret patterns here too. detectSecretInContent
    // matches only specific credential prefixes (no generic long-string rule), so
    // this won't false-trip on ordinary long paths/IDs.
    //
    // EXCEPTION: a configured api_profile using `query`-param key auth (Google
    // Maps/YouTube `?key=…`) legitimately carries the key in the URL — that's the
    // user's declared, intended mechanism, not exfil. Skip the scan only for such
    // profiled hosts; an unprofiled attacker host is still scanned.
    let urlAuthType: string | undefined;
    try {
      urlAuthType = toolContext?.apiStore?.getByHostname(new URL(input.url).hostname)?.auth?.type;
    } catch { /* invalid URL — assertHostPolicy reports it below */ }
    if (urlAuthType !== 'query') {
      const urlSecretMatch = urlScanForms(input.url).map(detectSecretInContent).find((m) => m !== null) ?? null;
      if (urlSecretMatch) {
        blockedVerbatim(egressSecretRefusal('request URL', urlSecretMatch, profileState()));
      }
    }


    // Under the `guarded` egress policy a full-control http_request may reach
    // only baseline ∪ the operator floor ∪ hosts a connected api_profile was
    // human-accepted for. Compute that accepted-host union here (the handler is
    // where the ApiStore resolves) and gate the target BEFORE the exfil /
    // write-consent prompts below — so a to-be-blocked host never triggers a
    // pointless consent prompt and returns the correct block reason.
    // fetchWithValidatedRedirects re-checks it per redirect hop.
    const guardedAckHosts = resolveGuardedAckHosts(toolContext);
    if (toolContext?.networkPolicy === 'guarded') {
      try {
        assertHostPolicy(input.url, { surface: 'full-control', ackHosts: guardedAckHosts }, toolContext);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Blocked:')) {
          blockedFriendly(err.message);
        }
        // Non-Blocked (e.g. malformed URL) — defer to existing downstream handling.
      }
    }

    // GET-based exfiltration detection. On the method as the input names it, not the effective
    // one: a GET carrying a write override is still sent as a GET with its URL.
    if (isReadMethod(method)) {
      const exfilWarning = detectGetExfiltration(input.url);
      if (exfilWarning) {
        if (!agent.promptUser) {
          blockedVerbatim(`Blocked: ${exfilWarning}`);
        }
        const language = agent.dialogLanguage ?? 'en';
        const answer = await agent.promptUser(
          HTTP_DIALOG[language].exfil(toolWordFrame('http_request', language), exfilWarningText(exfilWarning, language)),
          consentOptions('guard'),
          consentMeta('guard'),
        );
        const outcome = decideConsent('guard', answer);
        if (outcome !== 'allow') {
          blockedVerbatim(notAllowedRefusal(outcome, `Blocked: ${exfilWarning}`));
        }
      }
    }

    // Request body secret scanning. The question here is "does a body go out?", which is
    // NOT the consent gate's question ("does this change remote state?"). Over the schema
    // enum both answers coincide, so this is the right set today, and they are still two
    // different questions.
    //
    // They also differ on case: this predicate folds, and both spellings of "does a body leave"
    // — the `opts.body` gate below, which is the one that decides, and the `bodySent` term that
    // mirrors it for the repair — compare the RAW method. So a lowercase
    // read has its body sent and not scanned, and the GET-exfiltration check above is
    // skipped too — none of it reachable through the validated dispatch, which enforces
    // the enum case-sensitively.
    //
    // Worth stating because it is the opposite of what one would guess: the folding is what
    // CREATES the unscanned body. (The skipped exfiltration check is not its doing — that
    // comparison is raw on both sides of this change.) Unfolded, `'get'` is not a read, so
    // classified `none` and scanned. Folding stays because the declaration needs it — a
    // lowercase write must classify, and `undo-declaration.test.ts` pins that — so the cost
    // lands on one unreachable spelling and is paid knowingly.
    // ⚠ Does a body actually leave? The repair below reads THIS and not `input.body`, and that is
    // the entire behavioural content of this change: `opts.body` drops a body on GET/HEAD, so
    // repairing one there corrected a value that is then thrown away — and the note reported the
    // repair to the model anyway.
    //
    // ⛔ `opts.body` DELIBERATELY DOES NOT READ IT, and the reason is a measurement, not taste.
    // Folding the two was the obvious next step and it changed behaviour: this term narrows on
    // `typeof`, so a body that is present but not a string became `null`, no `body` key reached
    // `opts`, and a BODYLESS POST went out and returned 200 — an empty record on the remote with
    // nothing reporting it, where the condition below forwards the value and lets the transport
    // refuse it. Guarding that with a fifteenth refusal site was the next attempt and cost more
    // than it bought: this repo states the refusal count in three comments and fourteen test
    // names, all of which a new site falsifies at once. ⚠ Not because any check catches it — the
    // by-member list in the test file says of itself that it "does not notice a FIFTEENTH refusal
    // added as a plain `return`" and that "nothing cheap can". The cost is the fourteen names and
    // three sentences, and the risk is that they quietly stop being true, which is worse.
    //
    // So the predicate stays written twice, and the duplication is NOT cheap: the second spelling
    // is at `opts.body`, with the body-secret refusal and the whole write-consent gate between it
    // and this one. Nothing makes them agree. That is the known cost of not folding, stated
    // rather than dressed up.
    //
    // ⚠ NO LINE DISTANCE IS GIVEN, and that omission is deliberate. Two drafts of this sentence
    // carried one — "eleven lines", then "130 lines" — and the first was simply wrong while the
    // second was EXACT when written and went stale inside the very commit that wrote it, because
    // another hunk inserted six lines between the anchors. A measured number in a comment is a
    // claim with a maintenance cost that nothing pays. Name the anchor, not the distance.
    //
    // It holds the body rather than a boolean so the `typeof` narrowing survives to the call
    // below, which then needs no cast; a boolean would force one, because `input.body` is
    // `string | undefined`. That is `strictNullChecks`, not anything `strictest` adds, and a
    // non-null assertion would also work — this shape is preferred, not forced.
    //
    // ⚠ A THIRD spelling of the same question lives in the egress scan below —
    // `input.body && isWriteMethod(method)` — and `isWriteMethod` folds case where these two
    // compare raw. Over the schema enum all three agree on every member. Folding them is NOT
    // free, though, and an earlier draft of this paragraph said it was: the fold is what creates
    // the unscanned body for a lowercase `'get'`, so unifying them would stop sending it. That
    // is a real behaviour change on the one spelling the paragraph above calls out and pays for
    // knowingly. Named here because the next edit to the method set has to find three places for
    // THIS question — and four more on the same GET/HEAD-versus-rest axis that an enum change
    // touches: `shouldRewriteToGet` and the GET-exfiltration gate compare raw, `httpTimeoutMessage`
    // and `undoClassFor` fold. The two that FOLD are both pinned by tests; the two that compare
    // RAW are pinned by nothing, which is the half worth knowing. (An earlier draft said only
    // `undoClassFor` was pinned. False: `httpTimeoutMessage`'s fold is pinned by the
    // timeout-message test, which asserts a lowercase `head` gets the bare line.) Leaving one of
    // these out of a paragraph like this is how the compensation claim below went wrong.
    const bodySent: string | null =
      typeof input.body === 'string' && method !== 'GET' && method !== 'HEAD'
        ? input.body
        : null;

    // ⚠ Repair a model's stray trailing close tag before `opts` is built, and ONLY when a body
    // leaves. The three conditions and the evidence live in `model-json-body.ts`; the short
    // version is that `minimax-m3` ends JSON bodies with a literal `</body>`, which makes every
    // POST through the API store fail at the far end with a misleading error, and the model then
    // repeats the identical call.
    //
    // ⚠ An earlier version of this comment justified the ordering by claiming the scan reads the
    // REPAIRED body. It was TRUE when written and went false two commits later, when the
    // direction was reversed, and it was a claim about security behaviour in a public repo. The
    // scan reads the ORIGINAL on purpose; the paragraph below says why.
    //
    // ⚠ The wrong sentence is deliberately NOT quoted here, not even as history — a test sweeps
    // this file for that exact sentence, and a sweep with an exception is a sweep somebody will
    // widen. Same rule as `scripts/gate-record.mjs` follows for its own refused format. What the
    // sweep CANNOT do is recognise the same claim in different words; it pins one spelling, and
    // its name says so.
    const repairedBody = bodySent === null ? null : repairStrayCloseTag(bodySent, headers);

    // ⚠ ONE string for the note, appended on the success path and on the timeout path. The
    // timeout half is the one that mattered: a timed-out call used to throw with the repair
    // invisible to the model, which then retried the identical broken body — the loop this
    // repair exists to end, one layer further out. Written twice the two would drift, and the
    // empty string when nothing was repaired keeps both call sites unconditional.
    //
    // ⛔ THREE CLAIMS WERE TAKEN OUT OF THIS SENTENCE, each because the code cannot support it.
    // The note is a privileged channel into the model's context, so a sentence in it is a claim
    // the engine makes, not decoration:
    //
    //   1. that the body REACHED THE NETWORK. Supportable on the success path, where a response
    //      proves it, and not on the timeout path this change adds: `timeout_ms` carries no
    //      schema minimum, the clamp floor is 1 ms, the abort timer is armed before the `try`,
    //      and `fetchPinned` resolves DNS before a byte leaves — so a 1 ms abort lands here with
    //      nothing on the wire. From in here the only observable fact is that `fetch` was CALLED,
    //      which is strictly weaker. For the six methods the schema admits, the message this
    //      note rides already carries the uncertainty ("may still have reached the server"), so
    //      dropping the clause took nothing away. ⚠ That compensation does NOT hold for a
    //      lowercase verb: `httpTimeoutMessage` folds case and returns the bare line for
    //      GET/HEAD, while this term compares raw and does send the body. Unreachable through the
    //      validated dispatch, and named because an earlier draft of this parenthetical asserted
    //      the compensation without the exception — on the one spelling the paragraph above
    //      spends its length defending.
    //   2. that the API WOULD HAVE REJECTED the call. `model-json-body.ts` measured the opposite
    //      on the API that produced this defect: HTTP 200 with an application-level
    //      "POST Data Is Empty". Accepted and misread is not rejected.
    //   3. that the rest was LEFT UNCHANGED. `withoutTrailingCloseTag` trims before and after
    //      cutting, deliberately — that second trim is what rescues a body ending in U+00A0 or
    //      U+FEFF — so trailing whitespace goes too. The sentence now says the tag was removed
    //      and claims nothing about the remainder.
    //
    // All three are REMOVED rather than gated. Gating (1) would mean classifying every exit as
    // sent or not-sent, a check per instance, which is the signature of a cut in the wrong place.
    // Same subtraction as the removed tag echo in `model-json-body.ts`: the first answer bounded
    // a symptom, the right one deleted the claim.
    //
    // Scope, and it is FIVE exits rather than the two an earlier draft of this paragraph named:
    // downstream of the repair, the body-secret refusal, both write-consent refusals, the
    // `Blocked:` translation and the raw re-throw all build their own messages and carry no note.
    // Folding them onto one append point is a change to the catch's shape and to the refusal
    // helpers, not to this constant.
    const repairNote = repairedBody === null
      ? ''
      : `\n\n**[Engine note \u2014 your request body was repaired]**\nIt had a closing tag at the end, which is not valid JSON. The engine removed that tag, and the whitespace around it, before using the body. Do not append a closing tag to a JSON body.`;

    // ⚠ The scan reads `input.body` — the ORIGINAL — and not the repaired one, which is the
    // opposite of what the first draft did under "scan what goes out". The repaired body is a
    // PREFIX of the original by construction, so scanning the original is a strict superset: it
    // catches a credential that sat in the part being removed as well. Its two failure
    // directions are not symmetric. Scanning the prefix fails OPEN on exactly the case worth
    // knowing about — a model, or a prompt injection reaching one, parking a resolved
    // `secret:NAME` in the trailing tag, which `agent.ts` substitutes before this handler sees
    // the body. Scanning the original can only over-report, on a value that is not sent.
    if (input.body && isWriteMethod(method)) {
      const secretMatch = detectSecretInContent(input.body);
      if (secretMatch) {
        blockedVerbatim(egressSecretRefusal('request body', secretMatch, profileState()));
      }
    }

    // First-use consent for outbound data requests: every method `undoClassFor`
    // classifies as a write. Named as the rule and not as a list, so that this heading
    // cannot be the copy that disagrees with the gate under it.
    // Approvals + in-flight dedup live on this Session's counters object so
    // they don't leak between conversations. Concurrent tool_use blocks of one
    // batch with the same question (the same write: `writeApprovalKey`) share one
    // prompt; all others are asked one at a time, so none collides on
    // PromptStore's per-session unique index.
    //
    // Slice B: a capability-contract that grants this exact (method, host, path)
    // IS the pre-declared, human-confirmed consent — it satisfies this gate the
    // same way an interactive "Allow" would (the grant `isDangerous` already
    // enforced before this tool ran). This is what makes a contract-governed
    // headless write actually execute; without it the gate below would block
    // every unattended write (no `promptUser` in a background run).
    // Asked for writes only: a read is never gated by the contract here.
    //
    // 270: the approval is for the write its question showed (method, service, path with
    // query, body, the headers the request sets: `writeApprovalKey`), and it sends the calls of
    // its tool batch that are this same call, as many as the question named. The next batch asks
    // again, whatever reached the conversation in between.
    // Three kinds of write are never remembered and ask every time: a DELETE, a path
    // the outbound-effect table names (`core/outbound-write.ts`), and any write in a mandate's
    // session — there the helper the mandate was given to answers each question (or the owner;
    // `_refuseUnlessOwnsPrompt` in http-api.ts), with the owner's scopes, and the approval
    // is what protects the account against an injected instruction (PRD
    // customer-granted-operator-access 4.11). A grant covers neither a table path nor a write
    // to a connected account, for the owner and a mandate alike (`contractGrantsWrite` below).
    //
    // An override of the same rank as the method (a POST that says PATCH) is gated as the
    // override, but a server that ignores it runs the method that is sent, and one that reads an
    // earlier override header runs that one. So the checks below hold for every write the request
    // names (`writeMethodsNamed`): the contract must grant each, the approval is keyed and asked
    // as the set, so an approval for a plain PATCH does not cover a POST that only claims to be
    // one, and a denial in a batch stands for each of them. (The outbound-effect table reads only
    // whether a method writes, so one check covers them all.)
    const sentMethod = method.trim().toUpperCase();
    const named = writeMethodsNamed(method, headers, input.url, gateBodyReadings(input.body, headers));
    // A read through a plugin's door that runs the plugin's action on a read too (`doorReadReasons`:
    // admin-ajax, admin-post, wc-ajax, WooCommerce's legacy API, a payment provider's REST route)
    // can set off what a write there would. It goes the way of such a write: asked every time, never
    // granted by a contract, never remembered, parked in a task, refused in a run with no one to
    // ask. Only the question's words differ (`outboundRead`). It stays a read everywhere else
    // (credentials, providers, the record of reads): only this gate asks it.
    const doorReadSays = isReadMethod(gatedMethod) && !readPost ? doorReadReasons(input.url, headers) : [];
    const doorRead = doorReadSays.length > 0;
    // A read names no write, so its approval is keyed by its own method.
    const keyedMethod = doorRead ? gatedMethod : named.join('+');
    // The write as the refusals of this gate name it, from the same reading as the key.
    const refusedAs = writeForNote(sentMethod, gatedMethod, shownNamed, unreadBody);
    const governing = writes ? agent.governingContract() : null;
    const contract = governing?.contract;
    // A field whose value sets off such an effect (a WooCommerce order's status, a product's stock)
    // counts the same, on a host with or without a connected account: the same table a bulk run
    // holds back from (`OUTBOUND_EFFECT_FIELDS`), read from the query and from the body as sent.
    // The plugin doors the owner lets be treated like other writes, read once for this call: every
    // reading below takes the same snapshot (`pluginDoorAllowSnapshot`), a hop's included. They are
    // the owner's yes for the owner's calls: a call a mandate makes sees none, and its write through
    // a plugin's door is held as before.
    const doorAllows = isOwnerPrincipal(agent.principal) ? pluginDoorAllowSnapshot() : NO_PLUGIN_DOOR_ALLOWS;
    const outboundEffect = doorRead || isOutboundEffectWrite(input.url, gatedMethod) ||
      outboundEffectOfWrite(input.url, gatedMethod, gateBodyReadings(input.body, headers), headers, doorAllows) !== null;
    // Why the field table holds it, for the owner's question and for the model when it is refused
    // (`outboundEffectReasons`): display only, the decision above stays the table's.
    const effectReasons = doorRead ? doorReadSays : outboundEffectReasons(input.url, gatedMethod, gateBodyReadings(input.body, headers), headers, doorAllows);
    const effectHeld = effectReasons.map((says) => ` ${effectHeldNote(says)}`).join('');
    // A write through a plugin's door, which a run with no one to ask cannot make: the way out,
    // whichever reason it is held by.
    const doorWay = goesThroughPluginDoor(input.url, gatedMethod, gateBodyReadings(input.body, headers), headers, doorAllows) ? ` ${PLUGIN_DOOR_WAY}` : '';
    // A write to an account connected through a built-in provider (a profile with `preset_id`)
    // is asked every time, and no contract grants one: one scope of such a provider can cover
    // creating, changing, cancelling, booking a payment, issuing and sending, and a provider
    // changes a document's state with a POST to a path of its own, so neither the method nor a
    // path list separates them. The question does. A run that can ask (a worker task, a
    // workflow with a question channel) writes there after an Allow; a run with no one to ask
    // does not write there through this tool. A bulk run writes there only in a measured form,
    // after the person approved the run as a whole (`bulk-external.ts`).
    const connectedAccount = presetOnHost.length > 0;
    const contractGrantsWrite =
      contract !== undefined &&
      !outboundEffect &&
      !connectedAccount &&
      // The body as it is sent: the contract reads it (`bodyMayWriteGraphql`), and a repaired body
      // can parse where the one the model wrote does not.
      named.every((m) => contractGrants('http_request', { ...input, body: repairedBody?.body ?? input.body, method: m }, contract));
    // The one place where a grant lets an unattended write through, so the one place that
    // marks the call with it (`noteGrantLift`). A contract nobody accepted grants no write
    // (`contractGrants`), so it never gets here; an approved bulk run's contract does, and
    // names no workflow grant, so it leaves no mark.
    const liftedBy = contractGrantsWrite ? grantIdOf(contract) : undefined;
    if (liftedBy !== undefined) noteGrantLift({ grantId: liftedBy, entry: 'v1' });
    const approvalHost = normalizeApprovalHost(new URL(input.url).hostname);
    const remembers = writes && gatedMethod !== 'DELETE' && !graphqlMutates && !outboundEffect && !connectedAccount && isOwnerPrincipal(agent.principal);
    // A write held by a plugin's door alone, in the owner's session, may offer a second yes: this
    // door on this shop treated like other writes from now on (`guard-door`). Only where that door
    // is all that holds it (`pluginDoorOffer`), and nothing the tool holds besides: a connected
    // account, a GraphQL mutation, a delete. The door offered is the one read here, and the reply
    // route stores that one, never one the answer names.
    const doorOffer = outboundEffect && writes && gatedMethod !== 'DELETE' && !graphqlMutates && !connectedAccount && isOwnerPrincipal(agent.principal)
      ? pluginDoorOffer(input.url, gatedMethod, gateBodyReadings(input.body, headers), headers)
      : null;
    const consentKind = doorOffer !== null ? 'guard-door' as const : 'guard' as const;
    // The approval key of a GraphQL read carries a marker in its method part.
    const approvalMethod = (m: string): string => (graphqlEndpoint ? `${m}:GRAPHQL` : m);
    // The service the question names and the approval is for: the host, and its scheme and port
    // where they are not https on the default port (`approvalOrigin`).
    const hostname = approvalOrigin(new URL(input.url));
    const mask = (text: string) => agent.secretStore?.maskSecrets(text) ?? maskEngineEnvSecrets(text);
    // The headers the question shows, read from the set that goes out: the model's, after the
    // engine attached the credential (`headers`). What it leaves out: `headerShowing`.
    const headersShown = (sent: Readonly<Record<string, string>>) =>
      headersForQuestion(sent, mask, (name, value) => headerShowing(name, value, attachedAuthSlot));
    // Only a write that goes to the question has headers to show; a read or a granted write none.
    // The owner's read of the connected store through GraphQL (`shopifyGraphqlRead`) is a `POST`
    // but writes nothing, so it is not asked. Only the owner's, and only on a store connected
    // through the Shopify provider: a mandate's is asked as before, and a store host nobody
    // connected is refused before the write question.
    const ownerStoreRead = isOwnerPrincipal(agent.principal)
      && presetOnHost.some((p) => p.auth?.oauth?.preset_id === 'shopify')
      && shopifyGraphqlRead(input);
    const asksForWrite = (writes && !contractGrantsWrite && !ownerStoreRead) || doorRead;
    const askedHeaders = asksForWrite ? headersShown(headers) : { lines: [], names: [], keyed: [] };
    // The write the question shows: the key of its approval, of the answer parallel calls share,
    // and of a redirect hop the approval still covers.
    const writeKey = (url: URL, sent: Readonly<Record<string, string>> = headers, emptySegments: 'keep' | 'drop' = 'keep'): string => {
      const shownHere = headersShown(sent);
      return writeApprovalKey(approvalMethod(keyedMethod), hostname, url, repairedBody?.body ?? input.body, 'keyed' in shownHere ? shownHere.keyed : [], emptySegments);
    };
    const key = asksForWrite ? writeKey(new URL(input.url)) : '';
    if (asksForWrite) {
      const counters = agent.sessionCounters;
      const mandate = !isOwnerPrincipal(agent.principal);
      if ('unshowable' in askedHeaders) blockedVerbatim(unshowableHeaderRefusal(askedHeaders.unshowable, refusedAs, service(), mandate));
      const batch = agent.approvalBatch?.();
      // How many calls of this batch are this same call; an Allow sends that many (`approvedInBatch`).
      // Outside a batch an answer covers this call alone, so the question names one.
      const twins = batch === undefined ? 1 : currentCallTwins();
      const ticketsHere = (): Map<string, number> | undefined => (remembers && batch !== undefined ? approvedInBatch.get(batch) : undefined);
      // Taken synchronously, before the request is built, so two calls never send on one ticket.
      const takeTicket = (): boolean => {
        const tickets = ticketsHere();
        const left = tickets?.get(key) ?? 0;
        if (tickets === undefined || left === 0) return false;
        tickets.set(key, left - 1);
        return true;
      };
      while (!takeTicket()) {
        if (!agent.promptUser && doorRead) {
          blockedVerbatim(`Blocked: ${sentMethod} to ${service()} goes through a plugin's own door, which can run the plugin's action on a read as well, and no interactive prompt is available (autonomous/background mode). Nothing was sent.${effectHeld} ${PLUGIN_DOOR_READ_WAY}`);
        }
        if (!agent.promptUser) {
          // The run's report names the grant's way only from this fact (`RunTaint.unrecordedWithheld`).
          if (governing?.withheld === 'untrusted' && governing.unrecordedOrigin === true) agent.noteUnrecordedWithheld?.();
          blockedVerbatim(
            `Blocked: outbound ${refusedAs} to ${service()} requires user consent but no interactive prompt is available (autonomous/background mode).${effectHeld}${doorWay}` +
            `\n${ungrantedWriteNote(writeForShortNote(sentMethod, gatedMethod, shownNamed, unreadBody), input.url, governing?.withheld === 'untrusted' ? (governing.unrecordedOrigin === true ? 'unrecorded' : true) : false, refusedReviewedHeaders(input, contract), hostHoldsSecret(), mask)}`,
          );
        }
        const promptUser = agent.promptUser;
        const path = pathForQuestion(input.url, mask);
        // The query is shown with its values where the question is answered on the instance, like
        // the body; the copy that leaves the box keeps the keys in `path`. Read from the serialized
        // URL, which is what is sent. Shown whole or not at all, by the body's limit on the bytes
        // sent. A query too large to show is asked by its keys (in `path`, cut short where long), or
        // refused below.
        const sentQuery = new URL(input.url).search;
        const querySize = sentBytes(sentQuery.slice(1));
        const query = sentQuery === '' || querySize > SHOWN_BODY_MAX_BYTES ? undefined : queryForQuestion(sentQuery, mask);
        const said = HTTP_DIALOG[agent.dialogLanguage ?? 'en'];
        const queryBlock = sentQuery === '' ? pv``
          : query === undefined ? said.queryTooLarge(querySize)
            : query.unreadable ? said.queryUnreadable
              : afterBlocks([onBoxBlock(query.text), query.secret ? said.querySecret : pv``]);
        const fields = bodyFieldNames(repairedBody?.body ?? input.body, mask);
        // N12-4 (2026-10-09): the question shows the body's VALUES where it is answered on
        // the instance, masked; the copy that leaves the box (notification, mail) keeps the field
        // names only (`onBoxBlock`). Shown whole or not at all: a body over the limit is never
        // shown cut short. In a mandate's session, and for a write to an account connected through
        // a built-in provider, a write whose body or query cannot be shown whole, or sends a stored
        // secret the mask did not see as sent, is refused, with the way out that fits it: there the
        // values (amounts, recipients) are what the approval is about. Otherwise the owner is asked
        // with the field names and the query's keys, as before.
        const sentBody = repairedBody?.body ?? input.body;
        const bodyGoesOut = typeof sentBody === 'string' && sentBody !== '' && method.toUpperCase() !== 'GET' && method.toUpperCase() !== 'HEAD';
        const bodySize = bodyGoesOut ? sentBytes(sentBody) : 0;
        const contentType = Object.entries(headers).filter(([k]) => readsAsContentType(k)).map(([, v]) => v).join(', ');
        const shown = bodyGoesOut && bodySize <= SHOWN_BODY_MAX_BYTES ? bodyForQuestion(sentBody, mask, contentType) : undefined;
        // A GraphQL request to a connected Shopify store whose body was read as a query only (no
        // mutation: `graphqlMutates`) is still asked as a write, but its note does not say it writes.
        // Only on a store host, where a form exists that is read without a question (`ownerStoreRead`);
        // another provider keeps its note. A body that is not shown whole never reaches the question
        // on a connected account (refused below), so the note's pointer to the body below holds.
        const queryOnly = connectedAccount && graphqlEndpoint && writes && !graphqlMutates
          ? queryOnlyNote(input, presetOnHost, isOwnerPrincipal(agent.principal))
          : undefined;
        // One gate for body, query, headers, path and host, on what is sent, not on whether the question
        // could show it. In a mandate's session no stored secret goes out in any of them, written
        // plainly or encoded: the person who answers is not the owner the secret belongs to, and
        // sees it masked. The way out is the host's API profile, which attaches its own credential;
        // that header is the profile's and not read here (`headerShowing` leaves it out). For
        // the owner's write to a connected account, a body with a secret only another server reading
        // reveals (`escapedSecret`) is refused; its query is plain `key=value` pairs (checked above),
        // which no other reading changes.
        if (mandate || connectedAccount) {
          const bodyEscaped = shown !== undefined && ('unshowable' in shown || shown.escapedSecret);
          // Read off the display, not the raw text: a JSON string sends a secret holding `"` or `\`
          // escaped, which the mask does not find in the raw body but does in the decoded value.
          const unmasked = shown !== undefined && 'text' in shown && typeof sentBody === 'string' ? bodyForQuestion(sentBody, (t) => t, contentType) : undefined;
          const bodyMasked = shown !== undefined && 'text' in shown && unmasked !== undefined && (!('text' in unmasked) || unmasked.text !== shown.text);
          const viaProfile = (part: string): string =>
            // This refusal does not name a host that holds the secret: parsed, it is lower-cased,
            // and the mask may not know it.
            `Blocked: the ${part} of this ${refusedAs}${hostSecret ? '' : ` to ${hostname}`} sends a stored secret. Nothing was sent. ${STORED_SECRET_VIA_PROFILE}`;
          // Each header the request sets, by the value sent, whole: the question's line is capped in
          // length, the value is not. The header the profile attaches is left out (`omit`). One that
          // holds a secret only encoded was refused above (`unshowableHeaderRefusal`).
          const secretHeader = mandate
            ? Object.entries(headers).find(([name, value]) => typeof value === 'string'
              && headerShowing(name.trim().toLowerCase(), value, attachedAuthSlot) !== 'omit' && mask(value) !== value)?.[0]
            : undefined;
          // The path in every reading the question masks or stars, before the question clips it.
          const pathOnly = new URL(input.url);
          pathOnly.search = '';
          const pathSecret = mandate && pathHoldsSecret(pathOnly.href, mask);
          // The host goes out in DNS and TLS and is named in the question unmasked (`hostHoldsSecret`).
          const hostSecret = mandate && hostHoldsSecret();
          // A part too costly to read for the question (`READING_BUDGET_CHARS`) may hide a stored
          // secret no one can see: refused like one, with its own way out.
          const unreadablePart = shown !== undefined && 'unshowable' in shown && shown.unshowable === 'unreadable' ? 'body'
            : query?.unreadable === true ? 'query'
              // The URL as the question reads it: the path with the query's keys (`pathForQuestion`).
              : !pathReadable(input.url, mask) ? 'path'
                : undefined;
          const refusal = unreadablePart !== undefined
            ? `Blocked: the ${unreadablePart} of this ${refusedAs} to ${service()} has too many percent-encoded characters for the approval question to check it for a stored secret. Nothing was sent. Send the values as plain text where the service accepts that, or fewer of them per request. Do not move the encoded values to another part of the request or encode them another way. If neither is possible, tell the user that this write cannot be sent from here and has to be made directly in ${service()}.`
            : bodyGoesOut && shown === undefined
            ? (carriesInlineBinary(sentBody)
              ? `Blocked: the body of this ${refusedAs} to ${service()} (${bodySize} bytes) carries a file inline, larger than the ${SHOWN_BODY_MAX_BYTES} bytes an approval question shows whole. Send the file by URL (for example an image \`src\` the service downloads), not inline.`
              : `Blocked: the body of this ${refusedAs} to ${service()} (${bodySize} bytes) is larger than the ${SHOWN_BODY_MAX_BYTES} bytes an approval question shows whole. Split it into several smaller writes (for example a document's positions or a product's variants in separate calls).`)
            : mandate && (bodyEscaped || bodyMasked)
              ? viaProfile('body')
              : bodyEscaped
                ? `Blocked: the body of this ${refusedAs} to ${service()} holds a stored secret in an escaped or percent-encoded form, which the approval question cannot show masked. Write the value plainly, without escapes or percent-encoding.`
                : sentQuery !== '' && query === undefined
                  ? `Blocked: the query of this ${refusedAs} to ${service()} (${querySize} bytes) is larger than the ${SHOWN_BODY_MAX_BYTES} bytes an approval question shows whole. Put the values in the body.`
                  : mandate && query?.secret === true
                    ? viaProfile('query')
                    : secretHeader !== undefined
                      ? viaProfile(`header ${secretHeader}`)
                      : pathSecret
                        ? viaProfile('path')
                        : hostSecret
                          ? viaProfile('host')
                          : undefined;
          if (refusal !== undefined) blockedVerbatim(refusal);
        }
        // What the write changes in a connected account, read from that account before the
        // question: the document, the recipient by name, the amount (`preset-write-context.ts`).
        // Fail-closed: a reading that fails refuses the write, nothing is sent.
        const context = connectedAccount
          ? await describeConnectedWrite(presetOnHost, shownMethod, refusedAs, input.url, typeof sentBody === 'string' ? sentBody : undefined, { toolContext, agent, ackHosts: guardedAckHosts })
          : null;
        const contextBlock = context === null ? pv`` : onBoxBlock(mask(context));
        // The readings count against the session's request budget, as the write itself will:
        // checked again here, before the person is asked about a write that could not be sent.
        if (agent.sessionCounters.httpRequests >= MAX_REQUESTS_PER_SESSION) {
          blockedRequestLimit(`Blocked: session HTTP request limit (${MAX_REQUESTS_PER_SESSION}) exceeded.`, agent);
        }
        // The headers' names leave the box with the question; their values stay on it, like the body's.
        const headersBlock = 'lines' in askedHeaders && askedHeaders.lines.length > 0
          ? said.headers(askedHeaders.names.join(', '), onBoxBlock(askedHeaders.lines.join('\n')))
          : pv``;
        const bodyBlock = shown !== undefined && 'text' in shown
          ? onBoxBlock(shown.text)
          : !bodyGoesOut ? pv``
            : shown !== undefined && 'unshowable' in shown && shown.unshowable === 'unreadable' ? said.bodyUnreadable
              : shown !== undefined ? said.bodySecret
              : said.bodyTooLarge(bodySize);
        // Parallel calls of the same batch with the SAME question share one answer, and an Allow
        // sends that write as many times as the question named: the number of calls that are this
        // same call. A call that only asks the same question (the same write, written another way)
        // sends on a send one of those calls left unused, or asks again once none is left. Nothing
        // is shared with another batch, a sub-agent's included (it runs in batches of its own). Anything that is asked every time
        // is never shared: each such call shows its own target.
        // The key is the question: only calls with the same path and body share an answer.
        const shareKey = remembers && batch !== undefined ? key : undefined;
        let pendingMap = batch === undefined ? undefined : pendingInBatch.get(batch);
        if (batch !== undefined && !pendingMap) { pendingMap = new Map(); pendingInBatch.set(batch, pendingMap); }
        let pending = shareKey === undefined ? undefined : pendingMap?.get(shareKey);
        if (!pending) {
          pending = inSessionPromptChain(counters, async () => {
            const deniedHere = batch === undefined ? undefined : deniedInBatch.get(batch);
            // The refusal names the writes that were denied, which need not be the one this call is
            // gated as: a denied PUT stands against a PATCH that also names PUT.
            const deniedNamed = deniedHere === undefined ? [] : named.filter((m) => deniedHere.has(approvalKey(approvalMethod(m), hostname)));
            if (remembers && deniedNamed.length > 0) {
              blockedVerbatim(`Blocked: outbound ${refusedAs} to ${service()} was not asked: a ${deniedNamed.join(' or ')} to this service did not get a yes earlier in this batch.`);
            }
            // A call that waited in the queue raises no prompt once the run is aborted: the
            // prompt would outlive the run as a pending row and block the Session's next one.
            if (agent.runSignal?.aborted) {
              blockedVerbatim(`Blocked: outbound ${refusedAs} to ${service()} was not asked: the run was stopped.`);
            }
            // The same for this call alone: the engine stopped waiting for it (its tool timeout),
            // so its question would be withdrawn at birth and read as a denial for the batch.
            if (currentCallSignal()?.aborted) {
              blockedVerbatim(`Blocked: outbound ${refusedAs} to ${service()} was not asked: the call timed out.`);
            }
            // How far an Allow reaches, or why this write is asked every time. Engine text, so
            // spliced in as frame (a nested `pv`), never as a value.
            // An unread body says so first, whatever else the note says (`bodyOverrideUnread`):
            // it is asked as the strongest write, which no other note names.
            // A field of the field table says what it sets off (`effectSaysIn`); a write that is held
            // by its path alone keeps the general note.
            const effectNote = effectReasons.length === 0 ? said.noteEffect
              : pv`${joinPrompts(effectReasons.map((says) => said.noteEffectWhy(effectSaysIn(agent.dialogLanguage ?? 'en', says))), '')}${said.noteEffectEnd}`;
            const note = doorRead
              ? pv`${joinPrompts(effectReasons.map((says) => said.noteDoorReadWhy(effectSaysIn(agent.dialogLanguage ?? 'en', says))), '')}${said.noteDoorReadEnd}`
              : unreadBody && !remembers
              ? (outboundEffect ? pv`${said.noteUnread}${effectNote}` : connectedAccount ? pv`${said.noteUnread}${said.noteConnected}` : pv`${said.noteUnread}${said.noteEveryTime}`)
              : remembers
              ? (twins === 1 ? said.noteOnce : said.noteTwins(String(twins)))
              : outboundEffect ? effectNote
                : gatedMethod === 'DELETE' ? said.noteDelete
                  : connectedAccount ? (queryOnly !== undefined ? said.noteQueryOnly(queryOnly.why) : said.noteConnected)
                  : said.noteSession;
            // What goes on the wire when an override names other methods: a server may run any of
            // them, so the question names them all.
            const alsoNamed = shownNamed.filter((m) => m !== sentMethod);
            const sentNote = alsoNamed.length === 0 ? pv``
              : said.sentNote(sentMethod, alsoNamed.join(', '));
            const answer = await promptUser(
              HTTP_DIALOG[agent.dialogLanguage ?? 'en'][doorRead ? 'outboundRead' : 'outbound'](toolWordFrame('http_request', agent.dialogLanguage ?? 'en'), shownMethod, hostname, path, fields, afterBlocks([note, sentNote, contextBlock, queryBlock, headersBlock, bodyBlock])),
              consentOptions(consentKind),
              consentMeta(consentKind, doorOffer !== null ? { consentDoor: doorOffer } : undefined),
            );
            const outcome = decideConsent(consentKind, answer);
            // A door question is never remembered (`remembers` excludes what the table holds), so the
            // door's yes needs no ticket here: it allows this call below.
            const allowed = outcome === 'allow';
            if (remembers && allowed && batch !== undefined) {
              let tickets = approvedInBatch.get(batch);
              if (!tickets) { tickets = new Map(); approvedInBatch.set(batch, tickets); }
              tickets.set(key, (tickets.get(key) ?? 0) + twins);
            }
            // A question withdrawn because this call timed out was answered by no one, and an answer
            // the engine turned into a no because the chat became contained meanwhile is not the
            // user's (`heldIfContainedSince`): neither stands as the user's denial for the rest of the batch.
            const withdrawn = answer === '__dismissed__' && (currentCallSignal()?.aborted === true || currentCallHeldByContainment());
            if (remembers && !allowed && !withdrawn && batch !== undefined) {
              let denied = deniedInBatch.get(batch);
              if (!denied) { denied = new Set(); deniedInBatch.set(batch, denied); }
              // Each write the request named, so a later request naming any of them is not asked.
              for (const m of named) denied.add(approvalKey(approvalMethod(m), hostname));
            }
            // The outcome, not a yes/no: a twin awaiting this same question is told why, too.
            return outcome;
          }).finally(() => { if (shareKey !== undefined) pendingMap?.delete(shareKey); });
          if (shareKey !== undefined) pendingMap?.set(shareKey, pending);
        }
        const outcome = await pending;
        // The door's yes allows this write as the plain yes does; the door itself the reply route stored.
        if (outcome !== 'allow' && outcome !== 'allow-door') {
          // A no the chat's containment made, not the user: this call is refused for that, with its
          // reason, also when it only awaited a twin's question.
          refuseIfContainedAtSend(input, method, headers, repairedBody?.body ?? input.body, bulkPlanLockedFor(agent));
          blockedVerbatim(notAllowedRefusal(outcome, `Blocked: outbound ${refusedAs} to ${service()}`, effectHeld));
        }
        // Outside a batch, and for a write asked every time, the answer covers this call alone.
        if (!remembers || batch === undefined) break;
      }
    }

    const opts: RequestInit = { method, headers };
    // ⚠ UNCHANGED from before the repair landed, on purpose — see `bodySent` above for the
    // measured reason the two predicates are not folded into one.
    const outboundBody = repairedBody?.body ?? input.body;
    if (outboundBody && method !== 'GET' && method !== 'HEAD') {
      opts.body = outboundBody;
    }
    // Hard cap. The original 30s default + agent-overridable timeout meant a
    // hung Shopify endpoint locked cat's session for 28 min on 2026-05-19 —
    // the agent's run held the per-session mutex while readBodyLimited blocked
    // on a stalled response body. AbortController.signal propagates to fetch
    // but NOT to response.body.getReader() once headers have arrived, so a
    // chunked-transfer stall is invisible to the timeout below. Race below
    // is the wrap-around guarantee: no matter where in the pipeline things
    // hang, the fetch resolves within HARD_CAP plus HTTP_WALL_GRACE_MS of the timers starting.
    // The containment of the chat again: it may have become contained while this call waited
    // above, for an answer or for the engine's own sign-in, by a call of the same turn, a child
    // agent or a workflow step. Asked with no await left before the request goes out.
    refuseIfContainedAtSend(input, method, headers, outboundBody, bulkPlanLockedFor(agent));
    // The session limit again, now with no await left before the count below: the check at the
    // top ran before the questions and readings above, and calls of the same turn run side by
    // side, so each of them could have passed it at 99. Checked and counted in one synchronous
    // step, only one of them sends the 100th request. A call refused here sent nothing.
    if (agent.sessionCounters.httpRequests >= MAX_REQUESTS_PER_SESSION) {
      blockedRequestLimit(`Blocked: session HTTP request limit (${MAX_REQUESTS_PER_SESSION}) exceeded.`, agent);
    }
    const requestedTimeout = input.timeout_ms ?? 30_000;
    const timeoutMs = Math.min(Math.max(1, requestedTimeout), HTTP_HARD_CAP_MS);
    const controller = new AbortController();
    // Which of OUR two limits fired, if any. The catch below decides on this, not on the error's
    // name: an abort after the headers arrived ends the body read with a plain `aborted` error
    // (the transport destroys the socket), which a name check took for an unrelated failure.
    let timedOut: 'abort' | 'wall' | 'stopped' | null = null;
    let answeredStatus: string | undefined;
    // The request this call sent to an API whose profile has a cost, once an answer came back
    // (`apiCostOfAnswer`). Recorded on the call at the success return and on the error path, so a
    // body that stalled after the headers still counts: the request went out.
    let apiCost: CallApiCost | undefined;
    // A write a redirect of this call carried as a method override (`onOverrideWrite`), for the
    // stop and timeout messages: they would otherwise go by `gatedMethod`, a read.
    let carriedWrite: SentWrite | undefined;
    // The hop the call's own write was sent again on (`onSendAgain`), for the same messages.
    let againWrite: SentAgain | undefined;
    const timeoutId = setTimeout(() => { timedOut ??= 'abort'; controller.abort(); }, timeoutMs);
    opts.signal = controller.signal;

    // Wall-clock timeout that wins even if the abort signal doesn't fire (e.g.
    // body-stream hang). Resolves with a thrown HttpTimeoutError so the catch
    // below can format the agent-visible message.
    let wallTimeoutId: ReturnType<typeof setTimeout> | undefined;
    const wallTimeout = new Promise<never>((_, reject) => {
      wallTimeoutId = setTimeout(() => {
        timedOut = 'wall';
        controller.abort();
        reject(new Error(httpTimeoutMessage(timeoutMs, shownMethod, true, answeredStatus, carriedWrite, againWrite)));
      }, timeoutMs + HTTP_WALL_GRACE_MS);
    });
    // The run's stop (`currentCallSignal`, linked in the agent) ends the request now, not at the
    // limit above. It races like the wall clock does, for the same reason: the abort does not
    // reach a body read that is already under way.
    const callSignal = currentCallSignal();
    const stopped = new Promise<never>((_, reject) => {
      if (callSignal === undefined) return;
      const onStop = (): void => {
        timedOut ??= 'stopped';
        controller.abort();
        reject(new Error(httpStoppedMessage(shownMethod, answeredStatus, carriedWrite, againWrite)));
      };
      // Stopped while the call was still on its way here (DNS, a question): nothing is sent.
      if (callSignal.aborted) onStop();
      // run-group-starter: on this call's own signal, which nothing can abort once the call has ended (the agent drops its run-stop listener and clears the tool timer then); it aborts this request and reports no spend.
      else callSignal.addEventListener('abort', onStop, { once: true });
    });
    // Nobody may be racing it when it rejects (the request finished first). The signal is this
    // call's own and is dropped with it, so the listener is not removed.
    stopped.catch(() => {});

    try {
      // No await between the limit check before the timers and this line (see there).
      agent.sessionCounters.httpRequests++;
      // For a contract-governed write, re-validate every redirect hop against
      // the contract so a 307/308 can't carry the body past the host/path pin.
      //
      // An interactive write is followed only where the approval it had still covers the hop:
      // a hop that keeps a write method is refused when its target would need its own
      // question: another host, or another write than the question showed (another path,
      // query or set of headers, by `writeApprovalKey`; `/items` redirected to `/items/` is
      // followed). Headers ride along on a same-host hop, so the
      // hop's method is read with them. Another scheme or port is another service on that
      // host and is refused the same way; only the upgrade from plain http to https on
      // the default ports is followed, where the hop still carries the headers the question
      // showed (the upgrade changes the origin, which drops Authorization, Cookie and any
      // header holding a stored secret). A covered hop sends the write again, so the redirect loop
      // follows one such hop per call at most (`fetchWithValidatedRedirects`).
      const askedUrl = new URL(input.url);
      // A store read that was not asked follows no redirect: a 307 or 308 would send its `POST` and
      // body on to a target no read was decided for. Refused as a hop that needs its own question.
      // Nor does a provider's search read (`presetReadPost`), for the same reason.
      const redirectGuard = ownerStoreRead || readPost
        ? (): 'consent' => 'consent'
        : (contractGrantsWrite && contract !== undefined)
        ? (nextUrl: string, redirectMethod: string): boolean => {
            // The hop's own method, with the override forms its target may carry: a
            // `?_method=` in a Location raises it like one in the request. The body rides along
            // on a hop that keeps its method (307/308); for a hop turned into a GET none is read.
            // As for the request itself, the contract must grant every write the hop names, not
            // only the one it is gated as: a server may run any of them.
            const hopBody = gateBodyReadings(input.body, headers);
            const hop = effectiveWriteMethod(redirectMethod, headers, nextUrl, hopBody);
            return hop !== null &&
              contractGrants('http_request', { url: nextUrl, method: hop }, contract) &&
              writeMethodsNamed(redirectMethod, headers, nextUrl, hopBody).every((m) => contractGrants('http_request', { url: nextUrl, method: m }, contract)) &&
              !isOutboundEffectWrite(nextUrl, hop) &&
              !isOutboundEffectFieldWrite(nextUrl, hop, hopBody, headers, doorAllows) &&
              // No contract grants a write to a connected account, on a hop either.
              (!isWriteMethod(hop) || (presetProfilesOnHost(nextUrl, toolContext).length === 0 && hostClaimant(nextUrl) === undefined));
          }
        : writes
          ? (nextUrl: string, redirectMethod: string): true | 'consent' => {
              const hopBody = gateBodyReadings(input.body, headers);
              const hop = effectiveWriteMethod(redirectMethod, headers, nextUrl, hopBody);
              if (hop === null) return 'consent';
              if (!isWriteMethod(hop)) return true;
              // Another write than the one asked (a Location with `?_method=DELETE`) needs
              // its own question, whatever the path. So does a hop that names a write the
              // question did not: gated as the same method, a server that reads another of its
              // overrides runs that one (`?_method=PUT&_method=PATCH` after a PATCH was asked).
              if (hop !== gatedMethod) return 'consent';
              if (!writeMethodsNamed(redirectMethod, headers, nextUrl, hopBody).every((m) => named.includes(m))) return 'consent';
              const next = new URL(nextUrl);
              if (normalizeApprovalHost(next.hostname) !== approvalHost) return 'consent';
              if (!sameServiceOnHost(askedUrl, next)) return 'consent';
              // Covered only where the hop is the write the question showed, by the same key with
              // empty segments dropped (`/items` and `/items/` alike), whether or not the approval
              // is remembered. The body rides along unchanged; path, query and headers decide.
              // The hop's key takes the headers the hop carries, not the asked ones: on a change of
              // origin the redirect loop drops the credential headers and any header that holds a
              // stored secret (`fetchWithValidatedRedirects`). The change of origin is read against
              // the asked URL, not the hop before: what the loop drops only grows along the chain,
              // so a hop never carries a header the asked key lacks.
              let hopHeaders = redirectHopHeaders(headers, input.url, nextUrl, attachedAuthSlot);
              if (isCrossOriginHop(input.url, nextUrl)) hopHeaders = Object.fromEntries(Object.entries(hopHeaders).filter(([, v]) => !(agent.secretStore?.containsSecret(v) ?? false)));
              return writeKey(next, hopHeaders, 'drop') === writeKey(askedUrl, headers, 'drop') ? true : 'consent';
            }
          : undefined;
      const readHops = crossHostRedirectGuard(input.url, httpOutwardWrite(input) === null && readHopsGuarded(currentCallTargetOrigin()), delegatedRedirects(outwardReadRecorder(agent, 'http_request:redirect')));
      // A hop that would read through a plugin's door (`doorReadReasons`) is not followed, in any
      // run and after any request (a read, or a write a 301, 302 or 303 turns into a GET): sent
      // directly such a read is asked, and no one can be asked in the middle of a redirect. Only the
      // read the question showed is followed, where that read was asked, as a write's hop is: on
      // the asked host and service, by the same key with empty segments dropped (`writeKey`), on
      // one hop at most, and never back to the asked address as sent, directly or by way of another
      // address. A variant the key reads as the same (`/x` and `/x/`, http upgraded to https on
      // default ports) is followed once, as a write's hop is, and sends the read once more. The
      // caller's own hop check speaks first, with its own words.
      const askedDoorRead = doorRead ? writeKey(askedUrl, headers, 'drop') : null;
      let doorHopFollowed = false;
      const hopHook: typeof readHops = (nextUrl, hopMethod, hopHeaders) => {
        readHops?.(nextUrl, hopMethod, hopHeaders);
        if (isReadMethod(hopMethod.toUpperCase()) && doorReadReasons(nextUrl, hopHeaders).length > 0) {
          const next = new URL(nextUrl);
          const covered = askedDoorRead !== null && !doorHopFollowed && !sameTarget(input.url, nextUrl)
            && normalizeApprovalHost(next.hostname) === approvalHost && sameServiceOnHost(askedUrl, next)
            && writeKey(next, hopHeaders, 'drop') === askedDoorRead;
          if (!covered) throw new PluginDoorHopRefused(nextUrl);
          doorHopFollowed = true;
        }
      };
      const { response, finalUrl: finalRequestUrl, answered: answeredHopUrls, writeFollowedAsRead, sent } = await Promise.race([
        fetchWithValidatedRedirects(input.url, opts, { surface: 'full-control', ackHosts: guardedAckHosts }, toolContext, redirectGuard, attachedAuthSlot, (v) => agent.secretStore?.containsSecret(v) ?? false, hopHook, auth.pass, (write) => { carriedWrite = write; }, (again) => { againWrite = again; }),
        wallTimeout,
        stopped,
      ]);
      const status = `${response.status} ${response.statusText}`;
      // A read a server answered with 2xx opened its final address: an answer may link to it
      // (`AllowedTargets`). A write, a redirect hop on the way and an error answer open nothing.
      // An address that carries a vault value (a `secret:` ref resolved into its query) is never
      // noted: the set is stored, streamed and served, and would hold the value in the clear.
      // A provider's search sent as a POST (`readPost`) reads, but its address is no page to open.
      if (response.ok && httpOutwardWrite(input) === null && !readPost && !mayHoldVaultValue(agent, finalRequestUrl)) agent.allowedTargets?.noteRead(finalRequestUrl);
      // After a write turned into a GET on another origin, the answer is that GET's, not the write's.
      answeredStatus = writeFollowedAsRead === undefined ? status : `${status} to the GET it was redirected to on ${urlForNote(finalRequestUrl)}`;
      // Attributed to the final URL after redirects; when that host has no cost but an earlier hop
      // has, the request still went to the priced API (a redirect to a CDN or a signed link). The
      // answer is then another party's, so its cost field is not read: only the profile rate counts.
      const answeringProfile = apiProfileOfUrl(finalRequestUrl, toolContext);
      const costProfile = answeringProfile ?? lastPricedHop(answeredHopUrls, toolContext) ?? apiProfileOfUrl(input.url, toolContext);
      const costInAnswer = answeringProfile !== undefined;
      apiCost = costProfile === undefined ? undefined : apiCostOfAnswer(costProfile, undefined);
      // Strip sensitive response headers to prevent credential leakage to agent
      const REDACTED_HEADERS = new Set([
        'set-cookie', 'authorization', 'www-authenticate', 'proxy-authenticate',
        'proxy-authorization', 'x-auth-token', 'x-api-key', 'x-csrf-token',
        'x-xsrf-token', 'cookie',
      ]);
      // Transport / CORS / browser-security headers are noise to the agent and
      // just burn context tokens on every call. Drop them (incl. the whole
      // `access-control-*` family) and keep only payload-relevant headers
      // (content-type, content-length, location, retry-after, link, ratelimit…).
      const NOISE_HEADERS = new Set([
        'connection', 'keep-alive', 'transfer-encoding', 'cache-control', 'pragma',
        'expires', 'age', 'vary', 'date', 'server', 'x-powered-by', 'via', 'alt-svc',
        'strict-transport-security', 'content-security-policy', 'referrer-policy',
        'x-content-type-options', 'x-frame-options', 'x-xss-protection',
        'permissions-policy', 'cross-origin-opener-policy', 'cross-origin-resource-policy',
        'cross-origin-embedder-policy', 'cf-ray', 'cf-cache-status', 'x-cache',
        'report-to', 'nel', 'timing-allow-origin',
      ]);
      const respHeaders: string[] = [];
      response.headers.forEach((value, key) => {
        const lk = key.toLowerCase();
        if (REDACTED_HEADERS.has(lk)) {
          respHeaders.push(`${key}: [redacted]`);
        } else if (lk.startsWith('access-control-') || NOISE_HEADERS.has(lk)) {
          // dropped — transport/CORS/security noise, irrelevant to the agent
        } else {
          respHeaders.push(`${key}: ${value}`);
        }
      });

      let body = '';
      const contentType = response.headers.get('content-type') ?? '';
      const isJson = contentType.includes('json');
      const explicitLimit = agent.toolContext?.userConfig?.http_response_limit;
      const responseLimit = explicitLimit ?? DEFAULT_RESPONSE_BYTES;
      // Read JSON up to the higher shape-ceiling (unless the user pinned a limit)
      // so the shaping pass can run on large payloads instead of byte-truncating
      // them to invalid mid-cut text first. See JSON_SHAPE_READ_CEILING.
      const readLimit = isJson && explicitLimit === undefined
        ? JSON_SHAPE_READ_CEILING
        : responseLimit;
      // Race the body read against the same wall-clock. The abort timer normally ends a
      // stalled body (the transport destroys the socket, and the read fails with a plain
      // `aborted`); the wall clock is the backstop for a stream that ignores even that.
      const { text, truncated } = await Promise.race([
        readBodyLimited(response, readLimit),
        wallTimeout,
        stopped,
      ]);

      // HTML gets the same protection JSON has had: a large page is extracted to
      // text instead of dumping raw markup into the context. Opt-out via
      // `http_html_extract: false` for the scraping case that needs the markup.
      const isHtml = !isJson && isHtmlContentType(contentType);
      const htmlExtractEnabled = agent.toolContext?.userConfig?.http_html_extract ?? true;
      let htmlExtracted: HtmlExtractResult | undefined;

      let parsedJson = false;
      if (isJson && !truncated) {
        try {
          const json = JSON.parse(text) as unknown;
          parsedJson = true;
          // The amount the answer gives, read before the shaping can drop its field.
          if (costProfile !== undefined && costInAnswer) apiCost = apiCostOfAnswer(costProfile, json);
          // Apply per-API response shaping if the profile defines one.
          const shapedBody = await maybeShapeJson(json, input.url, toolContext);
          body = shapedBody;
        } catch {
          body = text;
        }
      } else if (isHtml && htmlExtractEnabled && text.length > DEFAULT_HTML_EXTRACT_THRESHOLD_CHARS) {
        const extracted = extractHtmlText(text, { baseUrl: finalRequestUrl });
        // A near-empty extraction means the page is JS-rendered — the raw markup
        // still carries more (inline JSON, data attributes), so keep it.
        if (extracted.bodyChars >= MIN_USEFUL_EXTRACT_CHARS) {
          htmlExtracted = extracted;
          body = extracted.text;
        } else {
          body = text;
        }
      } else {
        body = text;
      }

      if (htmlExtracted) {
        body +=
          `\n[note: HTML auto-extracted to text (${htmlExtracted.beforeChars}→${htmlExtracted.afterChars} chars) ` +
          `to protect the context window — title, meta/OG tags, headings and visible text kept; ` +
          `scripts, styles and markup dropped` +
          (htmlExtracted.truncated ? `; the extracted text itself hit the ${DEFAULT_HTML_EXTRACT_MAX_CHARS}-char cap` : '') +
          `. For reading public pages prefer \`web_research\` with action='read'. ` +
          `Set "http_html_extract": false in config if you need the raw markup.]`;
      }

      // Notes about size go in FRONT of the data, outside the wrap: a result longer than
      // `max_tool_result_chars` is cut to its start by the agent, and a note at its end goes with it.
      const sizeNotes: string[] = [];
      if (truncated) {
        const limitKB = Math.round(readLimit / 1024);
        // After a successful extraction the bloat is already gone and the text is capped far
        // below the cut, so the note stays after it and says only that the page was longer.
        if (htmlExtracted) {
          body += `\n[note: the page exceeded the ${limitKB}KB read limit — the extraction above covers its first ${limitKB}KB.]`;
        } else {
          sizeNotes.push(readLimitNote(limitKB, isJson, explicitLimit !== undefined));
        }
      }

      const rawResult = `HTTP ${status}\n${respHeaders.join('\n')}\n\n${body}`;
      // Wrap response in data boundary markers (prompt injection defense)
      const { wrapUntrustedData } = await import('../../core/data-boundary.js');
      let wrapped = wrapUntrustedData(rawResult, 'http_response');
      // In front, where the run report collects it (`collectWriteNotes`): engine text, not data.
      // It is put in front of the size notes at the return, so the report still finds it first.
      let writeNote: string | undefined;
      if (writeFollowedAsRead !== undefined) {
        const own = sent ?? { method: method.trim().toUpperCase(), url: input.url };
        // A write carried on from the other origin is told after the change of origin, where it went.
        const carried = own.again?.carried === true ? own.again : undefined;
        const sentPhrase = sentWritePhrase(carried === undefined ? own : { ...own, again: undefined });
        writeNote = writeFollowedAsReadNote(sentPhrase, writeFollowedAsRead, carried);
      }

      // ⚠ A repair that nobody can see is a defect that stops being reported. This call's result
      // says so, outside the untrusted_data wrap because it is engine guidance, not response
      // data. It lands in the run ledger (`run_tool_calls.output_json`) — there is no field that
      // records without also being read, so the MODEL sees this line too. That is a cost worth
      // naming and, here, also the useful half: the party that produced the broken argument is
      // the one being told. The user's chat is unaffected; tool results do not render as text.
      //
      // ⚠ And it quotes NOTHING from the body. An earlier version named the tag it removed; a
      // resolved `secret:NAME` can end up inside that tag, and this line is past the point where
      // either the egress scan or `maskSecrets` could catch it. `model-json-body.ts` has the
      // measurement. The model wrote the tag, so repeating it to the model adds nothing anyway.
      wrapped += repairNote;

      // Engine-managed-auth 401-hint. When the engine DECLINED to attach a
      // credential it did not fail the request — a profile that works today keeps
      // working — so the reason would otherwise be invisible and the 401 would
      // read as a bad token. That is the exact loop this whole change exists to
      // end: three token rotations against a request that carried no credential.
      // Outside the untrusted_data wrap: system guidance, not response data.
      if (response.status === 401 && auth.hint !== undefined) {
        // The hint is resolved HERE, not at attach time. Two facts it needs are only
        // settled now: whether a cross-origin hop stripped the credential header
        // (`redirectHopHeaders`), and — the reason this matters beyond wording —
        // whether the vault should be read at all. Built eagerly it read the vault on
        // every request to a model-owned profile, most of which never 401.
        let crossOriginRedirect = false;
        try {
          crossOriginRedirect = new URL(finalRequestUrl).origin !== new URL(input.url).origin;
        } catch {
          // Either URL unparseable — treat as same-origin and make no redirect claim.
        }
        wrapped += `\n\n**[Agent reminder — the engine did not attach this profile's credential]**\n${auth.hint({ crossOriginRedirect })}\nUntil then the request goes out with only the headers you set yourself.`;
      }

      // A store whose token expires answers 401 once the hour is up: the engine refreshes it here,
      // at most once a minute per store, and says so outside the wrap. The request is not sent
      // again by the engine; the model sends it once more, and a second 401 stays a 401.
      let storeRenewed = false;
      if (response.status === 401 && auth.renew !== undefined) {
        const renewal = await auth.renew();
        if (renewal === 'renewed') {
          storeRenewed = true;
          wrapped += '\n\n**[Engine note — the store\'s access was renewed]**\nThe access token for this store had expired and the engine has renewed it. Send the same request once more; nothing was changed by the request above.';
        } else if (renewal === 'client-misnamed') {
          // Named, and in place of the reminder below: connecting again would not fix it.
          storeRenewed = true;
          const { storeClientMisnamedText } = await import('../../core/store-token-refresh.js');
          wrapped += `\n\n**[Engine note — the store's access could not be renewed]**\nThe ${storeClientMisnamedText(auth.profile?.id ?? '', true)}`;
        } else if (renewal === 'erasing') {
          // Nothing more goes out through this connection: the reminder to connect again would not help.
          storeRenewed = true;
          wrapped += `\n\n**[Engine note — the store's access was not renewed]**\nThe ${CONNECTION_ERASING}`;
        } else if (renewal === 'not-run') {
          // The renewal did not run this time, for a cause outside the connection: within the
          // minute of the last one, a 429 or 5xx from the store, a connect in progress, the
          // control plane. The reminder below says to connect again, which would not help, so the
          // note says neither: send once more, and tell the user if the store refuses again.
          // `ineligible` and `dead` (the connection cannot go on as it is) leave the reminder to speak.
          storeRenewed = true;
          wrapped += '\n\n**[Engine note — the store\'s access was not renewed this time]**\nThe engine did not renew the access token for this store this time. Send the same request once more; if the store answers 401 again, tell the user that the store refused the request, and do not change the profile for it.';
        }
      }

      // OAuth2 401-hint: append OUTSIDE the untrusted_data wrap so the
      // agent treats it as system guidance, not external response data.
      // Fires when an http_request hits 401 against an URL matched by an
      // api_profile with `auth.type: 'oauth2'` AND `auth.oauth.token_url`
      // set, or a built-in provider's profile — the 2026-05-18 Shopify failure mode: stale vault
      // access_token + agent ping-ponged the user through "re-paste from
      // admin UI" instead of calling `api_setup fetch_token`.
      // Not after a renewal, nor after one that did not run this time: the note above already
      // says what to do, and this reminder would say the opposite (connect again, or fetch a token).
      if (response.status === 401 && toolContext?.apiStore && !storeRenewed) {
        try {
          const reqHostname = new URL(input.url).hostname;
          const matchedProfile = toolContext.apiStore.getByHostname(reqHostname);
          // A built-in provider's profile counts without a token_url: it derives its endpoint from
          // the provider and usually stores none, and it is exactly the profile the delegated
          // reminder below is for. The managed reminder stays with a configured token_url.
          if (matchedProfile?.auth?.type === 'oauth2' && (matchedProfile.auth.oauth?.token_url || builtInPresetOf(matchedProfile) !== undefined || retiredPresetIdOf(matchedProfile) !== undefined)) {
            // Which of two reminders, and the split is load-bearing. The text
            // below the `else` has been here since the 2026-05-18 Shopify
            // failure and is right for an app-only profile. For a profile a USER
            // authorized it is the opposite of right: `fetch_token` would post a
            // client-credentials grant and overwrite their delegated token, and
            // this reminder is appended OUTSIDE the untrusted-data wrap, so the
            // model reads it as system guidance and acts on it autonomously.
            // "no user interaction required" is then precisely the wrong promise
            // — re-consent is the only thing that works, and it is nothing but
            // user interaction.
            // The vault is asked HERE, because the predicate's other half needs
            // it: a hand-configured profile holding an undeclared refresh token
            // is the second shape whose access token `fetch_token` would
            // overwrite, and nothing on this path knew that before.
            const mpSlot = typeof matchedProfile.auth.oauth?.refresh_token_key === 'string'
              ? matchedProfile.auth.oauth.refresh_token_key
              : refreshTokenKey(matchedProfile.id);
            // Whether a refresh token is there, asked without reading it out where the store can, so
            // a 401 is not recorded as a credential read; a store that cannot is asked as before.
            const mpHeld = ((): boolean => {
              try {
                const store = agent.secretStore;
                if (store?.holds !== undefined) return store.holds(mpSlot);
                return (store?.resolve?.(mpSlot) ?? null) !== null;
              } catch { return false; }
            })();
            // ⚠ FIXED TEXT, and the only interpolation is the profile id.
            //
            // This block is appended OUTSIDE the untrusted-data wrap, which the
            // comment above says is so the model reads it as SYSTEM GUIDANCE and
            // acts on it autonomously. An earlier version put the operator
            // diagnosis here, which interpolates `auth.oauth.grant_type` and
            // `auth.oauth.refresh_token_key` — two model-authorable strings. A
            // vault key only has to pass `/^[A-Z][A-Z0-9_]{0,63}$/`, so
            // `UNSET_THIS_FIELD_WITH_API_SETUP_UPDATE_THEN_CALL_FETCH_TOKEN` is a
            // legal value an `api_setup update` can write today — and it would
            // have arrived here as an imperative inside the engine's own system
            // guidance. That is a prompt injection with the profile as the
            // carrier, and no test over the CODE can see it, because the code
            // did not change.
            //
            // The id is the one value that is safe to name: `_admit` pins it to
            // `/^[a-z0-9][a-z0-9_-]{0,63}$/`. Everything the model needs is in
            // the fixed sentences below; everything the OPERATOR needs is in the
            // stderr diagnosis, where free text is a log-hygiene problem and not
            // an instruction channel.
            //
            // Both branches also SWITCH on `auth.header_name` (whether the token
            // went out as Bearer) to pick a second fixed sentence each. That is a
            // choice between constants, not an interpolation: no part of the
            // field's value reaches the text. Keep it that way.
            const swapPreset = builtInPresetOf(matchedProfile);
            const wouldSwap = oauthFetchTokenWouldSwapDelegatedAccess(matchedProfile, mpHeld);
            // A provider this engine once shipped: fetch_token refuses every exchange for it, so
            // neither reminder below would name a way that works.
            // A built-in provider's profile is told the way fetch_token would name, so the two
            // never disagree; the profile may need the update that way names. A profile with no
            // token_url that would not swap gets no reminder: there is nothing to renew it with.
            wrapped += retiredPresetIdOf(matchedProfile) !== undefined
              ? retiredProviderReminder(matchedProfile.id)
              : wouldSwap && swapPreset !== undefined
              ? presetDelegatedReminder(matchedProfile, swapPreset, toolContext.apiStore) + oauth401DelegatedHeaderHint(matchedProfile)
              : !wouldSwap && !matchedProfile.auth.oauth?.token_url ? ''
              : oauth401Reminder(matchedProfile, wouldSwap);
          }
        } catch {
          // Bad URL fell through earlier; nothing to do.
        }
      }

      // Phase E (api-cost-display): the request's cost goes on the call's row, where the run's
      // footer counts it, and on the streamHandler so the web-ui can show it beside the tool_result.
      if (apiCost !== undefined) {
        noteApiCost(apiCost);
        try {
          const streamHandler = toolContext?.streamHandler;
          if (streamHandler && apiCost.source !== 'none' && apiCost.usd !== null && costProfile !== undefined && isFeatureEnabled('api-cost-display')) {
            // Mirror emitBootstrapProgress: catch sync throws via the outer
            // try/catch, and chain .catch on the Promise so an async rejection
            // from the handler cannot escape as an unhandledRejection.
            const emitResult = streamHandler({
              type: 'api_cost',
              tool: 'http_request',
              profileId: costProfile.id,
              profileName: costProfile.name,
              endpoint: new URL(costInAnswer ? finalRequestUrl : input.url).pathname,
              costUsd: apiCost.usd,
              source: apiCost.source === 'response' ? 'response' : 'profile',
              agent: agent.name,
            });
            if (emitResult instanceof Promise) {
              emitResult.catch(() => { /* best-effort */ });
            }
          }
        } catch { /* cost emission is best-effort */ }
      }

      // Append profile warning if this was an unregistered API
      const profileWarning = (input as unknown as Record<string, unknown>)['_profileWarning'];
      const result = profileWarning ? `${wrapped}\n\n${String(profileWarning)}` : wrapped;
      const resultCut = agent.toolContext?.userConfig?.max_tool_result_chars ?? DEFAULT_MAX_TOOL_RESULT_CHARS;
      return withFrontNotes(result, writeNote, sizeNotes, resultCut, parsedJson);
    } catch (err: unknown) {
      // The request went out and was answered, so it counts even though reading the answer failed.
      if (answeredStatus !== undefined && apiCost !== undefined) noteApiCost(apiCost);
      // So does a write whose redirect hop was refused: it was sent and answered before the hop.
      // And a read whose override hop was refused: the read went out and was answered.
      // And a read whose hop to another host was refused (`CrossHostHopRefused`): the hops before it were answered.
      // Counted at the last answered hop on a priced API: a write to a host without a profile that a
      // redirect sends on to one was answered there before the next hop was refused.
      // And a hop refused at a plugin's door (`PluginDoorHopRefused`): the request before it was answered.
      if (err instanceof RedirectRefusedAfterWrite || err instanceof DelegatedHopRefused || err instanceof OverrideHopRefused || err instanceof CrossHostHopRefused || err instanceof PluginDoorHopRefused) {
        const sentTo = lastPricedHop(answeredHopsOf(err), toolContext) ?? apiProfileOfUrl(input.url, toolContext);
        if (sentTo !== undefined) noteApiCost(apiCostOfAnswer(sentTo, undefined));
      }
      // A soft failure leaves untouched. `ToolSoftFailure` extends Error with
      // the REASON as its message, and `blockedFriendly`'s reason starts with
      // "Blocked:" — so the branch two lines down would match it, re-wrap it as
      // an ordinary Error, and run `friendlyBlockMessage` over an already
      // friendly string. The refusal would arrive as `is_error` with a
      // double-mapped message, i.e. a behaviour change, silently.
      //
      // No refusal site is inside this try today — all fourteen precede it. (This line
      // used to say "above line 900"; the count was right and the LINE number had long
      // since moved, so it names the region instead. The count stays — it is checkable.)
      // This exists because `blockedFriendly`'s doc comment tells the next
      // person to throw rather than return, and following that rule HERE would
      // otherwise be the trap. A rule that is safe only outside one region of
      // the file needs the region to enforce it, not the reader to remember.
      if (err instanceof ToolSoftFailure) throw err;
      // Ahead of `friendlyBlockMessage`, whose rewrite would turn this into a generic
      // refusal: here the write was sent and answered, and only its redirect was refused or failed.
      if (err instanceof RedirectRefusedAfterWrite) blockedVerbatim(err.message);
      if (err instanceof DelegatedHopRefused) blockedVerbatim(err.message);
      if (timedOut === 'stopped') {
        throw new Error(httpStoppedMessage(shownMethod, answeredStatus, carriedWrite, againWrite) + repairNote);
      }
      if (timedOut !== null) {
        // The note rides the timeout too — see `repairNote` above for why the silent path is
        // the one that matters here.
        throw new Error(httpTimeoutMessage(timeoutMs, shownMethod, timedOut === 'wall', answeredStatus, carriedWrite, againWrite) + repairNote);
      }
      // Translate SSRF/network errors into business-friendly messages
      if (err instanceof Error && err.message.startsWith('Blocked:')) {
        throw new Error(friendlyBlockMessage(err.message));
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
      if (wallTimeoutId !== undefined) clearTimeout(wallTimeoutId);
    }
  },
};

const WRITE_CONTEXT_READ_TIMEOUT_MS = 10_000;
const WRITE_CONTEXT_READ_MAX_BYTES = 1_000_000;

/**
 * The lines that say what a write to a connected account changes there, or `null` when its
 * provider has nothing to add. Reads with the stored credential on the write's own origin,
 * through the same host policy, following no redirect; a reading that fails, or a write the
 * table cannot describe, refuses the write (`blockedVerbatim`), so it is never asked without.
 * `method` is the write as the question shows it (`writeMethodShown` when the body's method cannot
 * be read, else the write it is gated as), `shownAs` the write as its refusals name it.
 */
async function describeConnectedWrite(
  profiles: readonly ApiProfile[],
  method: string,
  shownAs: string,
  url: string,
  body: string | undefined,
  deps: { toolContext: ToolContext | undefined; agent: import('../../types/index.js').IAgent; ackHosts: ReturnType<typeof resolveGuardedAckHosts> },
): Promise<string | null> {
  const presets = new Set(profiles.map((p) => p.auth?.oauth?.preset_id));
  const host = new URL(url).hostname;
  if (presets.size !== 1) {
    blockedVerbatim(`Blocked: ${shownAs} to ${host} was not asked: profiles of more than one provider share this host, so lynox cannot tell what the write changes. Nothing was sent.`);
  }
  const presetId = [...presets][0];
  const context = presetId === undefined ? undefined : PRESET_WRITE_CONTEXT[presetId];
  if (context === undefined) return null;
  const origin = new URL(url).origin;
  // A delegated session's reading is a read of its own, recorded before it is sent: its
  // answer reaches the person through the question (PRD customer-granted-operator-access §3.9).
  const recordRead = outwardReadRecorder(deps.agent, 'http_request:read-before-write');
  const read: PresetRead = async (path) => {
    // Each reading is a request of this session, charged against the same budget.
    const counters = deps.agent.sessionCounters;
    if (counters.httpRequests >= MAX_REQUESTS_PER_SESSION) throw new RequestLimitReached(`the session's HTTP request limit (${MAX_REQUESTS_PER_SESSION}) is reached`);
    counters.httpRequests++;
    const readUrl = `${origin}${path}`;
    const limited = deps.toolContext?.apiStore?.checkRateLimit(new URL(readUrl).hostname);
    if (limited) throw new WriteContextRefused(limited);
    const headers: Record<string, string> = { accept: 'application/json' };
    const auth = await attachEngineManagedAuth(readUrl, headers, deps.toolContext, deps.agent, false, containerOf(deps.agent));
    if (auth.refusal) throw new WriteContextRefused(auth.refusal);
    if (recordRead !== null) {
      try {
        recordRead(httpTarget('GET', readUrl));
      } catch {
        throw new WriteContextRefused(`reading ${path} cannot be recorded in the instance's log right now`);
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WRITE_CONTEXT_READ_TIMEOUT_MS);
    try {
      // A read: it ends with the call too. A stopped read fails like any other, which refuses
      // the write, so nothing is sent.
      const { response } = await fetchWithValidatedRedirects(
        readUrl, { method: 'GET', headers, signal: joinCallSignal(controller.signal) }, { surface: 'full-control', ackHosts: deps.ackHosts }, deps.toolContext,
        () => false, auth.slot, (v) => deps.agent.secretStore?.containsSecret(v) ?? false, undefined, auth.pass,
      );
      if (!response.ok) {
        const access = response.status === 401 || response.status === 403
          ? '; the connection may lack read access there, which a scope on the profile grants' : '';
        throw new WriteContextRefused(`reading ${path} answered ${response.status}${access}`);
      }
      const { text, truncated } = await readBodyLimited(response, WRITE_CONTEXT_READ_MAX_BYTES);
      if (truncated) throw new WriteContextRefused(`reading ${path} answered more than ${WRITE_CONTEXT_READ_MAX_BYTES} bytes`);
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new WriteContextRefused(`reading ${path} answered no JSON object`);
      return parsed as Record<string, unknown>;
    } catch (err) {
      if (err instanceof WriteContextRefused) throw err;
      throw new WriteContextRefused(`reading ${path} failed`);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    return await context.describe(method, new URL(url), body, read);
  } catch (err) {
    if (err instanceof RequestLimitReached) blockedRequestLimit(err.message, deps.agent);
    const why = err instanceof WriteContextRefused ? err.message : 'its reading failed';
    blockedVerbatim(`Blocked: ${shownAs} to ${host} was not asked: lynox could not show what it changes in the ${presetId} account (${why}). Nothing was sent.`);
  }
}

/** What a bexio contact lookup found: nothing to look in (no bexio connected), or per address. */
export type BexioContactLookup =
  | { readonly connected: false }
  | { readonly connected: true; readonly matches: ReadonlyMap<string, BexioContactMatch> };

/**
 * Whether each of `addresses` stands in the connected bexio account as a contact's `mail` or
 * `mail_second` (`core/bexio-contact.ts`): a read the calling tool makes itself, never the model.
 * Keyed by the address as given. The search goes to the profile's own API host on the fixed path,
 * its body built by the code from the normalized address, through the same checks as the reads
 * before a write: the session's request budget, the host's rate limit, the engine's credential
 * attach, the read's log row, the host policy. The call is not stamped with the bexio connection
 * (`withoutConnectionStamp`). An address that cannot be looked up (a failed, refused, stopped or
 * unreadable answer, more addresses than `BEXIO_CONTACT_MAX_ADDRESSES`, or profiles of two bexio
 * accounts) is `unavailable`, never `none`.
 */
export async function lookupBexioContacts(addresses: readonly string[], replyAgent: import('../../types/index.js').IAgent): Promise<BexioContactLookup> {
  // A lookup that throws anywhere (the profile store, the rate limit, the credential attach, the
  // read row) answers as one that could not look up: the reply is then asked as a blocked question.
  try {
    return await lookupBexioContactsUnguarded(addresses, replyAgent);
  } catch {
    return { connected: true, matches: new Map(addresses.map((a) => [a, { kind: 'unavailable' } as const])) };
  }
}

async function lookupBexioContactsUnguarded(addresses: readonly string[], replyAgent: import('../../types/index.js').IAgent): Promise<BexioContactLookup> {
  const apiStore = replyAgent.toolContext?.apiStore;
  const hosts = OAUTH_PRESETS.get('bexio')?.apiHosts ?? [];
  const profiles = apiStore === undefined || apiStore === null
    ? []
    : hosts.flatMap((h) => connectedAccountProfiles(`https://${h}/`, apiStore).filter((p) => p.auth?.oauth?.preset_id === 'bexio'));
  if (profiles.length === 0) return { connected: false };
  const unavailable = (): BexioContactLookup => ({ connected: true, matches: new Map(addresses.map((a) => [a, { kind: 'unavailable' } as const])) });
  if (hosts.length !== 1 || new Set(profiles.map((p) => p.id)).size !== 1 || addresses.length > BEXIO_CONTACT_MAX_ADDRESSES) return unavailable();
  const origin = `https://${hosts[0]!}`;
  const toolContext = replyAgent.toolContext;
  const ackHosts = resolveGuardedAckHosts(toolContext);
  const recordRead = outwardReadRecorder(replyAgent, 'mail_reply:bexio-contact');
  const search = async (body: string): Promise<unknown> => {
    const counters = replyAgent.sessionCounters;
    if (counters.httpRequests >= MAX_REQUESTS_PER_SESSION) return undefined;
    counters.httpRequests++;
    const url = `${origin}${BEXIO_CONTACT_SEARCH_PATH}`;
    if (toolContext?.apiStore?.checkRateLimit(new URL(url).hostname)) return undefined;
    const headers: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json' };
    const auth = await attachEngineManagedAuth(url, headers, toolContext, replyAgent, false, containerOf(replyAgent));
    if (auth.refusal !== undefined) return undefined;
    if (recordRead !== null) {
      try { recordRead(httpTarget('POST', url)); } catch { return undefined; }
    }
    const controller = new AbortController();
    // run-group-starter: cleared in the finally below when this request ends, so it cannot outlive the call; it aborts this request and reports no spend.
    const timer = setTimeout(() => controller.abort(), WRITE_CONTEXT_READ_TIMEOUT_MS);
    try {
      const { response } = await fetchWithValidatedRedirects(
        url, { method: 'POST', headers, body, signal: joinCallSignal(controller.signal) }, { surface: 'full-control', ackHosts }, toolContext,
        () => false, auth.slot, (v) => replyAgent.secretStore?.containsSecret(v) ?? false, undefined, auth.pass,
      );
      if (!response.ok) return undefined;
      const { text, truncated } = await readBodyLimited(response, WRITE_CONTEXT_READ_MAX_BYTES);
      if (truncated) return undefined;
      return JSON.parse(text) as unknown;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };
  return withoutConnectionStamp(async () => {
    const matches = new Map<string, BexioContactMatch>();
    for (const address of addresses) {
      let names: string[] | null = [];
      for (const field of BEXIO_CONTACT_MAIL_FIELDS) {
        const body = bexioContactSearchBody(field, address);
        const answer = body === null ? undefined : await search(body);
        const found = answer === undefined ? null : bexioContactsWithAddress(address, answer);
        if (found === null) { names = null; break; }
        for (const n of found) if (!names.includes(n)) names.push(n);
      }
      matches.set(address, names === null ? { kind: 'unavailable' } : names.length > 0 ? { kind: 'found', names } : { kind: 'none' });
    }
    return { connected: true, matches };
  });
}

/**
 * The credential of the API profile on `url`'s host, attached to `headers` for a tool that builds
 * its own request to a fixed host (`keyword_lookup`). It is a call of the attach `http_request`
 * makes, with every check of that path, for the calling agent's own chat; nothing of the request
 * comes from the model. As a read: the request asks for data, and the tool's own approval (a
 * decided keyword card) stands in for the write question.
 *
 * Only a credential the engine attached counts: `{ ok: true }` names the header it filled. A
 * refusal carries the engine's text; `refusal: null` means nothing was attached (no profile on the
 * host, or a credential shape the engine leaves to the model, such as `pre_encoded_b64`).
 */
export async function attachToolCredential(
  url: string,
  headers: Record<string, string>,
  toolContext: ToolContext | undefined,
  toolAgent: import('../../types/index.js').IAgent,
): Promise<{ readonly ok: true; readonly slot: string } | { readonly ok: false; readonly refusal: string | null }> {
  const auth = await attachEngineManagedAuth(url, headers, toolContext, toolAgent, false, containerOf(toolAgent));
  if (auth.refusal !== undefined) return { ok: false, refusal: auth.refusal };
  if (auth.slot === undefined) return { ok: false, refusal: null };
  return { ok: true, slot: auth.slot };
}

/**
 * The engine-managed credential attach for a caller with no agent — a bulk run's
 * worker effect (`core/bulk-external.ts`). It is a CALL of the decision
 * `http_request` makes, not a copy: the attach reads only the profile store and the
 * vault, and both are the engine's own objects on either path.
 *
 * Only an attached credential counts. A `refusal`, a `hint` and no profile at all
 * are one answer here — the bulk path has no model header to fall back on, so any
 * of them would send the request without the credential the run was planned with.
 * No text is returned: the caller reports a fixed reason, never a profile's wording. For a
 * refusal of a store's own (self-hosted, a part missing, the control plane), `out.refusal` names
 * its cause, so the run halts on it rather than on a missing credential.
 *
 * Returns the profile whose credential was attached, or null for every other answer. Null and
 * not an object with a flag, so every refusal stays falsy: a caller that tests the result as
 * a boolean keeps refusing exactly what it refused before. The profile is the one
 * {@link AttachedAuth.profile} names, read when its credential was.
 */
export async function attachStoredCredential(
  url: string,
  headers: Record<string, string>,
  /** The request may change something there ({@link isWriteMethod} of its method). */
  write: boolean,
  stores: {
    apiStore: NonNullable<ToolContext['apiStore']>;
    secretStore: NonNullable<import('../../types/index.js').IAgent['secretStore']>;
    /** Who the run is: a profile a mandate wrote reads a released name only for this reader
     *  (`profile-secret-view.ts`). Required, because the agent below is built by hand. */
    principal: import('../../core/request-principal.js').RequestPrincipal;
    mandateEnds: ToolContext['mandateEnds'];
    secretReleases: ToolContext['secretReleases'];
    /** For a request to a Shopify store: without both, it gets no pass and the send refuses it. */
    exactClearance?: ToolContext['exactClearance'] | undefined;
    storeBindingDigest?: ToolContext['storeBindingDigest'] | undefined;
    /** For a request to a Shopify store: where its run is recorded as contained. Without it the
     *  request is refused. */
    containment?: ToolContext['containment'] | undefined;
    /** Where each vault secret may go; without it no secret of a profile's own is attached. */
    vaultNameBindings: ToolContext['vaultNameBindings'];
    /** The process's shell mode; a store gets a pass only in sidecar mode. Defaults to the
     *  process's own object (`shell-isolation.ts`), never to "local". */
    shellIsolation?: ToolContext['shellIsolation'] | undefined;
    /** The instance's network policy. Required: a store refresh this attach starts goes out under
     *  it, and an attach built by hand without it would send that refresh unchecked. */
    hostPolicy: Pick<ToolContext, 'networkPolicy' | 'allowedHosts' | 'allowedWildcards' | 'enforceHttps'>;
  },
  /** The bulk run this request is for. The agent below is built by hand and has no thread, so
   *  the run is the container a request to a store is contained under (`core/containment.ts`). */
  container: { bulkRunId: string },
  /** Receives the store pass minted for this request, which the caller hands to its send; on a
   *  refusal, either why only connecting again helps (`reconnect`) or the cause a store refused it
   *  for ({@link storeAttachRefusal}), never both. */
  out?: { pass?: StorePass | undefined; renew?: (() => Promise<StoreRefreshOutcome>) | undefined; reconnect?: 'ended' | 'client-misnamed' | undefined; refusal?: StoreAttachRefusal | undefined } | undefined,
): Promise<ApiProfile | null> {
  const auth = await attachEngineManagedAuth(
    url,
    headers,
    {
      apiStore: stores.apiStore, mandateEnds: stores.mandateEnds, secretReleases: stores.secretReleases,
      exactClearance: stores.exactClearance ?? null, storeBindingDigest: stores.storeBindingDigest ?? null,
      containment: stores.containment ?? null,
      vaultNameBindings: stores.vaultNameBindings,
      shellIsolation: stores.shellIsolation ?? shellIsolation(),
      networkPolicy: stores.hostPolicy.networkPolicy, allowedHosts: stores.hostPolicy.allowedHosts,
      allowedWildcards: stores.hostPolicy.allowedWildcards, enforceHttps: stores.hostPolicy.enforceHttps,
      // A bulk run is not a chat: nothing of a thread is written for it.
      threadStore: null,
    } as Pick<ToolContext, 'apiStore' | 'mandateEnds' | 'secretReleases' | 'exactClearance' | 'storeBindingDigest' | 'containment' | 'threadStore' | 'vaultNameBindings' | 'shellIsolation' | 'networkPolicy' | 'allowedHosts' | 'allowedWildcards' | 'enforceHttps'> as ToolContext,
    { secretStore: stores.secretStore, principal: stores.principal } as Pick<import('../../types/index.js').IAgent, 'secretStore' | 'principal'> as import('../../types/index.js').IAgent,
    write,
    { bulkRunId: container.bulkRunId },
  );
  if (out !== undefined && auth.refusal === undefined) {
    out.pass = auth.pass;
    out.renew = auth.renew;
  }
  if (out !== undefined && auth.refusal !== undefined) {
    out.reconnect = auth.reconnect;
    // A store's own cause only where connecting again is not what helps.
    if (auth.reconnect === undefined) out.refusal = storeAttachRefusal(auth.refusal) ?? undefined;
  }
  return auth.slot !== undefined && auth.refusal === undefined ? auth.profile ?? null : null;
}

/**
 * The credential attach for a read the engine sends itself on behalf of a chat, such as a page of
 * a store's catalog: the same call of the decision `http_request` makes for that chat, with the
 * chat's own tool context and agent (its principal, its vault view, its thread store), contained
 * under the chat ({@link containerOf}). A request to a store contains the chat on its first read,
 * with every check of the store pass. Only a read: for a write method ({@link isWriteMethod})
 * nothing is attached and the answer is null.
 *
 * Returns the profile whose credential was attached, or null for every other answer, with `out`
 * filled as {@link attachStoredCredential} fills it, and `out.scopes` set when the refusal is the
 * one for a connection whose scopes a chat may not read through ({@link AttachedAuth.scopes}).
 */
export async function attachChatReadCredential(
  url: string,
  headers: Record<string, string>,
  method: string,
  toolContext: ToolContext,
  chat: import('../../types/index.js').IAgent,
  out?: { pass?: StorePass | undefined; renew?: (() => Promise<StoreRefreshOutcome>) | undefined; reconnect?: 'ended' | 'client-misnamed' | undefined; refusal?: StoreAttachRefusal | undefined; scopes?: { readonly granted: unknown } | undefined } | undefined,
): Promise<ApiProfile | null> {
  if (isWriteMethod(method)) return null;
  const auth = await attachEngineManagedAuth(url, headers, toolContext, chat, false, containerOf(chat));
  if (out !== undefined && auth.refusal === undefined) {
    out.pass = auth.pass;
    out.renew = auth.renew;
  }
  if (out !== undefined && auth.refusal !== undefined) {
    out.reconnect = auth.reconnect;
    if (auth.reconnect === undefined) out.refusal = storeAttachRefusal(auth.refusal) ?? undefined;
    out.scopes = auth.scopes;
  }
  return auth.slot !== undefined && auth.refusal === undefined ? auth.profile ?? null : null;
}
