import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import type { NetworkPolicy } from '../types/index.js';
import { isGuardedBaselineHost } from './llm/endpoint-allowlist.js';
import { noteNetworkContact } from './call-connection.js';
import { isShopifyAdminHost, isShopifyAdminUrl, SHOPIFY_HOST_HEADER, SHOPIFY_PAGES, SHOPIFY_REDIRECT } from './shopify-host.js';
import { storePassBodyRefusal, storePassRefusal, storeRefusalNext, type StorePass } from './store-pass.js';

/**
 * Reject outbound network targets that point at private / reserved / loopback /
 * cloud-metadata addresses. Used everywhere a hostname or URL comes from a
 * caller we don't fully trust (LLM agent input, third-party API response,
 * customer-configured IMAP/SMTP server, etc.).
 *
 * IPv4 + IPv6 + IPv4-mapped-IPv6 (`::ffff:7f00:1` style) all covered.
 */

/**
 * Parse a textual IPv6 address into its 16 bytes, or null if it isn't one we can
 * canonicalise (malformed → null → caller falls back to string checks). Handles
 * `::` zero-compression, a zone id and a dotted IPv4 in the last 32 bits
 * (`::ffff:127.0.0.1`), so every representation of the same address yields the
 * same bytes — an exact-string `=== '::1'` misses `0::1` / `0:0:0:0:0:0:0:1`,
 * byte-form does not.
 */
