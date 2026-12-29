/**
 * External targets of a bulk run (`http:<host>`, PRD bulk-changes-reversible §4, build
 * plan B): each target is one JSON resource on one host, read with GET and — once a
 * human approved the run — written with PATCH.
 *
 * What makes an external target comparable at all is the field set F: the top-level
 * keys of the target's planned after-state. The run writes exactly F, so it compares
 * and restores exactly F. F is DERIVED from the after-state, never an input a source
 * could set: a larger F only turns more targets into conflicts, a smaller one also
 * writes less.
 *
 * Reading is `externalClient`; writing is `externalWriter`, the target writer of an
 * approved run. Every request passes the run's contract with its real method, and none
 * follows a redirect. There is no DELETE. The write verb is the run's own, fixed in its
 * contract at plan time: PATCH, PUT, or POST to the resource's URL (an edit of an
 * existing target, as bexio does it — never a create). Whether a provider keeps the
 * fields a write does not send is documented by none of them; that is what the one-target
 * probe before a wider approval is for (`BulkLedger.confirmProbe`).
 */
import type { StoreRefreshOutcome } from './store-token-refresh.js';
import { BULK_SENT_HEADERS, effectiveWriteMethod, gateReading, isGraphqlEndpoint, isOutboundEffectFieldWrite, isOutboundEffectWrite, isReadMethod, normalizeWritePath, outboundEffectField } from './outbound-write.js';
import { shopifyReadRequest, shopifyWriteDetail, shopifyWriteRequest, type ShopifyGraphqlWrite, type ShopifyRead } from './shopify-graphql.js';
import { TARGET_MAX, httpTarget } from './audit-log.js';
import { isMeasuredWriteForm } from './bulk-write-forms.js';
import { canonicalHost } from './canonical-host.js';
import { BULK_MAX_TARGET_BYTES, BULK_MAX_TARGETS, BULK_MAX_TOTAL_BYTES, BulkSourceError, type SourceRow } from './bulk-plan.js';
import type { BulkInvalidReason } from './bulk-ledger.js';
import type { CapabilityContract } from '../types/capability-contract.js';
import { contractGrants, isMintedShopifyWrite } from '../tools/permission-guard.js';
import { brandOf, parseStoredContract } from '../tools/contract-proof.js';
import { assertHostPolicy, fetchPinned, StoreRequestRefusedError, type HostPolicyContext } from './network-guard.js';
import { namesShopifyWebhook, type StorePass } from './store-pass.js';
import type { StoreAttachRefusal } from './shopify-host.js';
import { urlScanForms } from './url-scan-forms.js';
import { BulkForbiddenError, BulkRedirectError, BulkSecretError, BulkWriteConflict, BulkWriterHalt, BulkWriterStopped, type TargetWriter } from './bulk-apply.js';
import { isMailProviderTarget } from './bulk-mail-targets.js';
import { mergeConnections, type AttachedConnection } from './bulk-connection.js';
import { BULK_HALT_REASONS, BULK_REQUEST_TIMEOUT_MS } from './bulk-ledger.js';

/** An external after-state: a non-empty JSON object of scalar fields. */
export type ExternalImage = Record<string, string | number | boolean | null>;

/** One external target as planned: a canonical URL and its after-state — or why not. */
export type ExternalPlanned =
  | { key: string; after: ExternalImage }
  | { key: string; invalid: BulkInvalidReason };

/** One GET against a request, answered in a fixed vocabulary — no response text leaves. */
export type ExternalRead =
  /** `bytes`: the body's size, on a GET. */
  | { kind: 'ok'; value: unknown; bytes?: number }
  /** The target does not exist. A PATCH cannot create it, so it is not a `create`. */
  | { kind: 'not_found' }
  | { kind: 'redirect' }
  | { kind: 'too_large' }
  | { kind: 'not_json' }
  /** A 4xx other than 401/403/404/429: the host will not serve this target. `digestNotCurrent`:
   *  a translation register Shopify refused with `INVALID_TRANSLATABLE_CONTENT` alone, its answer
   *  for any digest that is not the text's current one (measured 2026-12-15). */
  | { kind: 'refused'; digestNotCurrent?: true }
  /**
   * A GraphQL write the store refused because the target is no longer what the run read: a value
   * changed since (`STALE_OBJECT`, `INVALID_COMPARE_DIGEST`) or a type that no longer fits its
   * definition (`INVALID_TYPE`). Nothing was written; the target is a conflict.
   */
  | { kind: 'stale' }
  /** A 5xx, a timeout or a network error. */
  | { kind: 'failed' }
  /** 401/403: the host did not accept the credential the engine attached — or, for a 403, did
   *  not let it at this target; the answer does not say which. `status` marks the 403. */
  | { kind: 'unauthorized'; status?: 403 }
  /** A store connection whose token expires has to be connected again (`store-token-refresh.ts`). */
  | { kind: 'reconnect'; why: 'ended' | 'client-misnamed' }
  /**
   * The engine did not attach a credential, or attaching it changed how the request is read
   * (`gateReading`); nothing was sent.
   */
  | { kind: 'no_credential' }
  /** A store refused the request a pass for a cause of its own (self-hosted, a part missing, the
   *  control plane, the run's record); nothing was sent. */
  | { kind: 'store_refused'; reason: StoreAttachRefusal }
  /** The network policy or the address check refused the host; nothing was sent. */
  | { kind: 'blocked' }
  /** The store's pass refused the request as it is formed (`StoreRequestRefusedError`); nothing
   *  was sent. Not `blocked`: the host may be reached, and going on sends the same request again. */
  | { kind: 'store_request_refused' }
  /** The run's contract does not grant this call; nothing was sent. */
  | { kind: 'not_granted' }
  /** The body sets a WooCommerce field no read returns as stored (`shownOnlyFieldOf`); nothing was sent. */
  | { kind: 'shown_form_only' }
  /** The address or the body looked like it carries a secret; nothing was sent. */
  | { kind: 'secret' }
  /** The profile's own rate limit is spent; nothing was sent. `ms`: how long until the limit lets
   *  a request go again, where the limit can tell. */
  | { kind: 'rate_limited'; ms?: number }
  /** 429: wait this long (capped) before the next request to the host. */
  | { kind: 'retry_after'; ms: number }
  /** A read of a run a delegated session planned whose trail row could not be written: not sent. */
  | { kind: 'unrecorded' }
  /** A GraphQL read answered `SHOP_INACTIVE`: the store is closed or frozen. */
  | { kind: 'shop_inactive' }
  /** A GraphQL read answered `MAX_COST_EXCEEDED`: the engine's document costs too much — a defect of the form, not of the target. */
  | { kind: 'form_cost' }
  /** A GraphQL read answered with an error none of the codes above name: its data, if any, is not used.
   *  `nothingRemoved`: a translation removal answered with `translations: null` and no error at all,
   *  Shopify's answer when there was nothing to remove (measured 2026-12-15), but not only then. */
  | { kind: 'graphql_error'; nothingRemoved?: true };

/** Longest a `Retry-After` is honoured for within one tick (plan §6 Q3(c)). */
export const BULK_RETRY_AFTER_CAP_MS = 60_000;
/** How long an external write waits on a spent profile rate limit that cannot say when it frees
 *  up, or frees up later than {@link BULK_RETRY_AFTER_CAP_MS}, before failing the target. */
