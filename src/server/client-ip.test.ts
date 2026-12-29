import { describe, it, expect, afterEach, vi } from 'vitest';
import type { NetworkInterfaceInfo } from 'node:os';

const nics = vi.hoisted(() => ({ value: {} as Record<string, Array<{ address: string; cidr: string | null }>>, reads: 0, fail: false }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    networkInterfaces: (): NodeJS.Dict<NetworkInterfaceInfo[]> => {
      nics.reads += 1;
      if (nics.fail) throw new Error('getifaddrs failed');
      return nics.value as unknown as NodeJS.Dict<NetworkInterfaceInfo[]>;
    },
  };
});

import { resolveClientIp, trustedProxyInterfaceProblem, type ProxyAwareRequest } from './client-ip.js';

function makeReq(remoteAddress: string | undefined, xff?: string | string[]): ProxyAwareRequest {
  return {
    socket: { remoteAddress },
    headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
  };
}

describe('resolveClientIp', () => {
  afterEach(() => {
    delete process.env['LYNOX_TRUSTED_PROXY_HOPS'];
  });

  describe('trustProxy = false (no proxy trusted)', () => {
    it('returns the direct socket peer, ignoring any X-Forwarded-For', () => {
      expect(resolveClientIp(makeReq('1.2.3.4', '9.9.9.9'), false)).toBe('1.2.3.4');
    });

    it('returns "unknown" when the socket has no remote address', () => {
      expect(resolveClientIp(makeReq(undefined, '9.9.9.9'), false)).toBe('unknown');
    });
  });

  describe('trustProxy = true, single proxy (default 1 hop)', () => {
    it('takes the sole appended entry when the client forged nothing', () => {
      expect(resolveClientIp(makeReq('10.0.0.1', '1.2.3.4'), true)).toBe('1.2.3.4');
    });

    it('SECURITY: ignores a client-forged left-most entry, takes the proxy-appended rightmost', () => {
      // Client sent `X-Forwarded-For: 9.9.9.9`; the proxy appended the real peer.
      expect(resolveClientIp(makeReq('10.0.0.1', '9.9.9.9, 1.2.3.4'), true)).toBe('1.2.3.4');
    });

    it('SECURITY: a long forged prefix cannot mint a fresh identity — always the last hop', () => {
      expect(resolveClientIp(makeReq('10.0.0.1', 'a, b, c, d, 1.2.3.4'), true)).toBe('1.2.3.4');
    });

    it('trims surrounding whitespace and drops empty entries', () => {
      expect(resolveClientIp(makeReq('10.0.0.1', ' 9.9.9.9 ,, 1.2.3.4 '), true)).toBe('1.2.3.4');
    });

    it('falls back to the socket peer when X-Forwarded-For is absent', () => {
      expect(resolveClientIp(makeReq('10.0.0.1'), true)).toBe('10.0.0.1');
    });

    it('coalesces multiple X-Forwarded-For headers (array) into one chain, rightmost wins', () => {
      expect(resolveClientIp(makeReq('10.0.0.1', ['9.9.9.9', '1.2.3.4']), true)).toBe('1.2.3.4');
    });
  });

  describe('LYNOX_TRUSTED_PROXY_HOPS (chained proxies)', () => {
    it('picks the entry N hops from the right when a CDN sits ahead of the proxy', () => {
      process.env['LYNOX_TRUSTED_PROXY_HOPS'] = '2';
      // forged, real-client, cdn-edge  → 2 trusted trailing hops → real-client
      expect(resolveClientIp(makeReq('10.0.0.1', 'evil, 1.2.3.4, 8.8.8.8'), true)).toBe('1.2.3.4');
    });

    it('SECURITY: fails safe to the socket peer (never the left-most) when hops exceeds the real chain', () => {
      process.env['LYNOX_TRUSTED_PROXY_HOPS'] = '2';
      // Only one entry but 2 hops configured → negative index → socket peer, NOT `9.9.9.9`.
      expect(resolveClientIp(makeReq('10.0.0.1', '9.9.9.9'), true)).toBe('10.0.0.1');
    });

    it('ignores a non-positive / non-numeric hop count and defaults to 1', () => {
      process.env['LYNOX_TRUSTED_PROXY_HOPS'] = '0';
      expect(resolveClientIp(makeReq('10.0.0.1', '9.9.9.9, 1.2.3.4'), true)).toBe('1.2.3.4');
      process.env['LYNOX_TRUSTED_PROXY_HOPS'] = 'garbage';
      expect(resolveClientIp(makeReq('10.0.0.1', '9.9.9.9, 1.2.3.4'), true)).toBe('1.2.3.4');
    });
  });

  describe('address normalization', () => {
    it('strips the IPv4-mapped-IPv6 ::ffff: prefix', () => {
      expect(resolveClientIp(makeReq('::ffff:1.2.3.4'), false)).toBe('1.2.3.4');
      expect(resolveClientIp(makeReq('10.0.0.1', '::ffff:1.2.3.4'), true)).toBe('1.2.3.4');
    });

    it('strips both the ::ffff: prefix AND a trailing :port on a mapped address', () => {
      expect(resolveClientIp(makeReq('10.0.0.1', '::ffff:1.2.3.4:56789'), true)).toBe('1.2.3.4');
      expect(resolveClientIp(makeReq('10.0.0.1', '[::ffff:1.2.3.4]:443'), true)).toBe('1.2.3.4');
    });

    it('strips a trailing :port from an IPv4 address', () => {
      expect(resolveClientIp(makeReq('10.0.0.1', '1.2.3.4:56789'), true)).toBe('1.2.3.4');
    });

    it('strips the port from a bracketed IPv6 address but keeps the address', () => {
      expect(resolveClientIp(makeReq('10.0.0.1', '[2001:db8::1]:443'), true)).toBe('2001:db8::1');
    });

    it('leaves a bare IPv6 address (multiple colons, no brackets) intact', () => {
      expect(resolveClientIp(makeReq('10.0.0.1', '2001:db8::1'), true)).toBe('2001:db8::1');
    });
  });

  describe('LYNOX_TRUSTED_PROXY_INTERFACE (only the proxy network may name an address)', () => {
    // The tenant compose of a managed host: `public0` is shared with the proxy only,
    // `eth1` is the internal network where other containers reach the engine directly.
    const managedNics = { public0: [{ address: '192.168.144.2', cidr: '192.168.144.2/20' }], eth1: [{ address: '192.168.128.2', cidr: '192.168.128.2/20' }] };

    function onLocal(localAddress: string | undefined, remoteAddress: string, xff?: string): ProxyAwareRequest {
      return {
        socket: { remoteAddress, localAddress },
        headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
      };
    }

    afterEach(() => {
      delete process.env['LYNOX_TRUSTED_PROXY_INTERFACE'];
      nics.value = {};
      nics.fail = false;
    });

    it('takes the proxy-appended entry for a connection that arrived on the proxy interface', () => {
      process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = 'public0';
      nics.value = managedNics;
      expect(resolveClientIp(onLocal('192.168.144.2', '192.168.144.3', '9.9.9.9, 1.2.3.4'), true)).toBe('1.2.3.4');
    });

    it('SECURITY: a peer on another network with a forged X-Forwarded-For keys on its socket address', () => {
      process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = 'public0';
      nics.value = managedNics;
      expect(resolveClientIp(onLocal('192.168.128.2', '192.168.128.3', '1.2.3.4'), true)).toBe('192.168.128.3');
    });

    it('compares an IPv4-mapped local address in both forms', () => {
      process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = 'public0';
      nics.value = managedNics;
      expect(resolveClientIp(onLocal('::ffff:192.168.144.2', '::ffff:192.168.144.3', '1.2.3.4'), true)).toBe('1.2.3.4');
      expect(resolveClientIp(onLocal('::ffff:192.168.128.2', '::ffff:192.168.128.3', '1.2.3.4'), true)).toBe('192.168.128.3');
      // A cold cache (another interface name), so the interface side is read and normalised here.
      process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = 'public1';
      nics.value = { public1: [{ address: '::ffff:192.168.144.2', cidr: '::ffff:192.168.144.0/20' }] };
      expect(resolveClientIp(onLocal('192.168.144.2', '192.168.144.3', '1.2.3.4'), true)).toBe('1.2.3.4');
    });

    it('SECURITY: a packet to the proxy-interface address from a peer outside its subnet keys on its socket address', () => {
      // A peer on the internal network that addresses the engine's public address directly.
      process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = 'public0';
      nics.value = managedNics;
      expect(resolveClientIp(onLocal('192.168.144.2', '192.168.128.3', '1.2.3.4'), true)).toBe('192.168.128.3');
      expect(resolveClientIp(onLocal('192.168.144.2', '192.168.160.1', '1.2.3.4'), true)).toBe('192.168.160.1');
      expect(resolveClientIp(onLocal('192.168.144.2', '192.168.159.254', '1.2.3.4'), true)).toBe('1.2.3.4');
    });

    it('SECURITY: an IPv6 peer, a missing subnet or unreadable interfaces trust no one', () => {
      process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = 'public0';
      nics.value = managedNics;
      expect(resolveClientIp(onLocal('192.168.144.2', '2001:db8::3', '1.2.3.4'), true)).toBe('2001:db8::3');
      process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = 'public2';
      nics.value = { public2: [{ address: '192.168.144.2', cidr: null }] };
      expect(resolveClientIp(onLocal('192.168.144.2', '192.168.144.3', '1.2.3.4'), true)).toBe('192.168.144.3');
      process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = 'public3';
      nics.fail = true;
      expect(resolveClientIp(onLocal('192.168.144.2', '192.168.144.3', '1.2.3.4'), true)).toBe('192.168.144.3');
      expect(trustedProxyInterfaceProblem(true)).toMatch(/no address/);
    });

    it('SECURITY: an empty or non-decimal prefix trusts no peer, it is not read as /0', () => {
      for (const [i, cidr] of ['10.1.2.3/', '10.1.2.3/ ', '10.1.2.3/ 0', '10.1.2.3/0x0', '10.1.2.3/0e0', '10.1.2.3/-0'].entries()) {
        process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = `pfx${String(i)}`;
        nics.value = { [`pfx${String(i)}`]: [{ address: '10.1.2.3', cidr }] };
        expect(resolveClientIp(onLocal('10.1.2.3', '203.0.113.9', '1.2.3.4'), true), cidr).toBe('203.0.113.9');
      }
    });

    it('a /32 and a /0 subnet are read as ranges, a malformed one is not', () => {
      process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = 'p32';
      nics.value = { p32: [{ address: '10.1.2.3', cidr: '10.1.2.3/32' }] };
      expect(resolveClientIp(onLocal('10.1.2.3', '10.1.2.3', '1.2.3.4'), true)).toBe('1.2.3.4');
      expect(resolveClientIp(onLocal('10.1.2.3', '10.1.2.4', '1.2.3.4'), true)).toBe('10.1.2.4');
      process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = 'p0';
      nics.value = { p0: [{ address: '10.1.2.3', cidr: '0.0.0.0/0' }] };
      expect(resolveClientIp(onLocal('10.1.2.3', '203.0.113.9', '1.2.3.4'), true)).toBe('1.2.3.4');
      process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = 'pbad';
      nics.value = { pbad: [{ address: '10.1.2.3', cidr: '10.1.2.3/33' }] };
      expect(resolveClientIp(onLocal('10.1.2.3', '10.1.2.3', '1.2.3.4'), true)).toBe('10.1.2.3');
      process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = 'poct';
      nics.value = { poct: [{ address: '10.1.2.3', cidr: '10.1.2.3/16' }] };
      expect(resolveClientIp(onLocal('10.1.2.3', '10.1.2.256', '1.2.3.4'), true)).toBe('10.1.2.256');
    });

    it('SECURITY: a connection without a local address keys on its socket address', () => {
      process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = 'public0';
      nics.value = managedNics;
      expect(resolveClientIp(onLocal(undefined, '192.168.144.3', '1.2.3.4'), true)).toBe('192.168.144.3');
    });

    it('SECURITY: set but blank trusts no peer, and the start reports it', () => {
      process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = '  ';
      nics.value = managedNics;
      expect(resolveClientIp(onLocal('192.168.144.2', '192.168.144.3', '1.2.3.4'), true)).toBe('192.168.144.3');
      expect(trustedProxyInterfaceProblem(true)).toMatch(/blank/);
    });

    it('SECURITY: an interface that does not exist trusts no peer, and the start reports it', () => {
      process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = 'public0';
      nics.value = { eth1: [{ address: '192.168.128.2', cidr: '192.168.128.2/20' }] };
      expect(resolveClientIp(onLocal('192.168.128.2', '192.168.128.3', '1.2.3.4'), true)).toBe('192.168.128.3');
      expect(trustedProxyInterfaceProblem(true)).toMatch(/no address/);
    });

    it('reports nothing when the interface has an address, when unset, or when the proxy is not trusted', () => {
      process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = 'public0';
      nics.value = managedNics;
      expect(trustedProxyInterfaceProblem(true)).toBeNull();
      expect(trustedProxyInterfaceProblem(false)).toBeNull();
      delete process.env['LYNOX_TRUSTED_PROXY_INTERFACE'];
      expect(trustedProxyInterfaceProblem(true)).toBeNull();
    });

    it('reads the interfaces again on a miss, so a re-addressed interface is trusted at once', () => {
      process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = 'public0';
      nics.value = managedNics;
      expect(resolveClientIp(onLocal('192.168.144.2', '192.168.144.3', '1.2.3.4'), true)).toBe('1.2.3.4');
      const readsBefore = nics.reads;
      expect(resolveClientIp(onLocal('192.168.144.2', '192.168.144.3', '1.2.3.4'), true)).toBe('1.2.3.4');
      expect(nics.reads).toBe(readsBefore);
      nics.value = { public0: [{ address: '172.30.0.2', cidr: '172.30.0.2/16' }], eth1: [{ address: '192.168.128.2', cidr: '192.168.128.2/20' }] };
      expect(resolveClientIp(onLocal('172.30.0.2', '172.30.0.3', '1.2.3.4'), true)).toBe('1.2.3.4');
    });

    it('unset keeps the earlier behaviour: every peer may name an address', () => {
      nics.value = managedNics;
      expect(resolveClientIp(onLocal('192.168.128.2', '192.168.128.3', '1.2.3.4'), true)).toBe('1.2.3.4');
    });

    it('the interface does not matter when the proxy is not trusted', () => {
      process.env['LYNOX_TRUSTED_PROXY_INTERFACE'] = 'public0';
      nics.value = managedNics;
      expect(resolveClientIp(onLocal('192.168.144.2', '192.168.144.3', '1.2.3.4'), false)).toBe('192.168.144.3');
    });
  });
});