function ipv6ToBytes(addr: string): number[] | null {
  let s = (addr.split('%')[0] ?? addr); // strip zone id (fe80::1%eth0)
  if (!s.includes(':')) return null;
  const lastColon = s.lastIndexOf(':');
  const quad = s.slice(lastColon + 1);
  if (quad.includes('.')) {
    const octets = v4Octets(quad);
    if (octets === null) return null;
    const [a, b, c, d] = octets as [number, number, number, number];
    s = `${s.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null; // at most one '::'
  const parseGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const g of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      const n = parseInt(g, 16);
      out.push((n >> 8) & 0xff, n & 0xff);
    }
    return out;
  };
  const head = parseGroups(halves[0] ?? '');
  if (head === null) return null;
  if (halves.length === 1) return head.length === 16 ? head : null; // no '::' → must be all 8 groups
  const tail = parseGroups(halves[1] ?? '');
  if (tail === null) return null;
  const fill = 16 - head.length - tail.length;
  if (fill < 0) return null;
  return [...head, ...new Array<number>(fill).fill(0), ...tail];
}

/** The four octets of a dotted IPv4, or null when it is not one. */
function v4Octets(text: string): number[] | null {
  const parts = text.split('.');
  if (parts.length !== 4 || !parts.every(p => /^\d{1,3}$/.test(p))) return null;
  const nums = parts.map(Number);
  return nums.some(n => n > 255) ? null : nums;
}

function isPrivateV4(octets: readonly number[]): boolean {
  const [a, b, c] = octets as [number, number, number, number];
  if (a === 127) return true;                              // loopback
  if (a === 10) return true;                               // RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true;        // RFC1918
  if (a === 192 && b === 168) return true;                 // RFC1918
  if (a === 169 && b === 254) return true;                 // link-local / metadata
  if (a === 100 && b >= 64 && b <= 127) return true;       // CGNAT
  if (a === 198 && (b === 18 || b === 19)) return true;    // benchmarking
  if (a === 192 && b === 0 && c === 0) return true;        // IETF protocol assignments
  if (a === 0) return true;                                // "this network"
  if (a >= 224) return true;                               // multicast + reserved
  return false;
}

/**
 * The IPv4 address an IPv6 address carries in a form a network may route to that IPv4, or null.
 * Each form gets the v4 checks, so a private target is caught in every one, and a public one
 * passes: an IPv6-only host behind DNS64 reaches public IPv4 through `64:ff9b::/96`.
 */
function embeddedV4(bytes: readonly number[]): number[] | null {
  const zero = (from: number, to: number): boolean => bytes.slice(from, to).every(b => b === 0);
  const at = (i: number): number => bytes[i] ?? 0;
  if (zero(0, 12)) return bytes.slice(12, 16);                                                     // ::a.b.c.d, IPv4-compatible
  if (zero(0, 10) && at(10) === 0xff && at(11) === 0xff) return bytes.slice(12, 16);               // ::ffff:a.b.c.d, mapped
  if (zero(0, 8) && at(8) === 0xff && at(9) === 0xff && zero(10, 12)) return bytes.slice(12, 16);  // ::ffff:0:a.b.c.d, SIIT
  if (at(1) === 0x64 && at(2) === 0xff && at(3) === 0x9b && zero(0, 1) && zero(4, 12)) return bytes.slice(12, 16); // 64:ff9b::/96, NAT64
  if (at(0) === 0x20 && at(1) === 0x02) return bytes.slice(2, 6);                                  // 2002::/16, 6to4
  return null;
}

export function isPrivateIP(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (!normalized.includes(':')) {
    const octets = v4Octets(normalized);
    return octets !== null && isPrivateV4(octets);
  }
  const bytes = ipv6ToBytes(normalized);
  if (bytes) {
    // Byte-form checks catch EVERY textual representation (canonical or not —
    // `::1`, `0::1`, `0:0:0:0:0:0:0:1` all map to the same bytes), closing the
    // exact-string `=== '::1'` bypass that let `0::1` reach loopback.
    const b0 = bytes[0] ?? 0;
    const b1 = bytes[1] ?? 0;
    const b15 = bytes[15] ?? 0;
    if (bytes.every(b => b === 0)) return true;                              // :: unspecified
    if (bytes.slice(0, 15).every(b => b === 0) && b15 === 1) return true;    // ::1 loopback
    if (b0 === 0xfe && (b1 & 0xc0) === 0x80) return true;                    // fe80::/10 link-local
    if ((b0 & 0xfe) === 0xfc) return true;                                   // fc00::/7 unique-local
    if (b0 === 0xff) return true;                                            // ff00::/8 multicast
    // 64:ff9b:1::/48, local-use NAT64: where the IPv4 sits depends on the prefix length the
    // network chose, so the range is refused whole.
    if (b0 === 0 && b1 === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b && bytes[4] === 0 && bytes[5] === 1) return true;
    const v4 = embeddedV4(bytes);
    return v4 !== null && isPrivateV4(v4);
  }
  // Unparseable (malformed) — conservative string fallback.
  if (normalized === '::1' || normalized === '::') return true;
  if (/^fe[89ab][0-9a-f]:/.test(normalized)) return true;   // link-local
  if (/^f[cd][0-9a-f]{2}:/.test(normalized)) return true;   // unique local
  if (/^ff[0-9a-f]{2}:/.test(normalized)) return true;      // multicast
  return false;
}

// === User/operator network-policy enforcement (SSOT) ===
//
// The single implementation of the configurable outbound `network_policy` gate,
// shared by every agent HTTP surface: `http_request` + `api_setup fetch_token`
// (full-control), `web_research` read/search + `api_setup` bootstrap
// (discovery), and — since PRD Stage 1 §3.8 — every authenticated Google
// Workspace call plus this instance's control-plane calls (connector, via
// core/connector-egress.ts). Previously duplicated in tools/builtin/http.ts
// (applyHostPolicy) and integrations/search/content-extractor.ts
// (assertEgressAllowed); they now delegate here so a policy change is made in
// one place.
//
// This is the USER-POLICY layer that runs BEFORE the SSRF / IP-pinning layer
// (fetchPinned) — protocol + enforce_https + policy + a cheap private-IP
// literal early-out. The DNS-resolve + rebind-safe connection pinning still
// happen in fetchPinned() at connect time.

/**
 * Which egress surface a request rides, TOGETHER with the allowance that
 * surface is entitled to. One discriminated argument, not a surface plus a
 * loose extra parameter: an allowance that belongs to another surface then
 * cannot be handed to this one — the mismatch is a compile error rather than a
 * runtime property somebody has to remember to test.
 *
 * Only the `guarded` policy branches on the surface; `allow-all`/`allow-list`/
 * `deny-all` treat every surface uniformly per host. REQUIRED at every call
 * site — no default is safe (default-open would fail `http_request` open;
 * default-gated would break `web_research`/search).
 *
 *  - 'discovery'     — credential-free reads used to explore: `web_research`
 *                      read/search, `api_setup` bootstrap (openapi/docs GET).
 *                      Open under `guarded` (still SSRF/enforce_https gated).
 *  - 'full-control'  — arbitrary-target, credential-capable: `http_request`
 *                      (any method) and `api_setup fetch_token`. Gated under
 *                      `guarded` (the prompt-injection egress surface).
 *                      `ackHosts` is the union of connected api_profiles'
 *                      human-accepted egress hosts (`custom_endpoint_ack`,
 *                      incl. an OAuth token_url), computed in the handler
 *                      where the ApiStore resolves.
 *  - 'connector'     — a connected integration calling ITS OWN provider with
 *                      the tenant's own grant: every Google Workspace API call
 *                      (`googleFetch`) and the control-plane calls (`cpFetch`).
 *                      Admitted under `guarded` by the call's OWN constant host
 *                      set — never by the baseline, which is a DPA list that is
 *                      also consulted for LLM endpoints, and never by the ack
 *                      set, which belongs to full-control.
 *
 * Why a credentialed surface may pass under `guarded` at all: the axis
 * `guarded` protects is *can a prompt-injected agent steer the target and spend
 * a credential*. A connector call can do neither — the host set is a module
 * constant, the URL is built by the integration, and the credential is the
 * tenant's own grant. The residual risk is CONTENT (an injected agent calling
 * `delete_event`), and that is held by the per-action confirm gate, not here.
 */
export type EgressCall =
  | { surface: 'discovery' }
  | { surface: 'full-control'; ackHosts?: ReadonlySet<string> | undefined }
  | { surface: 'connector'; hosts: ReadonlySet<string> };

/** The surface names alone. Derived so the two can never drift apart. */
export type EgressSurface = EgressCall['surface'];

/**
 * Structural subset of ToolContext the host-policy gate reads. Kept structural
 * (not an import of ToolContext) so this module stays free of a core-context
 * dependency cycle — mirrors how isEndpointAcked takes the ack, not the profile.
 */
export interface HostPolicyContext {
  networkPolicy: NetworkPolicy | undefined;
  allowedHosts: ReadonlySet<string> | undefined;
  allowedWildcards: string[];
  enforceHttps: boolean;
}

/** True iff `hostname` is in the operator floor (exact host or wildcard apex). */
function hostInFloor(hostname: string, ctx: Pick<HostPolicyContext, 'allowedHosts' | 'allowedWildcards'>): boolean {
  if (ctx.allowedHosts?.has(hostname)) return true;
  for (const domain of ctx.allowedWildcards) {
    if (hostname === domain || hostname.endsWith(`.${domain}`)) return true;
  }
  return false;
}

/** The baseline's loopback names: no read of the engine's reaches them by the baseline. */
const BASELINE_LOOPBACK: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '0.0.0.0']);

/**
 * Whether a host the owner typed in the chat counts as named by them for a read once foreign
 * content is in the conversation. Not under `guarded`: there the owner chose to be asked after
 * foreign content, and a typed host joins only the shell's set (`computeShellSet`), where every
 * command asks after foreign content anyway.
 */
export function typedHostNamesRead(ctx: Pick<HostPolicyContext, 'networkPolicy'>): boolean {
  return ctx.networkPolicy !== 'guarded';
}

/**
 * Whether the policy itself names this host for the engine's full-control surface: the guarded
 * baseline (its loopback names left out) under `guarded` and `allow-all`, and the operator floor
 * under every policy but `deny-all`. The origin check counts this for a READ only, once foreign
 * content is in the conversation: a send to such a host the owner did not name keeps asking.
 */
export function policyNamesHost(hostname: string, ctx: Pick<HostPolicyContext, 'networkPolicy' | 'allowedHosts' | 'allowedWildcards'>): boolean {
  // Written as conditions, not a switch: tests/doc-drift.test.ts reads the guard's own deny-all case
  // below by its first `case` label.
  const policy = ctx.networkPolicy;
  if (policy === 'allow-list') return hostInFloor(hostname, ctx);
  if (policy === undefined || policy === 'allow-all' || policy === 'guarded') {
    return (!BASELINE_LOOPBACK.has(hostname) && isGuardedBaselineHost(`https://${hostname}/`)) || hostInFloor(hostname, ctx);
  }
  if (policy === 'deny-all') return false;
  // A policy this code does not know names no host, and a new value fails the build here.
  const _exhaustive: never = policy;
  void _exhaustive;
  return false;
}

