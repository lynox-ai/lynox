import type { IncomingMessage } from 'node:http';
import { networkInterfaces } from 'node:os';

/**
 * Minimal shape needed to resolve a client IP — a real {@link IncomingMessage}
 * satisfies it, and tests can construct it directly without a live socket.
 * `localAddress` is the engine's own address the connection arrived on.
 */
export interface ProxyAwareRequest {
  readonly socket: { readonly remoteAddress?: string | undefined; readonly localAddress?: string | undefined };
  readonly headers: IncomingMessage['headers'];
}

/**
 * The network interface the trusted proxy reaches the engine on
 * (`LYNOX_TRUSTED_PROXY_INTERFACE`). In managed deployments the tenant compose
 * names the network only Traefik shares with the engine, so a connection that
 * arrives on any other interface comes from a peer that did not pass the proxy
 * and its `X-Forwarded-For` is not trusted.
 *
 * `undefined` = not configured: every peer is trusted as before (self-host
 * behind a proxy it runs itself). `null` = set but blank: no interface is
 * trusted, so every request keys on its socket address.
 */
function trustedProxyInterface(): string | null | undefined {
  const raw = process.env['LYNOX_TRUSTED_PROXY_INTERFACE'];
  if (raw === undefined) return undefined;
  const name = raw.trim();
  return name.length > 0 ? name : null;
}

/** One address of the proxy interface, with the subnet it serves (`os` reports it as CIDR). */
interface NicAddress { readonly address: string; readonly cidr: string | null }

let interfaceCache: { readonly name: string; readonly entries: readonly NicAddress[] } | undefined;

function addressesOf(name: string): readonly NicAddress[] {
  let list: ReturnType<typeof networkInterfaces>[string];
  try {
    list = networkInterfaces()[name];
  } catch {
    // Unreadable interfaces trust no peer, the same as a missing interface.
    list = undefined;
  }
  return (list ?? []).map((a) => ({ address: normalizeIp(a.address), cidr: a.cidr ?? null }));
}

function ipv4ToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  let n = 0;
  for (const part of m.slice(1)) {
    const octet = Number(part);
    if (octet > 255) return null;
    n = n * 256 + octet;
  }
  return n;
}

