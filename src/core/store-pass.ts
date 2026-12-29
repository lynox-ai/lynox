/**
 * The one exception to the Shopify refusal (`shopify-host.ts`): a store pass.
 *
 * Every request to a Shopify store host is refused, by `fetchPinned`, unless the call that
 * sends it carries a pass the engine minted for exactly that request. A pass names one
 * origin, one credential header and a keyed digest of that header's value. It is minted
 * only after the connection behind it was verified (`storePassFor`), and `fetchPinned`
 * checks it on every hop, against the URL as it is finally sent:
 *
 *  - it is a pass this process minted (an object of the same shape is not);
 *  - the hop goes over https to the pass's origin, compared the way DNS reads the host;
 *  - the path is under `/admin/` and carries no `%` and no `;`: an encoded `/`, `\` or `.`,
 *    a double encoding (`%252e`) or a matrix segment (`/admin/..;/apps/`) is something a server
 *    in front of the store could route to another path;
 *  - for a credential pass, the path has the shape of an Admin API call
 *    ({@link credentialPathRefusal}) and stays out of the store's OAuth endpoints;
 *  - for a credential pass, the request names no access token: not in a path segment, not in
 *    the query, not in the body, which is JSON sent as it is ({@link accessTokenReading});
 *  - no header re-targets the request (`Host`, `X-Original-URL`, `X-Forwarded-*`, …), on a
 *    read as on a write;
 *  - exactly one header of the credential set is sent, it is the pass's header, and its
 *    value digests to the pass's digest.
 *
 * So what reaches the store is what was verified: a value written into the slot after the
 * pass was minted, a second credential header, a redirect to another path of the same store,
 * or another store all fail at the send.
 *
 * The token exchange is the other kind (`kind: 'exchange'`, PRD Appendix B4). It sends no
 * credential header: client id, secret and code are in the body. Its pass names the origin and
 * an HMAC of the exact body bytes, and reaches one request: a POST to the store's token
 * endpoint, with no query, no credential header and no header that re-targets it, whose body
 * digests to the pass's digest. It is spent by that request: a redirect keeps method and body on
 * a 307 or 308, so a second request under the same pass is refused, whatever its path.
 *
 * The digest is an HMAC under a key that lives only in this process: a pass carries no
 * token, and its digest is worth nothing outside the boot that made it.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isShopifyAdminHost, normalizeHostForMatch } from './shopify-host.js';
import { isRetargetingHeaderName, readsAsContentEncoding, readsAsContentType } from './outbound-write.js';

/** Headers that carry a credential, any of which a pass must account for. */
export const STORE_CREDENTIAL_HEADERS: ReadonlySet<string> = new Set([
  'authorization', 'cookie', 'proxy-authorization',
  'x-api-key', 'x-auth-token', 'x-csrf-token',
  'x-shopify-access-token', 'x-shopify-storefront-access-token', 'shopify-storefront-private-token',
]);

/** The only path a pass reaches on its store: the Admin API. */
export const STORE_PASS_PATH_PREFIX = '/admin/';

/** The token endpoint: the one path an exchange pass reaches. */
export const STORE_EXCHANGE_PATH = '/admin/oauth/access_token';

/** The one path under `/admin/oauth/` a credential pass reaches: the read of the token's own scopes. */
export const STORE_SCOPES_PATH = '/admin/oauth/access_scopes.json';

/**
 * Why a credential pass may not reach `path`, or `null` when it may. An allowlist of the path's
 * shape, not a refusal of one prefix: non-empty segments of lowercase letters, digits, `_`, `-`
 * and `.` under `/admin/`, none of which starts with `oauth`, or exactly {@link STORE_SCOPES_PATH}.
 *
 * A refusal of `/admin/oauth/` alone did not hold: `/admin//oauth/access_token` keeps both
 * slashes in `URL.pathname`, and `/admin/OAuth/…` passes a case-sensitive compare. Here a repeated
 * slash and a capital are refused rather than folded, so how the store reads them does not
 * matter. Admin API paths are lowercase; a segment starting with `oauth` is refused anywhere, so
 * neither a versioned spelling nor `oauth.json` reaches the token endpoint.
 */
export function credentialPathRefusal(path: string): string | null {
  if (path === STORE_SCOPES_PATH) return null;
  if (!/^\/admin(?:\/[a-z0-9_.-]+)+$/.test(path)) return 'the request is not for the Admin API';
  if (path.split('/').some((segment) => segment.startsWith('oauth'))) return 'a store pass does not reach the store\'s OAuth endpoints';
  if (path.split('/').some((segment) => segment.includes('access_token'))) return ACCESS_TOKEN_REFUSAL + TELL_NO_TOKENS;
  return null;
}