/**
 * Apply the configured `network_policy` to a single URL for the given surface.
 * Throws `Blocked: …` (the friendly-message layer rewrites those) when the
 * policy forbids it. Called BEFORE fetchPinned, and re-invoked per redirect hop
 * so an allowed host can't 302 to a forbidden one.
 *
 * The allowance rides inside `call`: `ackHosts` for full-control, the
 * integration's own constant `hosts` for connector. Both are consulted only
 * under `guarded`, and neither can reach the other's branch.
 */
export function assertHostPolicy(
  rawUrl: string,
  call: EgressCall,
  ctx: HostPolicyContext | undefined,
): void {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked: unsupported protocol "${parsed.protocol}"`);
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');

  // HTTPS enforcement (localhost exempted for development).
  if (ctx?.enforceHttps && parsed.protocol === 'http:') {
    if (hostname !== 'localhost' && hostname !== '127.0.0.1' && hostname !== '::1') {
      throw new Error('Blocked: HTTP not allowed — enforce_https is enabled. Use HTTPS.');
    }
  }

  const policy = ctx?.networkPolicy;
  switch (policy) {
    case undefined:
    case 'allow-all':
      break;
    case 'deny-all':
      // Blocks EVERY surface this policy reaches, incl. discovery (web_research)
      // and connector, unlike guarded. The wording says "for this tool"
      // deliberately, and the reason is not cosmetic: it is graded against the
      // scope the policy actually has.
      //
      // ⚠ That scope CHANGED with PRD Stage 1 §3.8, and this comment moves with
      // it. `network_policy` now gates `http_request`, `api_setup`,
      // `web_research` AND the connector surface — every authenticated Google
      // Workspace call plus this instance's control-plane calls
      // (engine-init.ts and the `network_policy` doc in types/config.ts state
      // the same scope; all three move together or two of them lie).
      // Still outside it: the LLM provider call, push notifications, error
      // reporting, IMAP/SMTP mail, voice transcribe/TTS, and a shell command
      // outside sidecar mode (in sidecar mode with the egress proxy, a shell
      // command reaches only what src/shell-sidecar/egress.ts registers: under
      // allow-all and no policy every host, until a tool round starts after the
      // conversation took in foreign content; then, and under guarded, exact
      // host names this policy names plus hosts the owner typed,
      // and under guarded before that round a connected API's host; under
      // allow-list the list; under deny-all none). This list is
      // stated identically in engine-init.ts and types/config.ts; a review found
      // all three carrying DIFFERENT lists in the very change that introduced
      // the sentence claiming they move together.
      //
      // The user-visible consequence is a release note, not a diff line: a
      // tenant on `deny-all` newly loses Google — INCLUDING Gmail-over-OAuth,
      // which the previous scope named as outside. A customer who chose
      // `deny-all` deliberately cannot see that change in a diff, which is why
      // it is written into CHANGELOG.md rather than left here.
      //
      // The text before "for this tool" was "air-gapped isolation", which
      // claimed the machine had no network; that is a stronger promise than the
      // policy makes even now, and it is the phrase this string is graded
      // against. `deny-all` is the mapping key in http.ts's
      // friendlyBlockMessage.
      throw new Error('Blocked: network access denied for this tool (network_policy=deny-all)');
    case 'allow-list':
      // Authoritative operator allow-list, uniform across surfaces.
      if (!ctx || !hostInFloor(hostname, ctx)) {
        throw new Error(`Blocked: hostname "${hostname}" not in network allow-list`);
      }
      break;
    case 'guarded': {
      switch (call.surface) {
        case 'discovery':
          // Credential-free reads stay open (still SSRF/enforce_https gated below).
          break;
        case 'full-control': {
          // Reach only baseline ∪ operator floor ∪ human-accepted profile egress
          // hosts. isGuardedBaselineHost is the EXACT vetted-host set
          // (deliberately stricter than isAllowlistedEndpoint — it excludes the
          // attacker-registerable *.openai.azure.com wildcard + LAN patterns,
          // which must go through the floor/ack instead); the floor is the
          // operator escape hatch; ackHosts admits a connected API's accepted
          // host(s).
          const allowed =
            isGuardedBaselineHost(rawUrl) ||
            (ctx !== undefined && hostInFloor(hostname, ctx)) ||
            (call.ackHosts?.has(hostname) ?? false);
          if (!allowed) {
            throw new Error(`Blocked: hostname "${hostname}" not permitted under guarded egress policy`);
          }
          break;
        }
        case 'connector': {
          // Reach only the call's OWN constant host set ∪ the operator floor.
          // The baseline is NOT consulted: it is a DPA list, also read for LLM
          // endpoints, so widening it to admit Google would assert a contract
          // nobody signed and would quietly permit a model endpoint there.
          const allowed =
            call.hosts.has(hostname) ||
            (ctx !== undefined && hostInFloor(hostname, ctx));
          if (!allowed) {
            throw new Error(`Blocked: hostname "${hostname}" not permitted under guarded egress policy`);
          }
          break;
        }
        default: {
          // Exhaustiveness over the SURFACE. Without it, a new surface value
          // compiles clean and lands in no branch — which under `guarded` is a
          // silent deny, the failure mode that is hardest to attribute.
          const _exhaustiveSurface: never = call;
          void _exhaustiveSurface;
          throw new Error('Blocked: network access denied (unrecognised egress surface)');
        }
      }
      break;
    }
    default: {
      // Fail closed on a value outside the enum (version skew / malformed) —
      // never silently allow. Also a compile-time exhaustiveness check: a new
      // NetworkPolicy value without a case above becomes a type error here.
      const _exhaustive: never = policy;
      void _exhaustive;
      throw new Error('Blocked: network access denied (unrecognised egress policy)');
    }
  }

  // Cheap early-out for literal-IP private targets — fetchPinned catches these
  // anyway, but rejecting before any DNS attempt keeps the error synchronous.
  if (isPrivateIP(hostname)) {
    throw new Error(`Blocked: private IP address "${hostname}"`);
  }
}

/**
 * Throws if `hostname` is a private/reserved/loopback literal IP or resolves to
 * one. Use before opening any non-HTTP connection (IMAP, SMTP, etc.) where the
 * caller supplied a hostname.
 */
export async function assertPublicHost(hostname: string): Promise<void> {
  const cleaned = hostname.replace(/^\[|\]$/g, '');
  if (isPrivateIP(cleaned)) {
    throw new Error(`Blocked: private IP address "${cleaned}"`);
  }
  const resolved = await dns.lookup(cleaned, { all: true, verbatim: true }).catch(() => []);
  for (const record of resolved) {
    if (isPrivateIP(record.address)) {
      throw new Error(`Blocked: "${cleaned}" resolves to private IP "${record.address}"`);
    }
  }
}

/**
 * Throws unless `rawUrl` is an http/https URL whose hostname is not private /
 * reserved / loopback. Use before any `fetch()` of a URL that came from a
 * caller we don't fully trust.
 */
export async function assertPublicUrl(rawUrl: string): Promise<void> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked: unsupported protocol "${parsed.protocol}"`);
  }
  await assertPublicHost(parsed.hostname);
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_REDIRECTS = 5;

