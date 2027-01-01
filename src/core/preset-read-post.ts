import { OAUTH_PRESETS } from './oauth-presets.js';
import { bodyOverrideUnread, effectiveWriteMethod, normalizeWritePath, writeMethodsNamed, type HeaderShowing } from './outbound-write.js';
import { repairStrayCloseTag } from '../tools/builtin/model-json-body.js';

/**
 * What a connected write may send unshown, and the one kind of `POST` that is a read: a provider's
 * search (`presetReadPost`). In a module of its own so the http tool, the permission guard and the
 * refusal notes read the same answer.
 */

/** A request as the http tool takes it, as far as {@link presetReadPost} reads it. */
export interface SearchPostInput {
  readonly url: string;
  readonly method?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: string | undefined;
}

/** A query pair a connected write may carry, and the question shows: `key=value`, nothing to decode. */
export const PLAIN_QUERY_PAIR = /^[A-Za-z0-9_]{1,40}(=[A-Za-z0-9_]{0,40})?$/;

/**
 * The headers a write to a connected account may set, and the values each may have. A fixed
 * list and not a media-type pattern: a subtype or a charset is free text, and free text is room
 * for a value the question does not show. The write question of any other write leaves the same
 * values out (`headerShowing`).
 */
export const UNSHOWN_HEADER_VALUES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  // JSON only: a form body is shown decoded (`name=%41` and `name=A` look the same in the
  // question and differ on the wire), and the providers connected so far speak JSON.
  ['content-type', new Set(['application/json', 'application/json; charset=utf-8'])],
  ['accept', new Set(['application/json', '*/*'])],
]);

/** Headers the transport sets itself from the body, whatever the request wrote (`headersWithLength`). */
const TRANSPORT_SET_HEADERS: ReadonlySet<string> = new Set(['content-length', 'transfer-encoding']);

/**
 * What the write question does with a header the request sends. Left out: the header the engine
 * attached the profile's credential in (`slot`), it is the profile's; and a header the transport
 * replaces. Keyed but not shown: `content-type`/`accept` with a value from the list, trimmed of
 * ASCII spaces only (a no-break space is sent as written, so it is no listed value).
 */
export function headerShowing(name: string, value: string, slot: string | undefined): HeaderShowing {
  if (name === slot || TRANSPORT_SET_HEADERS.has(name)) return 'omit';
  return UNSHOWN_HEADER_VALUES.get(name)?.has(value.replace(/^[ \t]+|[ \t]+$/g, '').toLowerCase().replace(/[ \t]*;[ \t]*/g, '; ')) ? 'key' : 'show';
}

/**
 * A request's headers as {@link presetReadPost} may read them outside the http tool: as written,
 * and only when every value is text. The tool sends the values as they are, and a value that is not
 * text makes the search no read there; turned into text here, the same request would read as a
 * search. Without text values no headers, so the request lacks its content type and is no read.
 */
export function searchPostHeaders(headers: unknown): Readonly<Record<string, string>> | undefined {
  if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) return undefined;
  const entries = Object.entries(headers as Record<string, unknown>);
  if (!entries.every(([, value]) => typeof value === 'string')) return undefined;
  return Object.fromEntries(entries) as Record<string, string>;
}

/** The headers a store read may set itself: its media type and what it accepts. */
export const STORE_READ_HEADERS = new Set(['content-type', 'accept']);

/**
 * Whether a request is a provider's search sent as a `POST` (`OAuthPreset.readPosts`): it changes
 * nothing, so it is a read, for the owner and a person with access alike. Every condition must
 * hold, and anything that throws is no read:
 *  - https on one of the provider's API hosts exactly, no port, no credentials, no fragment;
 *  - the path is one the provider lists, exactly as `normalizeWritePath` gives it: no escape, no
 *    other letter case, no other segment;
 *  - the query, if any, is plain `key=value` pairs, as a connected account's write allows;
 *  - the method is `POST` as written, and no override names another (header, query, body);
 *  - the body is a JSON text sent as written, with `content-type` `application/json` and at most
 *    `accept` beside it, from the values a connected account's write may set unshown.
 * The path alone makes nothing a read: a GET or HEAD there is what it is anyway.
 */
export function presetReadPost(input: SearchPostInput): boolean {
  try {
    if (input.method !== 'POST' || typeof input.body !== 'string') return false;
    const url = new URL(input.url);
    if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '' || url.hash !== '') return false;
    const preset = OAUTH_PRESETS.ids().map((id) => OAUTH_PRESETS.get(id)).find((p) => p?.readPosts !== undefined && p.apiHosts.includes(url.hostname));
    if (preset === undefined || url.pathname.includes('%')) return false;
    const { path, ambiguous } = normalizeWritePath(url.pathname);
    if (ambiguous || path !== url.pathname || !(preset.readPosts ?? []).includes(path)) return false;
    if (!url.search.slice(1).split('&').every((pair) => pair === '' || PLAIN_QUERY_PAIR.test(pair))) return false;
    const headers = input.headers ?? {};
    const names = Object.keys(headers).map((name) => name.trim().toLowerCase());
    if (new Set(names).size !== names.length || !names.includes('content-type')) return false;
    for (const [name, value] of Object.entries(headers)) {
      if (headerShowing(name.trim().toLowerCase(), value, undefined) !== 'key' || !STORE_READ_HEADERS.has(name.trim().toLowerCase())) return false;
    }
    if (repairStrayCloseTag(input.body, headers) !== null) return false;
    JSON.parse(input.body);
    const named = writeMethodsNamed('POST', headers, input.url, input.body);
    if (effectiveWriteMethod('POST', headers, input.url, input.body) !== 'POST' || named.length !== 1 || named[0] !== 'POST') return false;
    return !bodyOverrideUnread('POST', headers, input.url, input.body);
  } catch {
    return false;
  }
}
