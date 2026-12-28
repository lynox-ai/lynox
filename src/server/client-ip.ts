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

let interfaceCache: { readonly name: string; readonly addresses: ReadonlySet<string> } | undefined;

function addressesOf(name: string): ReadonlySet<string> {
  const list = networkInterfaces()[name] ?? [];
  return new Set(list.map((a) => normalizeIp(a.address)));
}

/**
 * Whether `localAddress` is an address of interface `name`. A hit is served
 * from the cache; a miss reads the interfaces again, because a network
 * reconnect can give the interface a new address.
 */
function arrivedOnInterface(name: string, localAddress: string | undefined): boolean {
  if (localAddress === undefined) return false;
  const local = normalizeIp(localAddress);
  if (interfaceCache?.name === name && interfaceCache.addresses.has(local)) return true;
  interfaceCache = { name, addresses: addressesOf(name) };
  return interfaceCache.addresses.has(local);
}

/**
 * One line for the boot log when the proxy interface is configured but cannot
 * be used: every request then keys on the proxy's own address, so all clients
 * share one rate-limit window and one sign-in lock. `null` when nothing is wrong.
 */
export function trustedProxyInterfaceProblem(trustProxy: boolean): string | null {
  if (!trustProxy) return null;
  const name = trustedProxyInterface();
  if (name === undefined) return null;
  if (name === null) {
    return 'LYNOX_TRUSTED_PROXY_INTERFACE is set but blank: every request is keyed on the proxy address, so all clients share one rate limit';
  }
  if (addressesOf(name).size === 0) {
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
 * header is read only for a connection that arrived on that interface; any
 * other peer keys on its socket address.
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

  // Only a connection that arrived on the proxy's interface may name another address.
  const proxyInterface = trustedProxyInterface();
  if (proxyInterface === null) return normalizeIp(socketIp);
  if (proxyInterface !== undefined && !arrivedOnInterface(proxyInterface, req.socket.localAddress)) {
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