/**
 * Resolve `hostname` to an IP, validate it is not private/reserved, and return
 * the first allowed record. Throws `Blocked: ...` on any private hit so the
 * caller treats it the same as the legacy assertPublicHost path.
 *
 * Used by fetchPinned() — the validated IP is fed directly into the http(s)
 * Agent.lookup callback so the subsequent socket connect cannot race a second
 * DNS resolution (DNS-rebinding defense). Literal-IP hostnames short-circuit
 * the DNS call.
 */
async function resolveAndValidate(hostname: string): Promise<{ address: string; family: 4 | 6 }> {
  const cleaned = hostname.replace(/^\[|\]$/g, '');

  // Literal IP — no DNS, validate directly.
  if (cleaned.includes(':') || /^\d+\.\d+\.\d+\.\d+$/.test(cleaned)) {
    if (isPrivateIP(cleaned)) {
      throw new Error(`Blocked: private IP address "${cleaned}"`);
    }
    const family: 4 | 6 = cleaned.includes(':') ? 6 : 4;
    return { address: cleaned, family };
  }

  // 5s timeout race — restores parity with the legacy http.ts validateUrl
  // (a slow / hung resolver would otherwise stall the whole request until
  // upstream socket timeout). .unref() so the timer doesn't keep the event
  // loop alive past a faster resolution.
  const dnsTimeout = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error('DNS timeout')), 5_000).unref();
  });
  const resolved = await Promise.race([
    dns.lookup(cleaned, { all: true, verbatim: true }),
    dnsTimeout,
  ]).catch(() => [] as Array<{ address: string; family: number }>);
  if (resolved.length === 0) {
    // No records (or timeout / DNS error) — short-circuit the connect with a
    // Blocked error rather than letting the OS re-resolve (which would reopen
    // the rebind window). Callers see "did not resolve" instead of NXDOMAIN
    // detail — acceptable trade for fail-closed rebind safety.
    throw new Error(`Blocked: hostname "${cleaned}" did not resolve to any IP`);
  }
  for (const record of resolved) {
    if (isPrivateIP(record.address)) {
      throw new Error(`Blocked: "${cleaned}" resolves to private IP "${record.address}"`);
    }
  }
  const first = resolved[0]!;
  // Defense-in-depth: a record without an `address` would silently produce a
  // broken pin (Node 22 surfaces this downstream as the cryptic
  // `ERR_INVALID_IP_ADDRESS: Invalid IP address: undefined`). Fail closed with
  // an explicit message so the caller / operator sees the real problem.
  if (typeof first.address !== 'string' || first.address.length === 0) {
    throw new Error(`Blocked: DNS returned a record without an address for "${cleaned}"`);
  }
  const family: 4 | 6 = first.family === 6 ? 6 : 4;
  return { address: first.address, family };
}