/** Whether IPv4 `remote` lies in `cidr`. Anything else (IPv6, a malformed range) is outside. */
function inSubnet(remote: string, cidr: string | null): boolean {
  if (cidr === null) return false;
  const [base, bitsRaw] = cidr.split('/');
  // Only a plain decimal prefix: `Number('')` is 0, and a /0 would trust every peer.
  if (bitsRaw === undefined || !/^\d{1,2}$/.test(bitsRaw)) return false;
  const bits = Number(bitsRaw);
  const r = ipv4ToInt(remote);
  const b = ipv4ToInt(normalizeIp(base ?? ''));
  if (r === null || b === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const size = 2 ** (32 - bits);
  return Math.floor(r / size) === Math.floor(b / size);
}

function matches(entries: readonly NicAddress[], local: string, remote: string): boolean {
  return entries.some((e) => e.address === local && inSubnet(remote, e.cidr));
}

/**
 * Whether the connection came through interface `name`: it arrived on one of
 * the interface's addresses AND its peer lies in that address's subnet. The
 * destination alone is not enough, because the host accepts a packet for any
 * of its addresses on any interface; a peer outside the subnet would not get
 * the replies through this interface. A hit is served from the cache; a miss
 * reads the interfaces again, because a network reconnect can give the
 * interface a new address. IPv4 only: an IPv6 peer is never trusted here.
 */
function arrivedViaInterface(name: string, localAddress: string | undefined, remoteAddress: string | undefined): boolean {
  if (localAddress === undefined || remoteAddress === undefined) return false;
  const local = normalizeIp(localAddress);
  const remote = normalizeIp(remoteAddress);
  if (interfaceCache?.name === name && matches(interfaceCache.entries, local, remote)) return true;
  interfaceCache = { name, entries: addressesOf(name) };
  return matches(interfaceCache.entries, local, remote);
}

/**
 * One line for the boot log when the proxy interface is configured but cannot
 * be used: every request then keys on the proxy's own address, so all clients
 * share one rate-limit window. `null` when nothing is wrong.
 */
export function trustedProxyInterfaceProblem(trustProxy: boolean): string | null {
  if (!trustProxy) return null;
  const name = trustedProxyInterface();
  if (name === undefined) return null;
  if (name === null) {
    return 'LYNOX_TRUSTED_PROXY_INTERFACE is set but blank: every request is keyed on the proxy address, so all clients share one rate limit';
  }
  if (addressesOf(name).length === 0) {
    return `LYNOX_TRUSTED_PROXY_INTERFACE names an interface with no address (${JSON.stringify(name)}): every request is keyed on the proxy address, so all clients share one rate limit`;
  }
  return null;
}

/**
 * How many trailing `X-Forwarded-For` entries are appended by trusted proxies
 * (default 1 = a single reverse proxy, e.g. Traefik in managed deployments).
 * The real client is the entry that many hops from the RIGHT. Bump only when
 * more trusted proxies are chained in front (e.g. a CDN ahead of Traefik).
 */
function trustedHops(): number {
  const raw = process.env['LYNOX_TRUSTED_PROXY_HOPS'];
  const n = raw ? Number.parseInt(raw, 10) : 1;
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

/**
 * Strip a trailing `:port` (IPv4 `1.2.3.4:5` / bracketed IPv6 `[::1]:5`) and
 * the IPv4-mapped-IPv6 `::ffff:` prefix, yielding a bare address.
 */
function normalizeIp(addr: string): string {
  // Strip the IPv4-mapped-IPv6 `::ffff:` prefix FIRST so a mapped address that
  // also carries a port (`::ffff:1.2.3.4:56789`) collapses to a single-colon
  // `host:port` the port-strip below handles — otherwise its 4 colons look like
  // a bare IPv6 and the port is kept.
  let host = addr.replace(/^::ffff:/, '');
  const bracket = /^\[(.+)\](?::\d+)?$/.exec(host);
  if (bracket?.[1]) {
    host = bracket[1].replace(/^::ffff:/, '');
  } else if ((host.match(/:/g)?.length ?? 0) === 1) {
    // Exactly one colon ⇒ IPv4 `host:port`; bare IPv6 has multiple colons → leave it.
    const h = host.split(':')[0];
    if (h) host = h;
  }
  return host;
}

/**
 * Resolve the real client IP from a proxy-aware request, resistant to
 * client-supplied `X-Forwarded-For` spoofing.
 *
 * When `trustProxy` is false the value is the direct TCP peer
 * (`socket.remoteAddress`) — no header is trusted.
 *
 * When `trustProxy` is true and `LYNOX_TRUSTED_PROXY_INTERFACE` is set, the
 * header is read only for a connection that came through that interface (its
 * local address is the interface's and its peer is in the interface's subnet);
 * any other peer keys on its socket address.
 *
 * When `trustProxy` is true the engine runs behind a reverse proxy (managed
 * deployments front it with Traefik) that APPENDS the address it observed to
 * `X-Forwarded-For`. A hostile client can pre-populate the header
 * (`X-Forwarded-For: 1.2.3.4`) and the proxy turns it into
 * `1.2.3.4, <real-client>` — so the trustworthy value is the entry the proxy
 * appended (counted from the RIGHT via {@link trustedHops}), never the
 * left-most (attacker-controllable) one. If the header is absent, shorter than
 * the configured hop count, or otherwise underivable, we fall back to the
 * direct socket peer (the proxy itself) — never the spoofable left-most entry.
 */
export function resolveClientIp(req: ProxyAwareRequest, trustProxy: boolean): string {
  const socketIp = req.socket.remoteAddress ?? 'unknown';
  if (!trustProxy) return normalizeIp(socketIp);

  // Only a connection that came through the proxy's interface may name another address.
  const proxyInterface = trustedProxyInterface();
  if (proxyInterface === null) return normalizeIp(socketIp);
  if (proxyInterface !== undefined && !arrivedViaInterface(proxyInterface, req.socket.localAddress, req.socket.remoteAddress)) {
    return normalizeIp(socketIp);
  }

  const forwarded = req.headers['x-forwarded-for'];
  const chain = Array.isArray(forwarded) ? forwarded.join(',') : forwarded;
  if (typeof chain === 'string') {
    const parts = chain
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const idx = parts.length - trustedHops();
    const entry = idx >= 0 ? parts[idx] : undefined;
    if (entry) return normalizeIp(entry);
  }
  return normalizeIp(socketIp);
}