const PROFILE_LIMIT_WAIT_MS = 1_000;
/** How often a writer's pause reads the owner's stop: the longest a stop waits on a pause. */
export const BULK_PAUSE_STOP_CHECK_MS = 1_000;
/** Added to a profile limit's own refill time, so the request after the wait finds it refilled. */
const PROFILE_REFILL_MARGIN_MS = 50;
/** One request's own deadline; defined with the claim bound derived from it. */
export { BULK_REQUEST_TIMEOUT_MS };

// `canonicalHost` lives in its own module so the containment check can use it without loading
// the bulk machinery; re-exported here for the callers that import it from this module.
export { canonicalHost };

/**
 * A target URL as the run's key, or `null`. HTTPS on exactly `host`, no port, user
 * info, query or fragment; the key is the URL's canonical text, which is what the
 * human sees, what the checksum covers and what is sent. A path holding `*` is
 * refused: the contract pins paths as globs, and `*` there would widen the grant.
 */
export function externalTargetKey(host: string, raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') return null;
  if (url.search !== '' || url.hash !== '' || raw.includes('?') || raw.includes('#')) return null;
  if (canonicalHost(url.hostname) !== host || url.hostname !== host) return null;
  if (url.pathname.includes('*')) return null;
  // A path whose route is not known here (an escape left after one decoding, a control or
  // non-ASCII character, an encoded dot segment) is not planned: a server that decodes once
  // more, or reads a route up to a trailing newline, would write somewhere no table here saw.
  if (normalizeWritePath(url.pathname).ambiguous) return null;
  // After decoding, only unreserved characters, the separator and the sub-delimiters a query
  // value keeps as they are (Graph's `root:/a.xlsx:` and `users('x')`, Google's `:batchUpdate`).
  // A server that hands the path to a query parser (WordPress rewrites it into `rest_route=`)
  // reads `&`, `=`, `+` or `;` as structure, and the route it dispatches is then not the one any
  // table here matched.
  let decoded: string;
  try {
    decoded = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (!/^[A-Za-z0-9._~\-/:@!$'(),]*$/.test(decoded)) return null;
  return url.toString();
}

/**
 * The WooCommerce resources whose REST answer depends on the context it is read in: a product
 * (`wc/v2`, `wc/v3`) and a product review (`wc/v3`). Read in the default `view` context,
 * WooCommerce sends their text as a page shows it (a product's `description`,
 * `short_description` and `purchase_note` through `wpautop` and `do_shortcode`, a review through
 * `wpautop`); in `edit` context as stored. The route is matched after any prefix, so a site in a
 * subfolder and a REST prefix other than `wp-json` are named as well. Case does not matter:
 * WordPress matches its REST routes without it.
 */
const WOO_CONTEXT_READ_PATH = /\/wc\/v[23]\/products\/(?:reviews\/)?\d+\/?$/i;

/**
 * The address a read of `key` is sent to: a target {@link WOO_CONTEXT_READ_PATH} names is read
 * in `edit` context, everything else at its key. A before-image, the image a read-back compares
 * and the value an undo writes back are then what the shop stores, not what it shows: read as
 * shown, an undo would write a shortcode's output, and paragraphs the store never held, back
 * into the field. The path is tested as sent, decoded and as a server normalises it, so no
 * spelling of such a route reads as shown. A key carries no query (`externalTargetKey`); one
 * that does is sent as it is.
 */
export function storedReadAddressOf(key: string): string {
  let url: URL;
  try {
    url = new URL(key);
  } catch {
    return key;
  }
  if (url.search !== '' || url.hash !== '' || key.includes('?') || key.includes('#')) return key;
  return pathNamed(url, WOO_CONTEXT_READ_PATH) ? `${key}?context=edit` : key;
}

/** Whether `pattern` names the URL's path as it is sent, decoded, or as a server normalises it. */
function pathNamed(url: URL, pattern: RegExp): boolean {
  let decoded = url.pathname;
  try { decoded = decodeURIComponent(url.pathname); } catch { /* the raw path is tested */ }
  const { path } = normalizeWritePath(url.pathname);
  return [url.pathname, decoded, path].some((p) => pattern.test(p));
}

/**
 * The WooCommerce fields whose stored value no REST read returns, in any context: a product under
 * `wc/v1` answers its `description` and `purchase_note` through `wpautop` and `do_shortcode` and
 * its `short_description` through the shop's display filter; a variation under `wc/v2` or `wc/v3`
 * answers its `description` through `wc_format_content`. Read either way, an undo would write the
 * page's form of the text back into the field. Matched after any prefix, as
 * {@link WOO_CONTEXT_READ_PATH} is.
 */
const WOO_SHOWN_ONLY_FIELDS: readonly { path: RegExp; fields: readonly string[] }[] = [
  { path: /\/wc\/v1\/products\/\d+\/?$/i, fields: ['description', 'short_description', 'purchase_note'] },
  { path: /\/wc\/v[23]\/products\/\d+\/variations\/\d+\/?$/i, fields: ['description'] },
];

/** The first field of `after` a WooCommerce target answers only as shown ({@link WOO_SHOWN_ONLY_FIELDS}), or null. */
export function shownOnlyFieldOf(key: string, after: Readonly<Record<string, unknown>>): string | null {
  let url: URL;
  try {
    url = new URL(key);
  } catch {
    return null;
  }
  for (const { path, fields } of WOO_SHOWN_ONLY_FIELDS) {
    if (!pathNamed(url, path)) continue;
    const field = fields.find((f) => Object.hasOwn(after, f));
    if (field !== undefined) return field;
  }
  return null;
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
}

/** A JSON scalar. An array or object under a merge-patch is replaced whole, and whether
 *  restoring it brings back what it replaced depends on the provider (plan §6 P2). */
export function isScalar(v: unknown): v is string | number | boolean | null {
  return v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
}

/** The fields of `value` named by `fields`. The caller has checked each is present. */
export function project(value: Record<string, unknown>, fields: readonly string[]): ExternalImage {
  const out: ExternalImage = {};
  for (const f of fields) out[f] = value[f] as ExternalImage[string];
  return out;
}

/**
 * What a GET returned, against the after-state it is compared with: the before-image
 * over F, or why the target cannot be planned. The response must be a plain JSON
 * object holding every field of F, each a scalar (plan §6 P2, P3). Presence is
 * `Object.hasOwn`, not a serialised form, in which a missing field and `null` look alike.
 */
export function beforeOverFields(value: unknown, after: ExternalImage | readonly string[]):
  { before: ExternalImage } | { invalid: BulkInvalidReason } {
  if (!isPlainObject(value)) return { invalid: 'before_not_object' };
  const fields = Array.isArray(after) ? after as readonly string[] : Object.keys(after);
  for (const f of fields) {
    // A field PATCH cannot remove, the undo could not restore to missing.
    if (!Object.hasOwn(value, f)) return { invalid: 'field_missing' };
    if (!isScalar(value[f])) return { invalid: 'field_not_scalar' };
  }
  return { before: project(value, fields) };
}

/**
 * Plan external targets from source rows. Reads nothing: the before-images come from
 * the preview effect. `scan` is the egress secret scan — a value in an after-state that
 * looks like a credential is not something a run sends to a host.
 */
export function planExternal(source: readonly SourceRow[], host: string, scan: (text: string) => string | null): ExternalPlanned[] {
  if (source.length > BULK_MAX_TARGETS) throw new BulkSourceError(`The source has more than ${String(BULK_MAX_TARGETS)} targets.`);
  const keyed = source.map((row) => ({ row, key: externalTargetKey(host, row.target) }));
  const seen = new Set<string>();
  for (const k of keyed) {
    const id = k.key ?? k.row.target;
    if (seen.has(id)) throw new BulkSourceError('The source names the same target more than once.');
    seen.add(id);
  }
  let total = 0;
  const charge = (text: string): void => {
    total += Buffer.byteLength(text, 'utf8');
    if (total > BULK_MAX_TOTAL_BYTES) {
      throw new BulkSourceError(`The plan's images exceed ${String(BULK_MAX_TOTAL_BYTES / 1024 / 1024)} MB in total.`);
    }
  };
  return keyed.map(({ row, key }): ExternalPlanned => {
    charge(JSON.stringify(key ?? row.target));
    if (key === null) return { key: row.target, invalid: 'bad_url' };
    // Never a writing target, so never in the run's contract (see bulk-mail-targets.ts).
    if (isMailProviderTarget(key)) return { key, invalid: 'mail_api' };
    if (urlScanForms(key).some((form) => scan(form) !== null)) return { key, invalid: 'secret_in_target' };
    const after = row.after;
    const refused = refuseExternalAfter(key, after, scan);
    if (refused !== null) return { key, invalid: refused };
    charge(JSON.stringify(after));
    return { key, after: after as ExternalImage };
  });
}

/**
 * Why an after-state cannot be written to an external target, or null. The checks every
 * planned after-state passes — and every verdict of a judged run before it is recorded (PRD
 * bulk-loop §3.1): one function, so a verdict cannot skip one a plan makes.
 */
export function refuseExternalAfter(
  key: string, after: unknown, scan: (text: string) => string | null,
): 'after_not_object' | 'field_not_scalar' | 'target_too_large' | 'secret_in_after' | 'effect_field' | 'shown_form_only' | null {
  if (!isPlainObject(after) || Object.keys(after).length === 0) return 'after_not_object';
  if (!Object.values(after).every(isScalar)) return 'field_not_scalar';
  const text = JSON.stringify(after);
  if (Buffer.byteLength(text, 'utf8') > BULK_MAX_TARGET_BYTES) return 'target_too_large';
  if (scan(text) !== null) return 'secret_in_after';
  if (outboundEffectField(key, after) !== null) return 'effect_field';
  // A field whose stored value no read returns: its undo could not restore it.
  if (shownOnlyFieldOf(key, after) !== null) return 'shown_form_only';
  return null;
}

/**
 * The run's contract, minted when it is planned (plan §6 P5) and covered by the approval
 * checksum: `http_request` with GET and PATCH on the run's one host and exactly its
 * target paths. `origin: 'reviewed'` because nothing acts on it before a human approved
 * the run it belongs to. Every request the run sends is checked against it.
 */
/**
 * The verbs an external run may write with. Each targets an existing resource's URL. A
 * deliberate subset of the writes, not a read/write split: whether a method only reads is
 * answered by `isReadMethod` (core/outbound-write.ts).
 */
export const BULK_WRITE_METHODS = ['PATCH', 'PUT', 'POST'] as const;
export type BulkWriteMethod = (typeof BULK_WRITE_METHODS)[number];

export function mintBulkContract(host: string, keys: readonly string[], method: BulkWriteMethod = 'PATCH'): CapabilityContract {
  const paths = [...new Set(keys.map((k) => new URL(k).pathname))].sort();
  return {
    version: 1,
    origin: 'reviewed',
    grantedTools: ['http_request'],
    httpMethods: ['GET', method],
    hostPatterns: [host],
    pathPatterns: paths,
    paramConstraints: {},
  };
}

/** A run's write verb: the one method its contract grants besides GET, or null. */
export function writeMethodOf(contract: CapabilityContract): BulkWriteMethod | null {
  const writes = contract.httpMethods.filter((m) => m !== 'GET');
  const [only] = writes;
  return writes.length === 1 && (BULK_WRITE_METHODS as readonly string[]).includes(only!) ? only as BulkWriteMethod : null;
}

/** A stored contract read back; `null` unless it has the shape {@link mintBulkContract} writes. */
export function parseBulkContract(json: string | null): CapabilityContract | null {
  return parseStoredContract(json);
}

/**
 * The engine's own budget of external bulk reads per host (plan §6 Q3(c)): at most
 * `perHour` requests in any sliding hour, and one every `minIntervalMs`. Process-wide
 * — {@link BULK_HOST_BUDGET} — so no number of runs, triggers or restarted plans
 * multiplies it, and consumed BEFORE a request goes out, so a request that fails
 * still counts. Keyed by {@link canonicalHost}. It holds whether or not the host's
 * profile sets a limit of its own.
 */
export class BulkHostBudget {
  private readonly sent = new Map<string, number[]>();
  constructor(
    private readonly perHour: number = BULK_MAX_TARGETS,
    private readonly minIntervalMs: number = 200,
  ) {}

  /** Take one request for `host` at `now`: 0 when granted, otherwise how many ms until
   *  one would be. Nothing is consumed when it is not granted. */
  take(host: string, now: number): number {
    const log = (this.sent.get(host) ?? []).filter((t) => t > now - 3_600_000);
    const last = log[log.length - 1];
    let wait = 0;
    if (last !== undefined && now - last < this.minIntervalMs) wait = this.minIntervalMs - (now - last);
    if (log.length >= this.perHour) wait = Math.max(wait, log[0]! + 3_600_000 - now);
    if (wait > 0) {
      this.sent.set(host, log);
      return wait;
    }
    log.push(now);
    this.sent.set(host, log);
    return 0;
  }
}

export const BULK_HOST_BUDGET = new BulkHostBudget();

/** Seconds or an HTTP date → ms from `now`, capped; a missing or bad header waits the cap. */
export function retryAfterMs(header: string | null, now: number): number {
  if (header !== null) {
    const trimmed = header.trim();
    if (/^\d+$/.test(trimmed)) return Math.min(Number(trimmed) * 1000, BULK_RETRY_AFTER_CAP_MS);
    const at = Date.parse(trimmed);
    if (!Number.isNaN(at)) return Math.min(Math.max(0, at - now), BULK_RETRY_AFTER_CAP_MS);
  }
  return BULK_RETRY_AFTER_CAP_MS;
}

export interface ExternalClientDeps {
  contract: CapabilityContract;
  hostPolicy: HostPolicyContext | undefined;
  /** Hosts a human accepted, consulted only under the `guarded` policy. */
  ackHosts: ReadonlySet<string> | undefined;
  /** Attaches the host's stored credential into `headers`: the connection it came from when it
   *  did, null when it did not. */
  /** `out.pass` receives the store pass of a request to a Shopify store, which the send then carries. */
  /** `out.renew`, when the attach sets it, renews the attached connection's token after a 401 to
   *  it (a store whose token expires, `store-token-refresh.ts`): true when a new one is stored.
   *  `out.reconnect` or `out.refusal`, when it attached nothing, says why. */
  attach: (url: string, headers: Record<string, string>, method: string, out?: { pass?: StorePass | undefined; renew?: (() => Promise<StoreRefreshOutcome>) | undefined; reconnect?: 'ended' | 'client-misnamed' | undefined; refusal?: StoreAttachRefusal | undefined }) => Promise<AttachedConnection | null>;
  /** The profile's own rate limit: null when a request may go, else it may not. */
  rateLimit: (hostname: string) => string | null;
  /** How long until that limit lets a request go again: 0 when it does now, null when the host has
   *  none. Required, so no writer is built that fails a target on a limit about to refill. */
  rateLimitFreesInMs: (hostname: string) => number | null;

  /**
   * The secret-pattern scan `http_request` runs on what it sends (`detectSecretInContent`):
   * non-null when `text` looks like it carries a secret. Required, so no caller can build a
   * client that sends unscanned. `http_request`'s separate GET check is not run here: a bulk
   * target has no query or fragment (`externalTargetKey`) and its host is the contract's. The
   * one GET with a query is a list page (`bulk-list.ts`), whose query the engine builds from
   * names of the list's form and values of a narrow alphabet the plan checked — and which this
   * scan still reads, address included, before it is sent.
   */
  scan: (text: string) => string | null;
  /**
   * Whether `url`'s host is an account connected through a built-in provider (a profile with
   * `preset_id`). A run writes there only in a measured form (`bulk-write-forms.ts`): one scope
   * of such a provider can cover cancelling a document or booking a payment, which an unmeasured
   * form may set off. Required, so no caller can build a client that skips the check.
   */
  connectedAccount: (url: string) => boolean;
  /**
   * For a run a delegated session planned: records a GET in the actor trail before it is sent,
   * true when the row was written (PRD customer-granted-operator-access §3.9). A read whose row
   * cannot be written is not sent, and the run halts (`unrecorded`). `null` for the owner's own
   * run, whose reads leave no row. Required, so no caller can build a client that decides this
   * by leaving it out. A GraphQL read (`graphqlRead`) is recorded too, with `detail` naming its
   * form and the value bound into it: the endpoint alone would not say what was read.
   */
  recordRead: ((url: string, detail?: string) => boolean) | null;
  now?: () => number;
}

export interface ExternalClient {
  /** GET `url`; a body past `maxBytes` (default {@link BULK_MAX_TARGET_BYTES}) is `too_large`. */
  get(url: string, signal?: AbortSignal, maxBytes?: number): Promise<ExternalRead>;
  /** PATCH `body` as JSON. `ok` carries no value: success is the status alone. */
  /** Write `body` as JSON with the run's verb. `ok` carries no value: success is the status alone.
   *  `onSend` is called right before the request leaves; `onRefused` after it, only when the
   *  answer shows the host did not act on it ({@link refusedAnswer}) or it never left. */
  write(url: string, method: BulkWriteMethod, body: unknown, signal?: AbortSignal, onSend?: () => void, onRefused?: () => void): Promise<ExternalRead>;
  /**
   * A read that is a `POST` to a GraphQL endpoint: one of the engine's read documents
   * (`shopify-graphql.ts`) with the value bound into it, whose body is built here and which the
   * run's contract must grant byte for byte. Its answer is parsed, and GraphQL's own errors decide
   * it: any top-level error makes the whole answer unusable, data
   * included; `ok` carries `data`. The actor-trail row names the form and the bound value.
   */
  graphqlRead(url: string, read: ShopifyRead, signal?: AbortSignal, maxBytes?: number): Promise<ExternalRead>;
  /**
   * A write that is a `POST` to a GraphQL endpoint: one of the engine's write documents with the
   * target and its after-state bound into it, built here; the run's contract must grant it byte
   * for byte (`withShopifyApply`). Its answer is parsed: `ok` only for no top-level error and an
   * empty `userErrors` under the document's one root field (PRD shopify-preset §16.3 item 6). A
   * non-empty `userErrors` is `refused` — the store did not act on it — and so is reported by
   * `onRefused` like any refusal.
   */
  graphqlWrite(url: string, write: ShopifyGraphqlWrite, signal?: AbortSignal, onSend?: () => void, onRefused?: () => void): Promise<ExternalRead>;
  /** Requests that went out — each is one billable call on a per-call profile. */
  readonly sent: number;
  /**
   * Start noting the connections of the requests that go out from now on. The function returned
   * gives them merged ({@link mergeConnections}), or null when none went out with a credential.
   * Only a request that was sent counts: one stopped after its attach (a changed reading, the rate
   * limit, an unrecorded read) carried nothing to the host.
   */
  track(): () => AttachedConnection | null;
}

/**
 * GET for bulk runs. Every guard runs before anything is sent, in this order: the mail-API
 * refusal, the run's contract, the network policy, the secret-pattern scan of the address and body, the
 * credential, the profile's rate limit. No redirect is
 * followed (plan §4 F7): a 3xx is an answer, never a hop.
 */
export function externalClient(deps: ExternalClientDeps): ExternalClient {
  const now = deps.now ?? Date.now;
  let sent = 0;
  /** The connection of each request sent, in order; {@link ExternalClient.track} reads from a mark. */
  const carried: (AttachedConnection | null)[] = [];
  const send = async (
    method: 'GET' | BulkWriteMethod, url: string, body: unknown, signal: AbortSignal | undefined,
    onSend?: () => void, onRefused?: () => void, maxBytes: number = BULK_MAX_TARGET_BYTES,
    graphql?: { body: string; detail: string; writes?: true },
  ): Promise<ExternalRead> => {
    const status: { http?: number; renew?: (() => Promise<StoreRefreshOutcome>) | undefined } = {};
    let answer = await sendOnce(method, url, body, signal, onSend, maxBytes, graphql, status);
    // A 401 to a token the attach can renew: renewed once, and the same request sent once more. A
    // 401 was not acted on, so a write sent again is not a second write; the first send is
    // reported as refused before it, so each send that was sent is answered once.
    // A renewal that cannot help names why, and the run halts on that instead of a plain 401: a
    // connection that ended, or one that cannot be renewed as it stands, is connected again.
    if (answer.kind === 'unauthorized' && status.http === 401 && status.renew !== undefined) {
      const renewal = await status.renew();
      if (renewal === 'renewed') {
        onRefused?.();
        answer = await sendOnce(method, url, body, signal, onSend, maxBytes, graphql, {});
      } else if (renewal === 'erasing') {
        // The connection is being erased: the run halts by that name, as on the attach's refusal.
        onRefused?.();
        return { kind: 'store_refused', reason: 'connectionErasing' };
      } else if (renewal === 'client-misnamed' || renewal === 'dead' || renewal === 'ineligible') {
        onRefused?.();
        return { kind: 'reconnect', why: renewal === 'client-misnamed' ? 'client-misnamed' : 'ended' };
      }
    }
    if (refusedAnswer(answer)) onRefused?.();
    return answer;
  };
  const sendOnce = async (
    method: 'GET' | BulkWriteMethod, url: string, body: unknown, signal: AbortSignal | undefined,
    onSend: (() => void) | undefined, maxBytes: number,
    graphql: { body: string; detail: string; writes?: true } | undefined,
    /** Receives the HTTP status the host answered with, when it answered, and the attach's renewal. */
    status: { http?: number; renew?: (() => Promise<StoreRefreshOutcome>) | undefined },
  ): Promise<ExternalRead> => {
    // Whatever the plan or the approval decided: nothing is sent to a mail API, and a write
    // halts the run (`blocked`). Reads too — a run that may not write one has no use for them.
    // Before the contract: `contractGrants` refuses a mail target as well, and checked second
    // this would halt as `contract`, which names the wrong reason.
    if (isMailProviderTarget(url)) return { kind: 'blocked' };
    // A GraphQL read goes only to a GraphQL endpoint, where no contract but one the engine minted
    // for these reads grants a `POST` (`contractGrants`). Everything below that treats it as a
    // read rests on this: elsewhere an ordinary contract that grants `POST` would let any body by.
    if (graphql !== undefined && !isGraphqlEndpoint(url)) return { kind: 'not_granted' };
    // A GraphQL read sends the body built for it, unchanged: the contract compares those bytes.
    const payload = graphql !== undefined ? graphql.body : method !== 'GET' ? JSON.stringify(body) : undefined;
    // No bulk request to a store names a webhook, read or write, previewed, applied or undone: a
    // subscription's address carries a trigger's route token, and a subscription decides where the
    // store sends its events. The same check as the agent's own request (`namesShopifyWebhook`).
    // Only the instance's grant for its own subscriptions sends one, as the body it minted
    // (`withShopifyWebhookSubscription`, `webhook-subscriptions.ts`).
    const ownSubscriptionGrant = graphql !== undefined && brandOf(deps.contract)?.kind === 'webhook_subscription';
    if (!ownSubscriptionGrant && namesShopifyWebhook(url, payload)) return { kind: 'blocked' };
    // The records decide the body, and a top-level `_method` field in it is read by some
    // servers as the request's method: the contract is checked against what such a server does.
    const gated = effectiveWriteMethod(method, { 'content-type': 'application/json' }, url, payload);
    // The body goes to the contract too: on an API whose URL does not say it speaks GraphQL, the
    // body decides whether a write runs a mutation (`bodyMayWriteGraphql`).
    const asked = payload !== undefined
      ? { url, method: gated, headers: { 'content-type': 'application/json' }, body: payload }
      : { url, method: gated };
    if (gated === null || !contractGrants('http_request', asked, deps.contract)) return { kind: 'not_granted' };
    // A GraphQL request without `writes` is a read below: attached as one, trailed as one, its
    // answer never read as a write's. The contract grants a minted write body whatever the option
    // says, so sent as a read it would go out recorded as a read. A write body the apply grant
    // minted therefore goes only as a write, never through the read option.
    if (graphql !== undefined && graphql.writes !== true && isMintedShopifyWrite(deps.contract, payload)) return { kind: 'not_granted' };
    // A path that sends to a third party or issues something bindingly is asked on its own,
    // every time (`outbound-write.ts`); a bulk run has no one to ask, so no grant covers it.
    if (isOutboundEffectWrite(url, gated)) return { kind: 'not_granted' };
    // The same for a field whose value sets off such an effect on an ordinary resource path
    // (`OUTBOUND_EFFECT_FIELDS`). Checked here as well as when the run is planned: this is
    // the one place every body leaves, whichever source the run was planned from, and an undo's.
    // Read from the body as it goes out, the way the http tool reads one (`isOutboundEffectFieldWrite`).
    if (isOutboundEffectFieldWrite(url, gated, payload, BULK_SENT_HEADERS)) return { kind: 'not_granted' };
    // A field WooCommerce answers only as shown (`shownOnlyFieldOf`) is refused when the run is
    // planned; here as well, so a run planned before that refusal, and an undo of one, cannot
    // write the page's form of the text into the field either. The run halts on a reason of its
    // own (`shownFormOnly`), not as `contract`: the contract grants the target.
    if (!isReadMethod(gated) && graphql === undefined && isPlainObject(body) && shownOnlyFieldOf(url, body) !== null) return { kind: 'shown_form_only' };
    const hostname = new URL(url).hostname;
    // On a connected account a run writes only in a measured form; any other write is not
    // granted, whatever the run's approval said. A GraphQL read is no write. A write of the
    // engine's own form passes in place of that gate: its body is one the apply grant minted
    // byte for byte (`withShopifyApply`), the owner confirmed the form where it is unmeasured
    // (`isMeasuredShopifyWrite`), and the run wrote and read back its own probe first (PRD
    // shopify-preset §16.4).
    const engineFormWrite = graphql !== undefined && (graphql.writes !== true || isMintedShopifyWrite(deps.contract, payload));
    if (!isReadMethod(gated) && !engineFormWrite && deps.connectedAccount(url) && !isMeasuredWriteForm(hostname, new URL(url).pathname, gated)) {
      return { kind: 'not_granted' };
    }
    try {
      assertHostPolicy(url, { surface: 'full-control', ackHosts: deps.ackHosts }, deps.hostPolicy);
    } catch {
      return { kind: 'blocked' };
    }
    // The one place every bulk request leaves the engine, reads and writes alike. The plan scans
    // the after-image when it is made; this also covers the address, and a body the plan never
    // saw (an undo writes back what the host held). Before the credential is attached: the
    // header it adds carries a secret by design and is the profile's, not the request's.
    if (urlScanForms(url).some((form) => deps.scan(form) !== null) || (payload !== undefined && deps.scan(payload) !== null)) {
      return { kind: 'secret' };
    }
    const headers: Record<string, string> = { accept: 'application/json' };
    if (method !== 'GET') headers['content-type'] = 'application/json';
    // Compared before and after the attach, as `http_request` does: a slot that changed what the
    // contract was checked against is not sent with (`gateReading`), and the run halts.
    const readBeforeAttach = gateReading(method, headers, url, payload);
    // The method a server acts on, as the contract was checked: a GET that names a write method
    // in its query is a write to the attach as well.
    const attached: { pass?: StorePass | undefined; renew?: (() => Promise<StoreRefreshOutcome>) | undefined; reconnect?: 'ended' | 'client-misnamed' | undefined; refusal?: StoreAttachRefusal | undefined } = {};
    // A GraphQL read is a read to the attach as well, whatever its verb: the body it sends is
    // one the contract admitted only because it cannot write.
    const connection = await deps.attach(url, headers, graphql !== undefined && graphql.writes !== true ? 'GET' : gated, attached);
    // A store connection that only connecting again helps names why, and the run halts on that;
    // so does a store's own cause. The attach sets at most one of the two.
    if (!connection) {
      if (attached.reconnect !== undefined) return { kind: 'reconnect', why: attached.reconnect };
      if (attached.refusal !== undefined) return { kind: 'store_refused', reason: attached.refusal };
      return { kind: 'no_credential' };
    }
    status.renew = attached.renew;
    if (gateReading(method, headers, url, payload) !== readBeforeAttach) return { kind: 'no_credential' };
    if (deps.rateLimit(hostname) !== null) {
      const ms = deps.rateLimitFreesInMs(hostname);
      return ms === null ? { kind: 'rate_limited' } : { kind: 'rate_limited', ms };
    }
    // Last before it leaves, so the row stands for a request that is sent.
    if ((isReadMethod(method) || (graphql !== undefined && graphql.writes !== true)) && deps.recordRead !== null && !deps.recordRead(url, graphql?.detail)) return { kind: 'unrecorded' };
    const timeout = AbortSignal.timeout(BULK_REQUEST_TIMEOUT_MS);
    carried.push(connection);
    onSend?.();
    sent++;
    const answer = await (async (): Promise<ExternalRead> => {
      let res: Response;
      // A plain read goes to the address that answers what the target stores
      // (`storedReadAddressOf`). Everything above judged the key: the contract, the scans, the
      // attach and the trail row name it. The address adds only the fixed `context=edit` query,
      // which selects the form of the answer, never a method or a resource.
      const sentTo = method === 'GET' && graphql === undefined ? storedReadAddressOf(url) : url;
      try {
        res = await fetchPinned(sentTo, {
          method, headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          ...(payload !== undefined ? { body: payload } : {}),
        }, attached.pass);
      } catch (err: unknown) {
        if (err instanceof StoreRequestRefusedError) return { kind: 'store_request_refused' };
        if (err instanceof Error && err.message.startsWith('Blocked:')) return { kind: 'blocked' };
        return { kind: 'failed' };
      }
      // The body streams after the headers: a reset or a timeout there is a failed read
      // like one before them, never an exception out of the effect.
      status.http = res.status;
      try {
        const read = await readResponse(res, now(), isReadMethod(method) || graphql !== undefined, maxBytes);
        if (graphql === undefined) return read;
        const answer = graphqlAnswer(read, res.headers.get('retry-after'), now());
        return graphql.writes === true ? graphqlWriteAnswer(answer) : answer;
      } catch {
        return { kind: 'failed' };
      }
    })();
    return answer;
  };
  return {
    get sent() { return sent; },
    track: () => {
      const mark = carried.length;
      return () => mergeConnections(carried.slice(mark));
    },
    get: (url, signal, maxBytes) => send('GET', url, undefined, signal, undefined, undefined, maxBytes),
    write: (url, method, body, signal, onSend, onRefused) => send(method, url, body, signal, onSend, onRefused),
    graphqlRead: (url, read, signal, maxBytes) => {
      // The room its trail row has for the search: the row is `POST <url> <form> <search>`.
      const request = shopifyReadRequest(read, TARGET_MAX - `${httpTarget('POST', url)} ${read.form} `.length);
      return request === null ? Promise.resolve({ kind: 'not_granted' }) : send('POST', url, undefined, signal, undefined, undefined, maxBytes, request);
    },
    graphqlWrite: (url, write, signal, onSend, onRefused) => {
      const body = shopifyWriteRequest(write);
      return body === null
        ? Promise.resolve({ kind: 'not_granted' })
        : send('POST', url, undefined, signal, onSend, onRefused, BULK_MAX_TARGET_BYTES, { body, detail: shopifyWriteDetail(write), writes: true });
    },
  };
}

/**
 * GraphQL's codes, in the order they decide an answer: when an answer carries
 * several, the first of these it carries decides. Each maps like its HTTP counterpart.
 */
const GRAPHQL_ERROR_ORDER = ['THROTTLED', 'ACCESS_DENIED', 'SHOP_INACTIVE', 'MAX_COST_EXCEEDED', 'INTERNAL_SERVER_ERROR'] as const;

/**
 * A parsed GraphQL answer as a read: HTTP decided first (`read` is not `ok`), then the answer's
 * own `errors`. Any top-level error makes the whole answer unusable, whatever `data` holds — a
 * field that failed comes back `null` beside its error, and as a before-image that `null` is
 * what an undo would write back. Without errors, `ok` carries `data`. The provider's message
 * goes nowhere; only its code is read.
 */
export function graphqlAnswer(read: ExternalRead, retryAfter: string | null, at: number): ExternalRead {
  if (read.kind !== 'ok') return read;
  const answer = read.value;
  if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) return { kind: 'graphql_error' };
  const errors = (answer as { errors?: unknown }).errors;
  // Absent or an empty list: no error. Anything else — `null` or an object included — is read
  // as one, which errs towards discarding.
  if (errors !== undefined && !(Array.isArray(errors) && errors.length === 0)) {
    const codes = new Set(Array.isArray(errors)
      ? errors.map((e: unknown) => (e !== null && typeof e === 'object' ? (e as { extensions?: { code?: unknown } }).extensions?.code : undefined))
      : []);
    switch (GRAPHQL_ERROR_ORDER.find((code) => codes.has(code))) {
      case 'THROTTLED': return { kind: 'retry_after', ms: retryAfterMs(retryAfter, at) };
      case 'ACCESS_DENIED': return { kind: 'unauthorized' };
      case 'SHOP_INACTIVE': return { kind: 'shop_inactive' };
      case 'MAX_COST_EXCEEDED': return { kind: 'form_cost' };
      case 'INTERNAL_SERVER_ERROR': return { kind: 'failed' };
      default: return { kind: 'graphql_error' };
    }
  }
  return { kind: 'ok', value: (answer as { data?: unknown }).data, ...(read.bytes !== undefined ? { bytes: read.bytes } : {}) };
}

/** The `userErrors` codes of a write the store refused because the target moved on since it was read (measured, 2026-12-09). */
const STALE_WRITE_CODES: ReadonlySet<string> = new Set(['STALE_OBJECT', 'INVALID_COMPARE_DIGEST', 'INVALID_TYPE']);

/**
 * A GraphQL write's answer, after {@link graphqlAnswer}: `ok` only when the one root field of
 * `data` carries an empty `userErrors` list. A non-empty list is `refused` — Shopify answers it
 * for a write it did not make (a validation, a file not ready: PRD shopify-preset §16.8 M9). A
 * missing or malformed `data` or `userErrors` cannot say whether the write was made, so it stays
 * without a clear answer (`graphql_error`), never a success.
 */
export function graphqlWriteAnswer(answer: ExternalRead): ExternalRead {
  if (answer.kind !== 'ok') return answer;
  const data = answer.value;
  if (!isPlainObject(data)) return { kind: 'graphql_error' };
  const roots = Object.values(data);
  if (roots.length !== 1 || !isPlainObject(roots[0])) return { kind: 'graphql_error' };
  const userErrors = roots[0]['userErrors'];
  if (!Array.isArray(userErrors)) return { kind: 'graphql_error' };
  // A refusal names its errors, and the object it returns is then null: refused, not unclear. One
  // that says the target moved on since the run read it is a conflict, never a failure.
  const root = Object.keys(data)[0];
  if (userErrors.length > 0) {
    const stale = userErrors.some((e: unknown) => isPlainObject(e) && typeof e['code'] === 'string' && STALE_WRITE_CODES.has(e['code']));
    if (stale) return { kind: 'stale' };
    const digestNotCurrent = root === 'translationsRegister' && userErrors.every((e: unknown) => isPlainObject(e) && e['code'] === 'INVALID_TRANSLATABLE_CONTENT');
    return digestNotCurrent ? { kind: 'refused', digestNotCurrent: true } : { kind: 'refused' };
  }
  // The object the write returns (`product`, `files`) is null — or, for a list, empty — when
  // nothing was written, even with no userErrors: not a success.
  if (Object.entries(roots[0]).some(([key, value]) => key !== 'userErrors' && (value === null || value === undefined || (Array.isArray(value) && value.length === 0)))) {
    const nothingRemoved = root === 'translationsRemove' && Object.keys(roots[0]).length === 2 && roots[0]['translations'] === null;
    return nothingRemoved ? { kind: 'graphql_error', nothingRemoved: true } : { kind: 'graphql_error' };
  }
  return answer;
}

/**
 * Whether an answer to a request shows the host did not act on it: a 4xx (a 429 included, a
 * 408 or 499 to a write not, see `readResponse`), or an address refused before it was
 * reached. Not a 5xx, a timeout or a broken connection,
 * after which the host may have acted, and not a redirect: a host may apply a write and
 * answer with a redirect to the result. Not a refusal at the attach either (no credential, a
 * store's own cause, a reconnect): that request was never sent, so there is no send to answer.
 */
export function refusedAnswer(answer: ExternalRead): boolean {
  switch (answer.kind) {
    case 'unauthorized': case 'not_found': case 'retry_after': case 'refused': case 'stale': case 'blocked': case 'store_request_refused':
      return true;
    default:
      return false;
  }
}

async function readResponse(res: Response, now: number, parse: boolean, maxBytes: number): Promise<ExternalRead> {
  const status = res.status;
  const answer = ((): ExternalRead | null => {
    if (status >= 300 && status < 400) return { kind: 'redirect' };
    if (status === 401) return { kind: 'unauthorized' };
    if (status === 403) return { kind: 'unauthorized', status: 403 };
    if (status === 404 || status === 410) return { kind: 'not_found' };
    if (status === 429) return { kind: 'retry_after', ms: retryAfterMs(res.headers.get('retry-after'), now) };
    // A write that timed out at a proxy (408) or whose client went away there (499) may have
    // been passed on already: not a refusal, so it stays without a clear answer. A read is
    // unaffected, and fails either way.
    if (!parse && (status === 408 || status === 499)) return { kind: 'failed' };
    if (status >= 400 && status < 500) return { kind: 'refused' };
    if (status < 200 || status >= 300) return { kind: 'failed' };
    return null;
  })();
  if (answer !== null || !parse) {
    await res.body?.cancel().catch(() => {});
    return answer ?? { kind: 'ok', value: undefined };
  }
  const body = await readCapped(res, maxBytes);
  if (body === null) return { kind: 'too_large' };
  try {
    return { kind: 'ok', value: JSON.parse(body) as unknown, bytes: Buffer.byteLength(body, 'utf8') };
  } catch {
    return { kind: 'not_json' };
  }
}

/** The body as text, or null past `max` bytes — stopped there, not read to the end.
 *  Not `readBodyCapped`: that one reports the cap as a thrown error, which here would be
 *  indistinguishable from a stream that broke. */
async function readCapped(res: Response, max: number): Promise<string | null> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * The target writer of an approved external run (build plan B §1.4, §2.3). `read` GETs the
 * target and projects it onto the fields the run writes; a target that no longer has that
 * shape, or is gone, is `foreign` — a conflict, never overwritten. `write` sends exactly
 * the after-state's fields with the run's verb, then reads the target back: what the host
 * kept is what an undo must expect. Never a DELETE: an external target this run did not create is not removed.
 *
 * A missing credential, a refused one, a blocked host or a call outside the contract halts
 * the run (`BulkWriterHalt`); a 403 halts it as a refused write or read, which the host does not
 * explain — except a 403 to a write after a write of the same pass was accepted, which fails only
 * its target (`BulkForbiddenError`); a redirect fails the target (`BulkRedirectError`), and so does a
 * request that looks like it carries a secret (`BulkSecretError`). One wait
 * per request: a 429 for its `Retry-After` (capped), a spent profile rate limit until it
 * refills when that is within the same cap, else for a second. Anything else that is not a
 * success fails the target.
 */
/**
 * How a writer reaches a target: one read of its current value, one write of its after-state.
 * The default is the target's own URL (`client.get`, `client.write` with the run's verb); a form
 * that reaches its targets otherwise (a GraphQL endpoint, `bulk-shopify.ts`) brings its own.
 */
export interface TargetIo {
  read(key: string): Promise<ExternalRead>;
  write(key: string, value: ExternalImage, onSend?: () => void, onRefused?: () => void): Promise<ExternalRead>;
}

/** How long a writer waits on a spent profile rate limit: until it refills (and a margin), when that
 *  is known and within {@link BULK_RETRY_AFTER_CAP_MS}; else {@link PROFILE_LIMIT_WAIT_MS}. A
 *  per-minute window spent at its start refills a full cap later, so the cap bounds the refill,
 *  not the refill and its margin. */
export function profileLimitWaitMs(freesInMs: number | undefined): number {
  if (freesInMs === undefined || freesInMs > BULK_RETRY_AFTER_CAP_MS) return PROFILE_LIMIT_WAIT_MS;
  return freesInMs + PROFILE_REFILL_MARGIN_MS;
}

export function externalWriter(client: ExternalClient, opts: {
  method?: BulkWriteMethod;
  sleep?: (ms: number) => Promise<void>;
  io?: TargetIo;
  /** What the read-back of a form whose HTML fields are checked after the write holds against the
   *  value sent: markup the write never sent (`markupAddedByHost`; the target stays written, the
   *  run halts), the value stored otherwise than sent (counted, not halted), or the bytes sent. */
  readBack?: (sent: ExternalImage, back: ExternalImage) => 'added' | 'rewritten' | 'kept';
  /** The title a read answered, kept beside the image for a form whose store saves a value in its
   *  own way (`shopifySavedForm`). Taken from the same answer as the image, never from a read of
   *  its own; null where the answer holds none. */
  titleOf?: (value: unknown) => string | null;
  /** Whether the owner stopped the run: read while the writer pauses on a rate limit, which then
   *  ends at once and sends nothing more to the target ({@link BulkWriterStopped}). A read that
   *  fails is no stop; the loop reads the stop again between targets. */
  stopped?: () => boolean;
  /** The digest per field the io's last read of a target answered (a metafield run): kept with the
   *  image read and with the read-back, so an undo writes against the digest the run left. */
  digestsOf?: (key: string) => Readonly<Record<string, string | null>> | undefined;
  /** Whether the io's write to a target found everything it was to remove already gone: the
   *  target holds the planned state, but not by this write, and is recorded as found (`already`). */
  foundRemoved?: (key: string) => boolean;
} = {}): TargetWriter {
  const method = opts.method ?? 'PATCH';
  const io: TargetIo = opts.io ?? {
    read: (key) => client.get(key),
    write: (key, value, onSend, onRefused) => client.write(key, method, value, undefined, onSend, onRefused),
  };
  const sleep = opts.sleep ?? (async (ms: number): Promise<void> => { await new Promise((r) => setTimeout(r, ms)); });
  const stopped = (): boolean => {
    try {
      return opts.stopped?.() === true;
    } catch {
      return false;
    }
  };
  // The pause in slices, the owner's stop read before each and once more before the next request.
  const pause = async (ms: number): Promise<void> => {
    if (opts.stopped === undefined) { await sleep(ms); return; }
    let left = ms;
    // run-group-starter: bounded by `ms` (at most the Retry-After cap); each slice awaits, and the
    // loop ends at once on the owner's stop.
    for (;;) {
      if (stopped()) throw new BulkWriterStopped();
      if (left <= 0) return;
      const slice = Math.min(left, BULK_PAUSE_STOP_CHECK_MS);
      await sleep(slice);
      left -= slice;
    }
  };
  // Whether a write of this pass was accepted. Then the access may write, and a 403 to a later
  // write is about that target: the target fails and the run's failure rules decide, so an
  // access withdrawn mid-run still halts the run after a few targets. Without one, a 403 may be
  // an access that may not write at all, and the run halts as a refused write. Counted in this pass
  // only: between passes the access may have been connected again, with other permissions.
  let accepted = false;
  // `op`: what the request does, for the halt a 403 to it names. `targetOnly403`: a 403 to it is
  // the target's, returned to the caller rather than halting the run.
  const call = async (once: () => Promise<ExternalRead>, op: 'read' | 'write', targetOnly403 = false): Promise<ExternalRead> => {
    let got = await once();
    if (got.kind === 'retry_after' || got.kind === 'rate_limited') {
      // A profile limit refills whole at a known time (`PerApiRateLimiter`). One that refills
      // within the cap a `Retry-After` gets is waited for, so a per-minute limit slows the run
      // instead of failing three targets in a row. The waits count against the pass's time
      // budget as any request does, which they do not stretch: a limit too slow for it ends the
      // pass on that budget, between two targets, with a halt a resume carries on.
      // One that refills later (an hourly or daily limit), or cannot say when, keeps the short
      // wait: the target then fails and the run's failure rules decide, rather than an hour per
      // request. The owner's stop, once the ledger holds it, ends the wait at the next slice, and
      // the request is not sent again (a stop whose mark the ledger refused is read between
      // targets). A stop in the pause before a read-back leaves the target written, unchecked, as
      // a read-back that fails does.
      await pause(got.kind === 'retry_after' ? got.ms : profileLimitWaitMs(got.ms));
      got = await once();
    }
    switch (got.kind) {
      case 'no_credential': throw new BulkWriterHalt(BULK_HALT_REASONS.credential);
      case 'store_refused': throw new BulkWriterHalt(BULK_HALT_REASONS[got.reason]);
      case 'unauthorized':
        if (got.status !== 403) throw new BulkWriterHalt(BULK_HALT_REASONS.unauthorized);
        if (targetOnly403) return got;
        throw new BulkWriterHalt(op === 'write' ? BULK_HALT_REASONS.forbiddenWrite : BULK_HALT_REASONS.forbiddenRead);
      case 'reconnect': throw new BulkWriterHalt(got.why === 'ended' ? BULK_HALT_REASONS.storeAccessEnded : BULK_HALT_REASONS.storeClientMisnamed);
      case 'blocked': throw new BulkWriterHalt(BULK_HALT_REASONS.blocked);
      case 'store_request_refused': throw new BulkWriterHalt(BULK_HALT_REASONS.storeRequestRefused);
      case 'not_granted': throw new BulkWriterHalt(BULK_HALT_REASONS.contract);
      case 'shown_form_only': throw new BulkWriterHalt(BULK_HALT_REASONS.shownFormOnly);
      case 'unrecorded': throw new BulkWriterHalt(BULK_HALT_REASONS.unrecorded);
      case 'secret': throw new BulkSecretError();
      case 'redirect': throw new BulkRedirectError();
      // Not about this target: the store is closed, or the form's document is too costly for any.
      case 'shop_inactive': throw new BulkWriterHalt(BULK_HALT_REASONS.shopInactive);
      case 'form_cost': throw new BulkWriterHalt(BULK_HALT_REASONS.formCost);
      default: return got;
    }
  };
  const readAnswer = async (key: string, fields: readonly string[]): Promise<{ image: ExternalImage; value: unknown } | 'foreign'> => {
    const got = await call(() => io.read(key), 'read');
    if (got.kind === 'not_found') return 'foreign';
    if (got.kind !== 'ok') throw new Error('read failed');
    const over = beforeOverFields(got.value, fields);
    return 'before' in over ? { image: over.before, value: got.value } : 'foreign';
  };
  const readOver = async (key: string, fields: readonly string[]): Promise<ExternalImage | 'foreign'> => {
    const got = await readAnswer(key, fields);
    return got === 'foreign' ? 'foreign' : got.image;
  };
  return {
    readsBack: true,
    reportsSend: true,
    track: () => client.track(),
    async read(key, fields) {
      if (fields === null) return 'foreign';
      const got = await readAnswer(key, fields);
      if (got === 'foreign') return 'foreign';
      const digests = opts.digestsOf?.(key);
      const image = digests === undefined ? { absent: false as const, value: got.image } : { absent: false as const, value: got.image, digests };
      return opts.titleOf === undefined ? image : { ...image, titleNow: opts.titleOf(got.value) };
    },
    async write(key, after, onSend, onRefused) {
      if (after.absent || !isPlainObject(after.value)) throw new Error('an external target is only ever edited, never removed');
      const fields = Object.keys(after.value);
      // Each attempt reports its own send and its own refusal, so a 429 that is retried and
      // then times out leaves one send without a clear answer.
      const value = after.value as ExternalImage;
      const got = await call(() => io.write(key, value, onSend, onRefused), 'write', accepted);
      if (got.kind === 'stale') throw new BulkWriteConflict();
      if (got.kind === 'unauthorized') throw new BulkForbiddenError();
      if (got.kind !== 'ok') throw new Error('write failed');
      accepted = true;
      // Read back once. When that fails the write stands; the undo then expects what was
      // sent, and a host that changed it answers as a conflict.
      // Even a halt here does not unwrite the target: it is recorded, and the next one halts.
      let back: ExternalImage | 'foreign' = 'foreign';
      try {
        back = await readOver(key, fields);
      } catch { /* estimated below */ }
      const result = opts.foundRemoved?.(key) === true ? 'already' : 'written';
      if (back === 'foreign') return { result, actual: { value: after.value, estimated: true } };
      const digests = opts.digestsOf?.(key);
      const actual = digests === undefined ? { value: back, estimated: false } : { value: back, estimated: false, digests };
      // The write went through, whatever this reading does: one that throws tells nothing of what the
      // store holds, so it counts as markup added, as a value that cannot be read does. The target is
      // recorded as written and the run halts for a person to look.
      let kept: 'added' | 'rewritten' | 'kept';
      try {
        kept = opts.readBack?.(value, back) ?? 'kept';
      } catch {
        kept = 'added';
      }
      if (kept === 'added') return { result, actual, hostAddedMarkup: true };
      return kept === 'rewritten' ? { result, actual, hostRewrote: true } : { result, actual };
    },
  };
}