/**
 * Build an http(s) Agent whose `lookup` always returns `pinnedIp` — closes the
 * DNS-rebinding window between validation and connect. The Agent is single-use
 * (`keepAlive:false`) so a long-lived process doesn't cache a stale pin.
 *
 * Node's lookup callback has TWO signatures depending on `options.all`:
 *  - `all === false` (legacy):  `callback(err, address, family)`
 *  - `all === true`  (Node 18+): `callback(err, [{ address, family }, ...])`
 *
 * Node 22's `net.Socket.connect` path (via `lookupAndConnectMultiple`) ALWAYS
 * sets `{ all: true }` — if we hand it back a plain string as the 2nd arg, it
 * iterates the string character-by-character looking for `record.address`,
 * pulls `undefined`, and throws `ERR_INVALID_IP_ADDRESS: Invalid IP address:
 * undefined` on the connect attempt. This silently broke every fetchPinned()
 * call on staging (caught 2026-05-23 in HN-launch smoke: web_research read
 * universal-fail).
 *
 * We branch on `options.all` so the same agent works whether the caller asks
 * for one-shot or all-records resolution. Both branches return the SAME pinned
 * IP — the rebind defense is preserved.
 */
export function __pinnedAgentForTests(protocol: 'http:' | 'https:', pinnedIp: string, family: 4 | 6): http.Agent | https.Agent {
  return pinnedAgent(protocol, pinnedIp, family);
}

function pinnedAgent(protocol: 'http:' | 'https:', pinnedIp: string, family: 4 | 6): http.Agent | https.Agent {
  type LookupOptions = { all?: boolean | undefined } | undefined;
  type LookupAllCallback = (
    err: NodeJS.ErrnoException | null,
    addresses: Array<{ address: string; family: number }>,
  ) => void;
  type LookupSingleCallback = (
    err: NodeJS.ErrnoException | null,
    address: string,
    family: number,
  ) => void;
  const lookup = (
    _hostname: string,
    options: LookupOptions,
    callback: LookupAllCallback | LookupSingleCallback,
  ): void => {
    if (options?.all === true) {
      (callback as LookupAllCallback)(null, [{ address: pinnedIp, family }]);
    } else {
      (callback as LookupSingleCallback)(null, pinnedIp, family);
    }
  };
  const opts = { keepAlive: false, lookup };
  return protocol === 'https:' ? new https.Agent(opts) : new http.Agent(opts);
}

/** Credential headers that must NOT survive a cross-origin redirect. WHATWG
 *  fetch() strips only authorization/cookie/proxy-authorization, but the engine
 *  forwards API keys as x-api-key (custom-provider probe) and recognises
 *  x-api-key/x-auth-token/x-csrf-token as credentials elsewhere (REDACTED_HEADERS
 *  in http.ts). The pre-flight egress secret scan runs ONCE (not per hop) and
 *  only matches SECRET_PATTERNS, so a key that doesn't match a regex would
 *  otherwise replay off-origin — strip these too. */
const CROSS_ORIGIN_DROP_HEADERS = new Set([
  'authorization', 'cookie', 'proxy-authorization',
  'x-api-key', 'x-auth-token', 'x-csrf-token',
]);

/**
 * Mirror WHATWG `fetch()` redirect semantics: when a redirect hop changes
 * origin, drop credential headers (Authorization / Cookie / Proxy-Authorization)
 * so they are not replayed to the new origin. Our hand-rolled redirect loops
 * (`fetchWithValidatedRedirects`, `fetchWithPublicRedirects`) re-issue the
 * request with the ORIGINAL headers each hop, so without this an auth header —
 * worst case the engine-attached OAuth2 `Bearer <vault access_token>`, which is
 * deliberately exempt from the egress secret scan — would leak verbatim to
 * whatever host a profiled API 30x-redirects to (an open redirect → credential
 * exfil). Same-origin hops keep all headers. Fails closed: if either URL can't
 * be parsed, the headers are stripped.
 */
