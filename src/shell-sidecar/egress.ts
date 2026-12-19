/**
 * The engine side of the egress proxy for shell calls (PRD 152 v2 §4.2, W2).
 *
 * In sidecar mode a shell call has no route but the tenant's egress proxy. For each call the
 * engine mints a credential, registers it with the proxy together with the hosts the call may
 * reach, passes it to the call as its proxy, and afterwards revokes it and reads which
 * connections the proxy refused, so the model can be told instead of retrying spellings.
 *
 * Every failure here leaves the call without a proxy, which means without a network: the
 * sidecar has no other route. Nothing here can widen what a call reaches beyond the set it
 * computes from `network_policy`.
 */

import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import type { NetworkPolicy } from '../contract/vocab.js';
import { guardedBaselineHostList } from '../core/llm/endpoint-allowlist.js';
import { capTimeout } from './protocol.js';
import { CRED_RE, DENIAL_REASONS, MAX_TTL_S, type DenialReason } from '../egress-proxy/registry.js';
import { isExactHostname } from '../egress-proxy/policy.js';

export const DEFAULT_EGRESS_PROXY_URL = 'http://proxy:3129';
export const DEFAULT_EGRESS_SHELL_PROXY = 'proxy:3128';
/** Each request to the proxy's admin listener; it is on the tenant's internal network. The
 *  limit is the socket's idle time, not a total. The requests take no stop signal on purpose,
 *  above all `finish`'s: it revokes the credential after the command, and it has to do that for
 *  a stopped run too, on its error path as on its success path. */
export const ADMIN_TIMEOUT_MS = 2_000;
/** The proxy takes at most this many names in a set (`MAX_SET_SIZE` in its policy). */
export const MAX_SHELL_SET = 256;
/** Denial lines shown to the model; the rest are counted. */
export const MAX_DENIAL_LINES = 10;
/** How much of a refused host a denial line shows. */
const MAX_SHOWN_HOST = 100;

/** The proxy variables a call must not bring itself: only the engine's own reach the call. */
export const PROXY_ENV_NAMES = [
  'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
  'NODE_USE_ENV_PROXY',
] as const;

/** The policy inputs, as `assertHostPolicy` reads them for the full-control surface. */
export interface ShellPolicyInput {
  readonly networkPolicy: NetworkPolicy | undefined;
  readonly allowedHosts: ReadonlySet<string> | undefined;
  readonly allowedWildcards: readonly string[] | undefined;
  readonly ackHosts: ReadonlySet<string> | undefined;
  /**
   * The hosts the owner typed in this thread, oldest first (`OwnerKnownTargets.typedHosts`). They
   * join under `guarded` and, once the call's batch started tainted, under `allow-all` and no
   * policy, after the policy's hosts and only into the room the proxy has left, newest first. Under `allow-list` the
   * operator's list is the boundary, as it is for the engine's own requests.
   */
  readonly typedHosts?: readonly string[] | undefined;
  /**
   * Whether the call's batch started after the conversation had taken in foreign content
   * (`Agent.batchStartedTainted`). The set is fixed then: a shell call reaches a host after taint
   * only if the engine would pass a read of it without asking, and then for any method, since the
   * proxy sees a host name and nothing else.
   */
  readonly tainted: boolean;
}

export type ShellSet =
  | { kind: 'all' }
  | { kind: 'hosts'; hosts: string[]; dropped: string[] }
  | { kind: 'none'; why: string };

/**
 * The hosts a shell call may reach: what `network_policy` lets the engine's full-control
 * surface reach (`assertHostPolicy`, src/core/network-guard.ts), in the form the proxy takes.
 * An entry the proxy cannot take is dropped and named, never widened: a `*.example.com`
 * floor entry (the proxy takes exact names only), an IP literal, a name with upper case
 * (`assertHostPolicy` compares a lower-case host to the entry as written, so it is dead there
 * too). The baseline's `localhost` and IP literals are dropped the same way; the proxy refuses
 * private addresses anyway.
 *
 * Once the call's batch started tainted, the set is what the engine counts for a read without
 * asking, as far as a host name can say it: the baseline, the floor and the hosts the owner typed.
 * A connected API's host is left out (the engine counts it for a read only, the shell would reach
 * it for any method, and the shell carries no credential for it), and `allow-all` no longer means
 * every host.
 */