const ACCESS_TOKEN_REFUSAL = 'a store pass does not reach the store\'s access tokens';
/** What the model is told to do after a refusal of the path or the address: stop and say so (ux U-086). */
const TELL_NO_TOKENS = '; tell the user that lynox does not create or read access tokens through the connected store';
/** The token word in a body: named, so a text that only contains it can be found and changed (ux U-086). */
const BODY_TOKEN_REFUSAL = 'the body names an access token: ' + ACCESS_TOKEN_REFUSAL
  + '. Stop here and tell the user that lynox does not create or read the store\'s access tokens through the connected store, and that a request whose text names one is refused as well';
const PERSISTED_ADDRESS_REFUSAL = 'the address asks for a persisted query';
const PERSISTED_BODY_REFUSAL = 'the body asks for a persisted query';
const ENCODED_REFUSAL = 'the body is sent encoded (Content-Encoding)';
const CONTENT_TYPE_REFUSAL = 'a request under a store pass sends one Content-Type, application/json';
const CONTENT_TYPE_SPELLING_REFUSAL = 'a request under a store pass sends its Content-Type under that exact name, Content-Type, and no other spelling of it';
const NOT_JSON_REFUSAL = 'a request under a store pass sends its body as JSON';
/**
 * A text this check cannot read to its end ({@link readLayers}): it says what it cannot read, not
 * that a token was named, so a model is not told of a token that may not be there.
 */
const UNREADABLE_ADDRESS_REFUSAL = 'the address holds escapes this check cannot read to their end (nested too many layers deep, or a block string with a backslash in it)';
const UNREADABLE_BODY_REFUSAL = 'the body holds escapes this check cannot read to their end (nested too many layers deep, or a block string with a backslash in it)';

/**
 * The refusals of the form a request is sent in, not of what it asks for (ux U-086). A request
 * sent again in the one form these checks read goes through every check again, the access-token
 * ones included, so telling the model how to send it opens nothing.
 */
const FORMAT_REFUSALS: ReadonlySet<string> = new Set([
  PERSISTED_ADDRESS_REFUSAL, PERSISTED_BODY_REFUSAL, ENCODED_REFUSAL, CONTENT_TYPE_REFUSAL,
  CONTENT_TYPE_SPELLING_REFUSAL, NOT_JSON_REFUSAL,
]);

/**
 * The refusals of a text this check cannot read to its end ({@link readLayers}). Sent again with
 * the text written out, a request goes through every check again, the access-token ones included,
 * so telling the model how to send it opens nothing (U-709).
 */
const UNREADABLE_REFUSALS: ReadonlySet<string> = new Set([UNREADABLE_ADDRESS_REFUSAL, UNREADABLE_BODY_REFUSAL]);

/**
 * The sentence `fetchPinned` puts after a store refusal: how to send it again for a refusal of its
 * form or of a text it cannot read, and not to try another way for every other one.
 */
export function storeRefusalNext(refusal: string): string {
  if (FORMAT_REFUSALS.has(refusal)) {
    return 'Send it again as JSON text with exactly one Content-Type: application/json header, no Content-Encoding, and the full query text instead of a persisted query.';
  }
  if (UNREADABLE_REFUSALS.has(refusal)) return 'Send it again with the text written out, without escapes nested in escapes and without block strings.';
  return 'Do not retry it with changed headers or a changed address.';
}
const TOKEN_WORD = /access_?token/i;
const PERSISTED_WORD = /persistedquery/i;
/**
 * One escape of JSON or of a GraphQL string literal: both know the same ones (`\\`, `\"`, `\/`,
 * `\b`, `\f`, `\n`, `\r`, `\t`, `\uXXXX`), and GraphQL adds `\u{X…}` with any number of digits.
 * Matched left to right without overlap, as the decoders read them, so an escaped backslash is
 * taken as a pair before the escape after it: `\\\u0075` is a backslash and a `u`, not one escape.
 * The last branch takes a backslash before any other character, for the lenient reading.
 */