export function redirectHopHeaders(
  headers: Record<string, string>,
  fromUrl: string,
  toUrl: string,
  // One more header to treat as a credential for this request. The fixed set
  // below cannot know the slot an `auth.type: 'header'` api_profile names — it
  // is whatever the API calls its key (`Private-Token`, `X-Shopify-Access-Token`)
  // — and the engine fills that slot from the vault, exempt from the egress
  // scan. Without this, one cross-origin hop replays it verbatim.
  extraDropHeader?: string | undefined,
): Record<string, string> {
  let sameOrigin = false;
  try {
    sameOrigin = new URL(fromUrl).origin === new URL(toUrl).origin;
  } catch {
    sameOrigin = false; // unparseable → treat as cross-origin, strip credentials
  }
  if (sameOrigin) return headers;
  const extra = extraDropHeader?.toLowerCase();
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (CROSS_ORIGIN_DROP_HEADERS.has(lower) || (extra !== undefined && lower === extra)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * True when a redirect hop changes origin. The body counterpart to
 * `redirectHopHeaders`: a 307/308 preserves the method + request body, so a
 * cross-origin hop would replay the body verbatim to the new origin. Used to
 * drop a preserved body when the origin changes, so a secret carried in the
 * body — e.g. an OAuth `client_secret` POST whose `token_url` issues an open
 * redirect — is not exfiltrated off-origin (the header strip alone misses it).
 * Fails closed: an unparseable URL is treated as cross-origin.
 */
export function isCrossOriginHop(fromUrl: string, toUrl: string): boolean {
  try {
    return new URL(fromUrl).origin !== new URL(toUrl).origin;
  } catch {
    return true;
  }
}

/** Convert init.headers (HeadersInit) into a flat Record<string, string>. */
export function flattenHeaders(input: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  if (input instanceof Headers) {
    input.forEach((value, key) => { out[key] = value; });
    return out;
  }
  if (Array.isArray(input)) {
    for (const [k, v] of input) {
      if (typeof k === 'string' && typeof v === 'string') out[k] = v;
    }
    return out;
  }
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

/** Materialise init.body into a Buffer (or undefined). Streams are not supported. */
async function materialiseBody(body: BodyInit | null | undefined): Promise<Buffer | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (body instanceof Blob) return Buffer.from(await body.arrayBuffer());
  // ReadableStream / FormData / URLSearchParams — not used by the SSRF callers.
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8');
  throw new Error('fetchPinned: unsupported body type — only string/Buffer/Uint8Array/Blob/URLSearchParams are accepted');
}

/**
 * Information passed to a fetchPinned transport: the URL parts after policy
 * + DNS validation, plus the pre-resolved IP the connection MUST pin to.
 *
 * The default transport uses node:http(s) with an Agent.lookup override.
 * Tests inject a stub via setPinnedTransportForTests() so they don't need to
 * spin up real servers OR rely on a globalThis.fetch monkey-patch (which
 * would bypass the rebind defense entirely).
 */
export interface PinnedTransportInput {
  url: string;
  hostname: string;        // original (vhost / SNI)
  pinnedIp: string;        // validated address
  family: 4 | 6;
  port: number;
  method: string;
  headers: Record<string, string>;
  body: Buffer | undefined;
  signal: AbortSignal | undefined;
  protocol: 'http:' | 'https:';
}
export type PinnedTransport = (input: PinnedTransportInput) => Promise<Response>;

/**
 * The headers to send: the caller's, with the body framed by its real byte length.
 *
 * Without a length, `req.write(body); req.end()` makes Node send `Transfer-Encoding: chunked`,
 * and a receiver may refuse that on a request with a body. The control plane does (411, its body
 * cap cannot count a chunked upload), which broke every `cpFetch` call to it with a body.
 * The body is already a complete Buffer here, so its length is known and nothing is streamed.
 *
 * Any framing the caller set is replaced, in any case spelling, with or without a body: a
 * `content-length` because the Buffer (or nothing) is what gets sent and a stale length would cut
 * the body short or stall the receiver,
 * and a `transfer-encoding` because next to a length, or with a value Node does not frame, it
 * leaves the receiver and anything in front of it to disagree about where the body ends. Header
 * names and values reach here from the model through `http_request`.
 */
function headersWithLength(headers: Record<string, string>, body: Buffer | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (lower !== 'content-length' && lower !== 'transfer-encoding') out[name] = value;
  }
  // Without a body Node frames the request itself (nothing for GET, a zero length for POST).
  if (body !== undefined) out['content-length'] = String(body.length);
  return out;
}

const defaultTransport: PinnedTransport = (input) => {
  const agent = pinnedAgent(input.protocol, input.pinnedIp, input.family);

  return new Promise<Response>((resolve, reject) => {
    let aborted = false;
    const requestModule = input.protocol === 'https:' ? https : http;
    const parsedPath = new URL(input.url);
    const req = requestModule.request({
      protocol: input.protocol,
      hostname: input.hostname,   // original — drives Host header AND SNI fallback
      port: input.port,
      method: input.method,
      path: `${parsedPath.pathname}${parsedPath.search}`,
      headers: headersWithLength(input.headers, input.body),
      agent,
      // Explicit servername preserves SNI in case a future Node release
      // changes the implicit-fallback behaviour. The pinned Agent forces the
      // TCP target to be `pinnedIp` regardless.
      servername: input.protocol === 'https:' ? input.hostname : undefined,
    }, (incoming: IncomingMessage) => {
      try {
        const status = incoming.statusCode ?? 0;
        const statusText = incoming.statusMessage ?? '';
        const respHeaders = new Headers();
        appendIncomingHeaders(respHeaders, incoming.headers);
        const bodyStream = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
        // Construct Response: 204/304/205 disallow a body per spec.
        const responseBody = (status === 204 || status === 304 || status === 205) ? null : bodyStream;
        const response = new Response(responseBody, { status, statusText, headers: respHeaders });
        resolve(response);
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });

    req.on('error', (err: NodeJS.ErrnoException) => {
      if (aborted) return;
      reject(err);
    });

    const signal = input.signal;
    if (signal) {
      const onAbort = () => {
        aborted = true;
        req.destroy(new Error('aborted'));
        const reason: unknown = signal.reason;
        reject(reason instanceof Error ? reason : new Error('aborted'));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (input.body !== undefined) req.write(input.body);
    req.end();
  });
};

let activeTransport: PinnedTransport = defaultTransport;

/**
 * The REAL transport, for tests that must see what goes on the wire. Every other test replaces
 * the transport, so none of them can see a header Node adds or leaves out while sending — which
 * is how a chunked body reached a receiver that refuses one with every test green.
 *
 * Guarded like {@link setPinnedTransportForTests}: this sends to whatever `pinnedIp` it is given
 * and skips the address validation `fetchPinned` performs, so it must not be reachable outside
 * a test process.
 */
export function defaultPinnedTransportForTests(): PinnedTransport {
  if (process.env['NODE_ENV'] !== 'test' && !process.env['VITEST']) {
    throw new Error('defaultPinnedTransportForTests is for tests only');
  }
  return defaultTransport;
}

/**
 * Replace the transport used by fetchPinned. Test-only — production code MUST
 * use the default. Returns a restore handle; call it to reinstate the default.
 *
 * Why this seam exists: the rebind defense LIVES in fetchPinned (DNS resolve +
 * Agent.lookup pinning). If tests mocked the legacy `globalThis.fetch` the
 * defense would be silently bypassed in tests AND the tests wouldn't notice.
 * By making the transport an injection seam, tests get to assert that the
 * pinned IP arrives at the transport unchanged — which IS the contract.
 */
export function setPinnedTransportForTests(transport: PinnedTransport): () => void {
  // Safety guard: the test seam rewires the SSRF transport globally for the
  // whole process — if a non-test caller (or a supply-chained dep) reached
  // it, every fetchPinned() would be diverted, silently bypassing the rebind
  // defense this PR is built to provide. Vitest sets both VITEST and
  // NODE_ENV='test' by default.
  if (process.env['NODE_ENV'] !== 'test' && !process.env['VITEST']) {
    throw new Error('setPinnedTransportForTests is for tests only');
  }
  activeTransport = transport;
  return () => { activeTransport = defaultTransport; };
}

/**
 * A store pass refused the request as it is formed (its path, its body, its headers): nothing was
 * sent. Its own class, so a caller tells it from the network policy's refusals, which name the
 * host; the message still starts with `Blocked:` like every refusal here.
 */
export class StoreRequestRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreRequestRefusedError';
  }
}

/**
 * SSRF-safe fetch: resolves DNS once, validates the IP, then pins the http(s)
 * connection to that IP via Agent.lookup. The original hostname is preserved
 * in the URL path (so the Host header is correct) and reaches TLS as SNI (since
 * https.Agent falls back to the request's hostname when servername is unset).
 *
 * Closes the DNS-rebinding window — the legacy
 * `assertPublicUrl(url); fetch(url)` flow allowed a low-TTL record to flip
 * public→loopback between the validation and the socket connect. Here, the
 * socket connect re-uses the validated IP without re-querying DNS.
 *
 * Does NOT follow redirects (use fetchWithPublicRedirects for that).
 * Aborts on init.signal; respects init.method/headers/body.
 */
export async function fetchPinned(url: string, init: RequestInit = {}, pass?: StorePass): Promise<Response> {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked: unsupported protocol "${parsed.protocol}"`);
  }
  const headers = flattenHeaders(init.headers);
  // A Shopify store gets no request from this engine for now (`shopify-host.ts`). Here, where every
  // pinned request and every redirect hop is sent, by the URL and by a Host header a caller set,
  // which names the server that answers whatever the URL says.
  // Every host-named key counts: a plain object can carry `Host` and `host` side by side, and the
  // transport sends the last one. A value is not always one clean host, so it is split on the
  // characters that cannot be part of one, and each piece is read as it is and with whatever
  // follows its last colon cut.
  const hostHeaders = Object.entries(headers).filter(([h]) => h.toLowerCase() === 'host').map(([, v]) => v);
  const namesStore = (v: string): boolean => v.split(/[\s,/@]+/).some((piece) =>
    isShopifyAdminHost(piece) || isShopifyAdminHost(piece.replace(/:[^:\]]*$/, '')));
  const toStore = isShopifyAdminHost(parsed.hostname) || hostHeaders.some(namesStore);
  if (pass !== undefined) {
    // A store pass reaches its own store and nothing else (`store-pass.ts`), checked here on
    // the URL as it is finally sent, on every hop.
    const refusal = toStore ? storePassRefusal(parsed, headers, pass, init.method ?? 'GET') : 'a store pass reaches only its own store';
    if (refusal !== null) throw new StoreRequestRefusedError(`Blocked: request to a Shopify store refused: ${refusal}. ${storeRefusalNext(refusal)}`);
    // The exchange's body is digested as the bytes it is sent as; a body that is not a string
    // is not the one serialised for it.
    if (pass.kind === 'exchange' && typeof init.body !== 'string') {
      throw new StoreRequestRefusedError('Blocked: request to a Shopify store refused: the token exchange sends its body as a string. Do not retry it with changed headers or a changed address.');
    }
  } else if (toStore) {
    // Without a pass: a Host header that names a store while the URL does not is the header's
    // fault; a store URL is a page fetch (web search, watch, discovery, calendar, connector),
    // since the request tool sends a store's data only with a pass and refuses before here.
    throw new Error(`Blocked: ${isShopifyAdminHost(parsed.hostname) ? SHOPIFY_PAGES : SHOPIFY_HOST_HEADER}`);
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  const { address: pinnedIp, family } = await resolveAndValidate(hostname);

  // Ensure Host header is the original vhost — required for correct vhost
  // routing AND for the SNI fallback (http.request uses options.host for SNI
  // when servername is unset).
  if (!Object.keys(headers).some(h => h.toLowerCase() === 'host')) {
    headers['host'] = parsed.host;
  }

  const method = (init.method ?? 'GET').toUpperCase();
  const body = await materialiseBody(init.body);
  if (pass !== undefined) {
    // After the body is bytes: the exchange's pass names those bytes, and is spent here.
    const bodyRefusal = storePassBodyRefusal(pass, body, headers);
    if (bodyRefusal !== null) throw new StoreRequestRefusedError(`Blocked: request to a Shopify store refused: ${bodyRefusal}. ${storeRefusalNext(bodyRefusal)}`);
  }

  // Default port matches Node's URL behaviour (empty → protocol default).
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);

  // Past every refusal above, which sends nothing: from here the calling tool may take data
  // from the server, so its connection's grant enters the conversation's set
  // (`CallSlot.contactedNetwork`).
  noteNetworkContact();
  return activeTransport({
    url,
    hostname,
    pinnedIp,
    family,
    port,
    method,
    headers,
    body,
    signal: init.signal ?? undefined,
    protocol: parsed.protocol as 'http:' | 'https:',
  });
}

/** Append node:http IncomingHttpHeaders into a Headers (multi-value safe). */
function appendIncomingHeaders(target: Headers, src: IncomingHttpHeaders): void {
  for (const [name, value] of Object.entries(src)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) target.append(name, v);
    } else {
      target.append(name, String(value));
    }
  }
}

/**
 * Throws the redirect refusal when a hop without a store pass leads to a Shopify store: the
 * request did not go to one, so the store would be reached by whatever the server answered.
 */
export function refuseRedirectToStore(hopUrl: string): void {
  if (isShopifyAdminUrl(hopUrl)) throw new Error(`Blocked: ${SHOPIFY_REDIRECT}`);
}

/**
 * Fetch a URL after validating that every hop (initial + each redirect) targets
 * a public host. Returns the final non-redirect response. Re-throws the
 * `Blocked: ...` error on any private-IP hit, so callers don't need their own
 * validation.
 *
 * Each hop is dispatched via fetchPinned() — the connection is pinned to the
 * pre-validated IP, closing the DNS-rebinding window between validation and
 * connect.
 *
 * Notes:
 *  - `init.redirect` is irrelevant — this helper always does its own redirect
 *    handling so it can re-validate each hop.
 *  - 301/302/303 with non-GET methods are rewritten to GET per RFC 9110, body
 *    dropped, to match `fetch()` default-redirect semantics.
 */
export async function fetchWithPublicRedirects(
  url: string,
  init: RequestInit = {},
  opts: { maxRedirects?: number; pass?: StorePass } = {},
): Promise<Response> {
  const max = opts.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  let currentUrl = url;
  let method = (init.method ?? 'GET').toUpperCase();
  let body = init.body;
  // Carried explicitly so credential headers can be dropped on a cross-origin
  // hop (mirror fetch()); see redirectHopHeaders.
  let headers = flattenHeaders(init.headers);

  for (let i = 0; i <= max; i++) {
    const hopInit: RequestInit = {
      ...init,
      method,
      headers,
    };
    if (body !== undefined) {
      hopInit.body = body;
    } else {
      delete (hopInit as { body?: unknown }).body;
    }
    // A hop to a store, from a request that was not one, is a redirect the engine does not follow.
    if (i > 0 && opts.pass === undefined) refuseRedirectToStore(currentUrl);
    const response = await fetchPinned(currentUrl, hopInit, opts.pass);

    if (!REDIRECT_STATUSES.has(response.status)) {
      return response;
    }

    const location = response.headers.get('location');
    if (!location) {
      throw new Error(`Blocked: redirect without location header (${response.status})`);
    }
    if (i === max) {
      throw new Error(`Blocked: too many redirects (>${max})`);
    }

    const nextUrl = new URL(location, currentUrl).toString();
    // 301/302 → GET for non-GET/HEAD; 303 → GET always (per RFC 9110).
    if (response.status === 303 && method !== 'GET' && method !== 'HEAD') {
      method = 'GET';
      body = undefined;
    } else if ((response.status === 301 || response.status === 302) && method !== 'GET' && method !== 'HEAD') {
      method = 'GET';
      body = undefined;
    }
    // Drop credential headers before a cross-origin hop (mirror fetch()).
    headers = redirectHopHeaders(headers, currentUrl, nextUrl);
    // A 307/308 preserves the body — drop it too on a cross-origin hop so a
    // secret in the body is not replayed off-origin, degrading to a bodyless
    // GET (matches the 301/302/303 rewrite path).
    if (body !== undefined && isCrossOriginHop(currentUrl, nextUrl)) {
      method = 'GET';
      body = undefined;
    }
    currentUrl = nextUrl;
  }

  throw new Error('Blocked: redirect handling failed');
}