export function computeShellSet(input: ShellPolicyInput): ShellSet {
  const policy = input.networkPolicy;
  let candidates: unknown[];
  switch (policy) {
    // As `assertHostPolicy`: no policy at all is `allow-all`.
    case undefined:
    case 'allow-all':
      if (!input.tainted) return { kind: 'all' };
      candidates = [...guardedBaselineHostList().filter((h) => h !== 'localhost'), ...(input.allowedHosts ?? [])];
      break;
    case 'deny-all':
      return { kind: 'none', why: 'the network policy is deny-all' };
    case 'allow-list':
      candidates = [...(input.allowedHosts ?? [])];
      break;
    case 'guarded':
      // The baseline's loopback names are left out: a shell call has no business there, and the
      // proxy refuses a private address anyway.
      candidates = [
        ...guardedBaselineHostList().filter((h) => h !== 'localhost'),
        ...(input.allowedHosts ?? []),
        ...(input.tainted ? [] : (input.ackHosts ?? [])),
      ];
      break;
    default: {
      const _exhaustive: never = policy;
      void _exhaustive;
      return { kind: 'none', why: 'the network policy is not recognised' };
    }
  }
  const hosts = new Set<string>();
  const dropped: string[] = [];
  for (const c of candidates) {
    if (typeof c === 'string' && isExactHostname(c)) hosts.add(c);
    else if (typeof c === 'string' && !guardedBaselineHostList().includes(c)) dropped.push(c);
  }
  for (const w of input.allowedWildcards ?? []) dropped.push(`*.${w}`);
  if (hosts.size > MAX_SHELL_SET) {
    return { kind: 'none', why: `the network policy names more than ${String(MAX_SHELL_SET)} hosts, more than the egress proxy takes` };
  }
  const typed = policy === 'allow-list' ? [] : (input.typedHosts ?? []);
  for (let i = typed.length - 1; i >= 0 && hosts.size < MAX_SHELL_SET; i--) {
    const h = typed[i];
    if (typeof h === 'string' && isExactHostname(h)) hosts.add(h);
  }
  return { kind: 'hosts', hosts: [...hosts].sort(), dropped };
}

/** A fresh credential: 32 random bytes, base64url without padding (43 characters). */
export function mintCredential(): string {
  const cred = randomBytes(32).toString('base64url');
  if (!CRED_RE.test(cred)) throw new Error('egress credential has the wrong shape');
  return cred;
}

/** The proxy URL a call gets. The password is fixed and ignored by the proxy: node's fetch
 *  sends no `Proxy-Authorization` for a URL whose password is empty. */
export function shellProxyUrl(cred: string, shellProxy: string): string {
  return `http://${cred}:x@${shellProxy}`;
}

/** The env a registered call gets. `NODE_USE_ENV_PROXY` makes node (22) use the proxy at all. */
export function proxyEnv(cred: string, shellProxy: string): Record<string, string> {
  const url = shellProxyUrl(cred, shellProxy);
  return {
    HTTPS_PROXY: url, https_proxy: url, HTTP_PROXY: url, http_proxy: url, NODE_USE_ENV_PROXY: '1',
  };
}

/**
 * The forms of the credential a call prints without trying (`env`, `curl -v`, `set -x`). This is
 * hygiene, not a boundary; what bounds it is that the credential is revoked before the result
 * goes back, and that it reaches only the set.
 */
export function credentialForms(cred: string): string[] {
  const forms = new Set<string>([cred]);
  for (const plain of [`${cred}:x`, `${cred}:`, cred]) {
    forms.add(Buffer.from(plain).toString('base64'));
    forms.add(Buffer.from(plain).toString('base64url'));
  }
  return [...forms];
}

export function redactCredential(text: string, cred: string): string {
  let out = text;
  for (const form of credentialForms(cred)) out = out.split(form).join('[egress credential]');
  return out;
}

const SHELL_PROXY_RE = /^[A-Za-z0-9.-]+:[0-9]{1,5}$/;

export interface AdminResponse { status: number; body: string }
export type AdminCall = (method: 'PUT' | 'DELETE' | 'GET', path: string, body?: string) => Promise<AdminResponse>;