const ESCAPE = /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|(["\\/bfnrt])|([\s\S]))/g;
const SIMPLE_ESCAPES: Readonly<Record<string, string>> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

/**
 * `text` with every escape resolved once, as one decoder (JSON, or a GraphQL string) reads it. The
 * strict reading leaves a backslash before a character that starts no escape as it stands; the
 * lenient one drops it and keeps the character, as a decoder may that does not refuse it.
 */
function decodeOnce(text: string, lenient: boolean): string {
  return text.replace(ESCAPE, (whole, braced: string | undefined, plain: string | undefined, simple: string | undefined, other: string | undefined) => {
    if (other !== undefined) return lenient ? other : whole;
    if (simple !== undefined) return SIMPLE_ESCAPES[simple] ?? simple;
    const code = Number.parseInt(braced ?? plain ?? '', 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : '\uFFFD';
  });
}

/** How many times a text is decoded before it counts as unreadable. */
const DECODE_LAYERS = 16;

/**
 * Where a later strict decoding can still make a letter: a run of backslashes before a `u` and a
 * hex digit, a brace or another backslash. No other escape makes one; a `u` without a backslash
 * run before it can get one only from an escape that is already such a run (`\\u005cu`), and the
 * character after the `u` can change only through an escape. Without it the layers ahead hold no
 * new word, so a long run of plain backslashes, or a path like `C:\\users`, is read in one layer,
 * not in one layer per halving. The run is matched from its start only, so a long one costs one pass.
 */
const LETTER_MAKER = /(?<!\\)\\+u[0-9a-fA-F{\\]/;
/**
 * The same for the lenient reading, which also joins the letters on both sides of a dropped
 * backslash: a run of backslashes before a letter or an underscore. A run before anything else
 * leaves a character that is in no word between them.
 */
const LENIENT_LETTER_MAKER = /(?<!\\)\\+[A-Za-z_]/;

/** What the layers of a text show: a word they name, a text that cannot be read to its end, or neither. */
export type LayerReading = 'names' | 'unreadable' | 'clear';

/** One reading of `text`, strict or lenient, layer by layer ({@link readLayers}). */
function readChain(text: string, word: RegExp, lenient: boolean): LayerReading {
  const maker = lenient ? LENIENT_LETTER_MAKER : LETTER_MAKER;
  let layer = text;
  let unreadable = false;
  for (let depth = 0; depth <= DECODE_LAYERS; depth++) {
    if (word.test(layer)) return 'names';
    if (layer.includes('"""') && layer.includes('\\')) unreadable = true;
    if (!maker.test(layer)) return unreadable ? 'unreadable' : 'clear';
    const next = decodeOnce(layer, lenient);
    if (next === layer) return unreadable ? 'unreadable' : 'clear';
    layer = next;
  }
  return 'unreadable';
}

/**
 * Whether `text` names `word` in any of its layers: as sent, then decoded again and again as the
 * store's decoders do (JSON first, then a GraphQL string literal a document is passed on in, then
 * any literal inside that), until no decoding can make a letter or nothing changes. It is read
 * twice: strictly, and leniently, as a decoder would read it that drops a backslash before a
 * character that starts no escape. A word in either reading counts. A text is unreadable when its
 * layers do not settle within {@link DECODE_LAYERS}, or when a layer holds a block string (`"""`)
 * and a backslash: the store does not decode inside a block string, so its layers could differ
 * from the ones read here.
 */
function readLayers(text: string, word: RegExp): LayerReading {
  const strict = readChain(text, word, false);
  if (strict === 'names') return 'names';
  const lenient = readChain(text, word, true);
  if (lenient === 'names') return 'names';
  return strict === 'unreadable' || lenient === 'unreadable' ? 'unreadable' : 'clear';
}

/**
 * What a text shows of an access token (`accessToken`, `access_token`, any case) in its layers
 * ({@link readLayers}). A GraphQL field name has no escapes, and an alias or a fragment carries it
 * as written, so a document that selects a token field names it here. The response is not read:
 * a token the store returns under another name is not seen.
 */
function accessTokenReading(text: string): LayerReading {
  return readLayers(text, TOKEN_WORD);
}

/** What a text shows of a persisted query in its layers: a document the store runs without its being sent. */
function persistedReading(text: string): LayerReading {
  return readLayers(text, PERSISTED_WORD);
}

/**
 * The Admin API mutations that write or remove a translation or a market localization: the known
 * writers under the `write_translations` scope (shopify.dev, API 2026-10: translationsRegister,
 * translationsRemove, marketLocalizationsRegister, marketLocalizationsRemove), and any longer name
 * that starts with one of them. Matched anywhere, also inside a longer word: a name the store does
 * not know only makes the request fail there, while a boundary could be dodged by an escape in
 * front of the name (`\n` in a string literal is no letter to JSON but is one before the name here).
 */
const TRANSLATION_WRITE_WORD = /(?:translations|marketLocalizations)(?:Register|Remove)/i;

/**
 * What a GraphQL request body to a store shows of a translation writer
 * ({@link TRANSLATION_WRITE_WORD}) in its layers ({@link readLayers}), keys and variables
 * included. A mutation passed on as a string (`bulkOperationRunMutation(mutation: "…")`) is a
 * layer of its own.
 */
export function translationWriteReading(body: string): LayerReading {
  return readLayers(body, TRANSLATION_WRITE_WORD);
}

/**
 * Every Admin API field that creates, changes, deletes or reads a webhook subscription
 * (`webhookSubscriptionCreate`, `…Update`, `…Delete`, `eventBridgeWebhookSubscriptionCreate`,
 * `pubSubWebhookSubscriptionCreate`, `webhookSubscriptions`, `webhookSubscriptionsCount`): all of
 * them name it. Matched anywhere, as {@link TRANSLATION_WRITE_WORD} is.
 */
const WEBHOOK_SUBSCRIPTION_WORD = /webhookSubscription/i;

/**
 * What a request body to a store shows of a webhook subscription field in its layers
 * ({@link readLayers}). A subscription decides where the store sends its events, and its address
 * carries a trigger's route token, so only the instance's own grant sends one
 * (`withShopifyWebhookSubscription`), never an agent's request.
 */
export function webhookSubscriptionReading(body: string): LayerReading {
  return readLayers(body, WEBHOOK_SUBSCRIPTION_WORD);
}

/** How often an address is percent-decoded before it counts as one that does not settle. */
const WEBHOOK_URL_DECODE_LAYERS = 8;

/**
 * Whether a request to a Shopify store names a webhook: in its address or in its body's layers
 * ({@link webhookSubscriptionReading}). The address is read as the transport sends it (`new URL`'s
 * form), then percent-decoded again and again until it settles, as a path or a query a server
 * decodes; a tab or a line break the parser or a server drops is dropped from each layer before
 * it is read. A store address that cannot be decoded, or that has not settled after
 * {@link WEBHOOK_URL_DECODE_LAYERS} passes, counts as naming one; one that cannot be parsed is
 * not a store address. Used by the agent's request
 * (`http.ts`) and by every bulk request (`bulk-external.ts`).
 */
export function namesShopifyWebhook(url: string, body: unknown): boolean {
  let parsed: URL;
  // An address that cannot be parsed is not sent: the request is refused further on as an
  // invalid address, so it is not told that it names a webhook.
  try { parsed = new URL(url); } catch { return false; }
  if (!isShopifyAdminHost(parsed.hostname)) return false;
  let layer = parsed.href;
  let settled = false;
  for (let i = 0; i < WEBHOOK_URL_DECODE_LAYERS; i++) {
    const read = layer.replace(/[\t\r\n]/g, '');
    if (/webhook/i.test(read)) return true;
    let next: string;
    try { next = decodeURIComponent(read); } catch { return true; }
    if (next === read) { settled = true; break; }
    layer = next;
  }
  if (!settled) return true;
  if (body === undefined || body === null) return false;
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  // A body whose layers cannot be read to their end is left to the caller's own checks, which
  // refuse such a write to the store; a subscription's address is in the path or the body.
  return webhookSubscriptionReading(text) === 'names';
}

/** The `Content-Type` values a credential request may send, as `http.ts` lets a connected write send them. */
const JSON_CONTENT_TYPES: ReadonlySet<string> = new Set(['application/json', 'application/json; charset=utf-8']);

/** The `Content-Type` values `headers` sends, any spelling of the name a server may read as it. */
function contentTypesOf(headers: Record<string, string>): string[] {
  return Object.entries(headers).filter(([name]) => readsAsContentType(name)).map(([, value]) => value);
}

/** `value` without ASCII spaces and tabs at its ends: a no-break space is sent as written, as in `http.ts`. */
const asciiTrim = (value: string): string => value.replace(/^[ \t]+|[ \t]+$/g, '');

/**
 * Why a credential request's query or headers may not go out, or `null`. The query is read as
 * the store decodes it, names and values. The body check reads the body as JSON in UTF-8, so a
 * body sent compressed, or labelled as anything other than one of {@link JSON_CONTENT_TYPES}, is
 * refused: a form type would let the store read the same bytes as a query, and a charset as other
 * text. A body with no `Content-Type` is refused as well ({@link storePassBodyRefusal}): a server
 * may read a POST without one as a form (Rack does).
 */
function credentialRequestRefusal(url: URL, headers: Record<string, string>): string | null {
  if (url.search !== '') {
    const pieces = [...url.searchParams].flat();
    const tokens = pieces.map(accessTokenReading);
    if (tokens.includes('names')) return 'the address names an access token: ' + ACCESS_TOKEN_REFUSAL + TELL_NO_TOKENS;
    const persisted = pieces.map(persistedReading);
    if (persisted.includes('names')) return PERSISTED_ADDRESS_REFUSAL;
    if (tokens.includes('unreadable') || persisted.includes('unreadable')) return UNREADABLE_ADDRESS_REFUSAL;
  }
  for (const [name, value] of Object.entries(headers)) {
    if (readsAsContentEncoding(name) && value.trim().toLowerCase() !== 'identity') return ENCODED_REFUSAL;
    // A name a proxy or a CGI bridge may map onto Content-Type, spelled otherwise: the store may
    // read it, or a request with no Content-Type at all, which Rack reads as a form.
    if (readsAsContentType(name) && name.trim().toLowerCase() !== 'content-type') return CONTENT_TYPE_SPELLING_REFUSAL;
  }
  const types = contentTypesOf(headers);
  // Two of them are refused with a body ({@link storePassBodyRefusal}); without one they say nothing.
  if (types.some((type) => !JSON_CONTENT_TYPES.has(asciiTrim(type).toLowerCase()))) {
    return CONTENT_TYPE_REFUSAL;
  }
  return null;
}

const DIGEST_KEY = randomBytes(32);
const minted = new WeakSet<object>();
/** Exchange passes that have sent their request. */
const spent = new WeakSet<object>();

/** A pass for a request that carries the bound token. Only {@link mintStorePass} makes one that counts. */
export interface CredentialStorePass {
  readonly kind: 'credential';
  /** `https://<host>[:port]`, the host as DNS reads it. */
  readonly origin: string;
  /** The credential header, lowercased. */
  readonly headerName: string;
  /** HMAC of the header's value under this process's key. */
  readonly digest: string;
}

/** A pass for the token exchange. Only {@link mintStoreExchangePass} makes one that counts. */
export interface ExchangeStorePass {
  readonly kind: 'exchange';
  /** `https://<host>[:port]`, the host as DNS reads it. */
  readonly origin: string;
  /** HMAC of the body under this process's key. */
  readonly bodyDigest: string;
}

/** A pass. Its fields are readable; only the mint functions make one that counts. */
export type StorePass = CredentialStorePass | ExchangeStorePass;

function digestOf(value: string | Buffer): Buffer {
  const h = createHmac('sha256', DIGEST_KEY);
  return (typeof value === 'string' ? h.update(value, 'utf8') : h.update(value)).digest();
}

function sameDigest(sent: Buffer, hex: string): boolean {
  const expected = Buffer.from(hex, 'hex');
  return sent.length === expected.length && timingSafeEqual(sent, expected);
}

/** `https://<normalized host>[:port]` of a URL, or `null` when it is not https. */
export function storeOriginOf(url: URL): string | null {
  if (url.protocol !== 'https:') return null;
  const host = normalizeHostForMatch(url.hostname);
  return `https://${host}${url.port ? `:${url.port}` : ''}`;
}

/**
 * Mint a pass for one request. Called by `storePassFor` alone, once the connection behind
 * `value` is verified; a source guard holds every other caller out.
 */
export function mintStorePass(origin: string, headerName: string, value: string): CredentialStorePass {
  const pass: CredentialStorePass = Object.freeze({
    kind: 'credential',
    origin,
    headerName: headerName.toLowerCase(),
    digest: digestOf(value).toString('hex'),
  });
  minted.add(pass);
  return pass;
}

/**
 * Mint a pass for one token exchange, over the body it will send. Called by
 * `storeExchangePassFor` alone, in the connect callback; a source guard holds every other
 * caller out.
 */
export function mintStoreExchangePass(origin: string, body: string): ExchangeStorePass {
  const pass: ExchangeStorePass = Object.freeze({ kind: 'exchange', origin, bodyDigest: digestOf(body).toString('hex') });
  minted.add(pass);
  return pass;
}

/**
 * Mint a pass for one token refresh, over the body it will send. The same kind as the connect
 * callback's exchange pass, and checked the same way at the send; minted on its own path so the
 * source guard can hold each to its one caller: `storeRefreshPassFor` alone, which builds the body
 * from the vault and mints only for a connection whose binding still holds.
 */
export function mintStoreRefreshPass(origin: string, body: string): ExchangeStorePass {
  const pass: ExchangeStorePass = Object.freeze({ kind: 'exchange', origin, bodyDigest: digestOf(body).toString('hex') });
  minted.add(pass);
  return pass;
}

/** Whether `value` is a pass this process minted. */
export function isStorePass(value: unknown): value is StorePass {
  return typeof value === 'object' && value !== null && minted.has(value);
}

/**
 * Why a hop to a store host may not go out under `pass`, or `null` when it may. `url` is
 * the hop's final URL; `headers` and `method` are what it sends. The body of an exchange is
 * checked after it is materialised, by {@link storePassBodyRefusal}.
 */
export function storePassRefusal(url: URL, headers: Record<string, string>, pass: unknown, method = 'GET'): string | null {
  if (!isStorePass(pass)) return 'no store pass for this request';
  const origin = storeOriginOf(url);
  if (origin === null || origin !== pass.origin) return 'the request does not go to the verified store';
  const path = url.pathname;
  if (pass.kind === 'exchange') {
    // `search` is empty for a bare `?` too, which is still sent: the serialised URL decides.
    if (path !== STORE_EXCHANGE_PATH || url.href.includes('?')) return 'an exchange pass reaches only the store\'s token endpoint';
    if (method.toUpperCase() !== 'POST') return 'an exchange pass sends only the token exchange';
  } else {
    if (!path.startsWith(STORE_PASS_PATH_PREFIX)) return 'the request is not for the Admin API';
    const refused = credentialPathRefusal(path) ?? credentialRequestRefusal(url, headers);
    if (refused !== null) return refused;
  }
  if (path.includes('%') || path.includes(';')) return 'the path carries an encoded character or a matrix segment';
  // `Host` is one of them: `fetchPinned` sets it itself, after this check.
  const retarget = Object.keys(headers).find(isRetargetingHeaderName);
  if (retarget !== undefined) return 'the request carries a header that re-targets it';
  const credentials = Object.entries(headers).filter(([name]) => STORE_CREDENTIAL_HEADERS.has(name.toLowerCase()));
  if (pass.kind === 'exchange') {
    return credentials.length === 0 ? null : 'the token exchange may carry no credential header';
  }
  if (credentials.length !== 1) return 'the request must carry exactly the verified credential';
  const [[name, value]] = credentials as [[string, string]];
  if (name.toLowerCase() !== pass.headerName) return 'the request must carry exactly the verified credential';
  if (!sameDigest(digestOf(value), pass.digest)) return 'the credential sent is not the one that was verified';
  return null;
}

/**
 * Why the body of a hop may not go out under `pass`, or `null` when it may. `body` is what the
 * hop sends, as bytes. An exchange pass is spent here, by the first request that passes. A
 * credential request's body is JSON, and its text, escapes resolved, names no access token and
 * asks for no persisted query. JSON's escapes are the ones resolved, so its keys and strings are
 * read as decoded. A credential body goes with exactly one `Content-Type`, a JSON one
 * ({@link storePassRefusal} refuses any other); `headers` are the hop's.
 */
export function storePassBodyRefusal(pass: StorePass, body: Buffer | undefined, headers: Record<string, string>): string | null {
  if (pass.kind !== 'exchange') {
    if (body === undefined || body.length === 0) return null;
    if (contentTypesOf(headers).length !== 1) return CONTENT_TYPE_REFUSAL;
    const text = body.toString('utf8');
    try {
      JSON.parse(text);
    } catch {
      return NOT_JSON_REFUSAL;
    }
    const token = accessTokenReading(text);
    if (token === 'names') return BODY_TOKEN_REFUSAL;
    const persisted = persistedReading(text);
    if (persisted === 'names') return PERSISTED_BODY_REFUSAL;
    if (token === 'unreadable' || persisted === 'unreadable') return UNREADABLE_BODY_REFUSAL;
    return null;
  }
  if (spent.has(pass)) return 'an exchange pass sends one request, and it has sent it';
  if (body === undefined || !sameDigest(digestOf(body), pass.bodyDigest)) return 'the body sent is not the token exchange that was verified';
  spent.add(pass);
  return null;
}