/** A request to the proxy's admin listener, by `node:http` (its address is a private Docker
 *  address). The URL carries the credential, so it is never put into an error message. */
export function adminCaller(baseUrl: string, secret: string): AdminCall {
  const base = new URL(baseUrl);
  if (base.protocol !== 'http:') throw new Error('LYNOX_EGRESS_PROXY_URL must be an http:// URL');
  return (method, path, body) => new Promise((resolve, reject) => {
    const req = request({
      host: base.hostname,
      port: base.port === '' ? 80 : Number(base.port),
      method,
      path,
      headers: {
        authorization: `Bearer ${secret}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }),
      },
      timeout: ADMIN_TIMEOUT_MS,
    }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size <= 256 * 1024) chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', () => reject(new Error('egress proxy: the answer broke off')));
    });
    req.on('timeout', () => req.destroy(new Error('egress proxy: no answer in time')));
    req.on('error', (err) => reject(new Error(err.message.startsWith('egress proxy:') ? err.message : 'egress proxy: not reachable')));
    req.end(body);
  });
}

const REASON_TEXT: Record<Exclude<DenialReason, 'not-in-set'>, string> = {
  'plain-http': 'only HTTPS is allowed; use https://',
  'port': 'only HTTPS on port 443 is allowed',
  'bad-target': 'not a host the proxy can connect to',
  'ssrf': 'a private or internal address',
  'sni-mismatch': 'the TLS server name did not match the host',
  'no-sni': 'the TLS connection named no server',
  'bad-hello': 'the TLS connection did not start properly',
  'hello-timeout': 'the TLS connection did not start in time',
};

/**
 * What the owner writing `host` in this chat would let reach it, for a call under `input`:
 * `'shell'` (shell commands only), `'every-tool'`, or `'none'`. Decided by `computeShellSet` itself,
 * with the host added as the newest typed host, so the line a refused host gets cannot promise
 * what the set does not do: an IP literal, a set the policy's own hosts already fill, and
 * `allow-list` (which takes no typed hosts) all come out `'none'`. Under `guarded` the engine's own
 * requests still reach only the baseline, the floor and accepted hosts (`assertHostPolicy`), so a
 * typed host opens the shell alone; under `allow-all` and no policy a typed host is known to every
 * tool (`OwnerKnownTargets`).
 */
export function typedHostReach(host: string, input: ShellPolicyInput): 'shell' | 'every-tool' | 'none' {
  const set = computeShellSet({ ...input, typedHosts: [...(input.typedHosts ?? []), host] });
  const admitted = set.kind === 'all' || (set.kind === 'hosts' && set.hosts.includes(host));
  if (!admitted) return 'none';
  return input.networkPolicy === 'guarded' ? 'shell' : 'every-tool';
}

/** The lines a host outside the call's set gets, by what writing it in the chat would do (U-779). */
const NOT_IN_SET_TEXT = {
  shell: 'not reachable from shell commands under the current network policy. Do not try other spellings. '
    + 'Tell the user in one sentence that if the owner of this instance writes this host name in this chat, shell commands in this chat '
    + 'may reach it from then on, sending data to it included, so the owner should write it only if they trust that host',
  everyTool: 'not reachable from shell commands under the current network policy. Do not try other spellings. '
    + 'Tell the user in one sentence that if the owner of this instance writes this host name in this chat, every tool in this chat '
    + 'may reach it from then on, sending data to it included, so the owner should write it only if they trust that host',
  notOnList: 'not on the operator\'s list of allowed hosts, and only that list decides. Writing this host name in the chat does not add it. '
    + 'Do not try other spellings. Tell the user in one sentence that only the operator of this instance can add this host to that list',
  setFull: 'not reachable from shell commands under the current network policy, and writing it in the chat would not change that. '
    + 'Do not try other spellings. Tell the user in one sentence that only the operator of this instance can make it reachable for shell commands',
  address: 'shell commands reach hosts by name only, never by an IP address, and nothing in this chat or in the settings changes that. '
    + 'Do not try other spellings and do not look up a name for this address. '
    + 'Tell the user in one sentence that shell commands reach hosts only by name, so this needs the host\'s name instead of its address',
} as const;

/** An IP address as the proxy reports a target: IPv6 (a colon), or a last label that is a number,
 *  the form `isExactHostname` turns away. */
function isAddressLiteral(host: string): boolean {
  if (host.includes(':')) return true;
  const last = host.slice(host.lastIndexOf('.') + 1);
  return /^(?:[0-9]+|0x[0-9a-f]*)$/i.test(last);
}

/** The reason a line gives. A host outside the set says what would let a shell call reach it. */
function reasonText(reason: DenialReason, host: string, input: ShellPolicyInput): string {
  if (reason !== 'not-in-set') return REASON_TEXT[reason];
  switch (typedHostReach(host, input)) {
    case 'shell': return NOT_IN_SET_TEXT.shell;
    case 'every-tool': return NOT_IN_SET_TEXT.everyTool;
    case 'none':
      // The set takes names only, from every source: no list and no chat makes an address reachable.
      if (isAddressLiteral(host)) return NOT_IN_SET_TEXT.address;
      return input.networkPolicy === 'allow-list' ? NOT_IN_SET_TEXT.notOnList : NOT_IN_SET_TEXT.setFull;
  }
}

function shownHost(raw: string): string {
  // For plain http and a bad target the proxy keeps the raw target; show only its host.
  let host = raw;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      host = new URL(raw).hostname;
    } catch { /* keep the raw form, cleaned below */ }
  }
  host = host.replace(/[^\x21-\x7e]/g, '?');
  // The right end is kept: the registrable domain, the part a reader judges a host by, is at the end.
  return host.length > MAX_SHOWN_HOST ? `…${host.slice(-MAX_SHOWN_HOST)}` : host;
}

/** The lines the model reads about refused connections, from the proxy's `GET /denials` body, for
 *  the call's policy inputs (`input`, the ones its set was computed from). Anything that is not
 *  exactly the denial shape is left out, not passed through. */
export function denialLines(body: string, input: ShellPolicyInput): string[] {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return ['- the egress proxy sent a list of refused connections that could not be read'];
  }
  if (!Array.isArray(raw)) return ['- the egress proxy sent a list of refused connections that could not be read'];
  const seen = new Map<string, string>();
  for (const d of raw) {
    if (d === null || typeof d !== 'object') continue;
    const { host, port, reason } = d as Record<string, unknown>;
    if (typeof host !== 'string' || typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) continue;
    if (typeof reason !== 'string' || !(DENIAL_REASONS as readonly string[]).includes(reason)) continue;
    const shown = shownHost(host);
    const key = `${shown}\0${String(port)}\0${reason}`;
    if (!seen.has(key)) {
      const target = port === 0 ? JSON.stringify(shown) : `${JSON.stringify(shown)} port ${String(port)}`;
      seen.set(key, `- refused ${target}: ${reasonText(reason as DenialReason, host, input)}.`);
    }
  }
  const lines = [...seen.values()];
  if (lines.length <= MAX_DENIAL_LINES) return lines;
  return [...lines.slice(0, MAX_DENIAL_LINES), `- and ${String(lines.length - MAX_DENIAL_LINES)} more`];
}

/** One call's use of the proxy. */
export interface ShellEgress {
  /** What the call's env gets: the proxy variables, or nothing (no network). */
  readonly env: Readonly<Record<string, string>>;
  /** Removes the credential from text the call produced. */
  redact(text: string): string;
  /** Revokes the credential and returns the network lines for the call's result ('' for none). */
  finish(): Promise<string>;
}

export interface OpenEgressOptions {
  readonly policy: ShellPolicyInput;
  readonly timeoutMs: number | undefined;
  readonly run: string | undefined;
  readonly session: string | undefined;
  /** From {@link egressConfigFromEnv}. */
  readonly config: EgressConfig;
  /** For tests: the admin listener. */
  readonly admin?: AdminCall;
}

/** How the engine reaches the proxy. `secret` unset or empty = no egress proxy configured. */
export interface EgressConfig {
  readonly secret: string | undefined;
  readonly adminUrl: string | undefined;
  readonly shellProxy: string | undefined;
}

export function egressConfigFromEnv(): EgressConfig {
  return {
    secret: process.env['LYNOX_EGRESS_PROXY_SECRET'],
    adminUrl: process.env['LYNOX_EGRESS_PROXY_URL'],
    shellProxy: process.env['LYNOX_EGRESS_SHELL_PROXY'],
  };
}

const HEADER = 'Network (egress proxy):';

function noted(notes: string[]): string {
  return notes.length === 0 ? '' : `${HEADER}\n${notes.join('\n')}`;
}

/**
 * The call's result with the engine's network lines. They go FIRST: a long result is cut from
 * the end before the model reads it, and the lines must survive that.
 */
export function withNetworkLines(lines: string, text: string): string {
  return lines === '' ? text : `${lines}\n\n${text}`;
}

function offline(notes: string[]): ShellEgress {
  return { env: {}, redact: (t) => t, finish: () => Promise.resolve(noted(notes)) };
}

/**
 * Open the proxy for one shell call. Null when no egress proxy is configured
 * (`LYNOX_EGRESS_PROXY_SECRET` unset): the call then has no network, as before W2.
 */
export async function openShellEgress(opts: OpenEgressOptions): Promise<ShellEgress | null> {
  const secret = opts.config.secret;
  if (secret === undefined || secret === '') return null;
  const shellProxy = opts.config.shellProxy || DEFAULT_EGRESS_SHELL_PROXY;
  if (!SHELL_PROXY_RE.test(shellProxy)) {
    return offline(['- this command had no network: LYNOX_EGRESS_SHELL_PROXY is not host:port.']);
  }
  const set = computeShellSet(opts.policy);
  const notes: string[] = [];
  if (set.kind === 'none') return offline([`- this command had no network: ${set.why}.`]);
  if (set.kind === 'hosts' && set.dropped.length > 0) {
    const shown = set.dropped.slice(0, MAX_DENIAL_LINES).map((d) => JSON.stringify(shownHost(d))).join(', ');
    const more = set.dropped.length > MAX_DENIAL_LINES ? ` and ${String(set.dropped.length - MAX_DENIAL_LINES)} more` : '';
    notes.push(`- not reachable from shell commands, because the egress proxy takes exact host names only: ${shown}${more}.`);
  }
  let admin: AdminCall;
  try {
    admin = opts.admin ?? adminCaller(opts.config.adminUrl || DEFAULT_EGRESS_PROXY_URL, secret);
  } catch {
    return offline([...notes, '- this command had no network: LYNOX_EGRESS_PROXY_URL is not an http:// URL.']);
  }
  const cred = mintCredential();
  const ttl = Math.min(Math.ceil(capTimeout(opts.timeoutMs) / 1000) + 5, MAX_TTL_S);
  const body = JSON.stringify({
    set: set.kind === 'all' ? '*' : set.hosts,
    ttl_s: ttl,
    run: (opts.run ?? '').slice(0, 128) || 'none',
    session: (opts.session ?? '').slice(0, 128) || 'none',
  });
  let registered = false;
  let failure = '';
  try {
    const res = await admin('PUT', `/cred/${cred}`, body);
    if (res.status === 204) registered = true;
    else failure = `the egress proxy refused to register it (HTTP ${String(res.status)})`;
  } catch (err) {
    failure = `the egress proxy could not be reached (${err instanceof Error ? err.message.replace(/^egress proxy: /, '') : 'error'})`;
  }
  const finish = async (): Promise<string> => {
    const lines = [...notes];
    // Revoke first: the credential is dead before anything else happens. Unconditionally — a
    // PUT that failed here may still have landed. Its denials stay readable for a minute.
    try {
      await admin('DELETE', `/cred/${cred}`);
    } catch { /* the TTL ends it */ }
    if (registered) {
      try {
        const res = await admin('GET', `/denials/${cred}`);
        if (res.status === 200) lines.push(...denialLines(res.body, opts.policy));
        else if (res.status === 404) lines.push('- the egress proxy lost this command\'s credential (restarted?); its connections were refused.');
        else lines.push(`- the egress proxy did not say which connections it refused (HTTP ${String(res.status)}).`);
      } catch {
        lines.push('- the egress proxy did not say which connections it refused (not reachable).');
      }
    } else {
      lines.push(`- this command had no network: ${failure}.`);
    }
    return noted(lines);
  };
  return {
    env: registered ? proxyEnv(cred, shellProxy) : {},
    redact: (t) => redactCredential(t, cred),
    finish,
  };
}
