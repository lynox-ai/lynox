import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { claimWebUiAddressHeader, pinWebUiClientAddress } from './client-ip.js';

/**
 * The Web UI's sign-in lock keys on SvelteKit's getClientAddress(). Behind the managed proxy the
 * socket is the proxy, and every visitor shared one lock key. So the engine hands the Web UI
 * the address it resolved itself.
 */

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * adapter-node's own getClientAddress for ADDRESS_HEADER=x-forwarded-for, as its handler.js does
 * it (pinned below against the installed source): the entry XFF_DEPTH from the right.
 */
function adapterAddress(headers: IncomingMessage['headers'], depth: number): string {
  const value = headers['x-forwarded-for'];
  if (typeof value !== 'string') throw new Error('Address header was specified but is absent from request');
  const addresses = value.split(',');
  if (depth > addresses.length) throw new Error(`XFF_DEPTH is ${String(depth)}, but only found ${String(addresses.length)} addresses`);
  return addresses[addresses.length - depth]!.trim();
}

describe('claimWebUiAddressHeader', () => {
  it('sets ADDRESS_HEADER=x-forwarded-for and XFF_DEPTH=1 when the operator set neither', () => {
    const env: NodeJS.ProcessEnv = {};
    expect(claimWebUiAddressHeader(env)).toBe(true);
    expect(env).toEqual({ ADDRESS_HEADER: 'x-forwarded-for', XFF_DEPTH: '1' });
  });

  it('treats an empty ADDRESS_HEADER as unset, as adapter-node does', () => {
    const env: NodeJS.ProcessEnv = { ADDRESS_HEADER: '' };
    expect(claimWebUiAddressHeader(env)).toBe(true);
    expect(env['ADDRESS_HEADER']).toBe('x-forwarded-for');
  });

  it('sets XFF_DEPTH to 1 even when only XFF_DEPTH was set, since the engine writes one entry', () => {
    const env: NodeJS.ProcessEnv = { XFF_DEPTH: '3' };
    expect(claimWebUiAddressHeader(env)).toBe(true);
    expect(env).toEqual({ ADDRESS_HEADER: 'x-forwarded-for', XFF_DEPTH: '1' });
  });

  it("keeps an operator's own ADDRESS_HEADER and XFF_DEPTH and says so", () => {
    const env: NodeJS.ProcessEnv = { ADDRESS_HEADER: 'x-real-ip', XFF_DEPTH: '3' };
    expect(claimWebUiAddressHeader(env)).toBe(false);
    expect(env).toEqual({ ADDRESS_HEADER: 'x-real-ip', XFF_DEPTH: '3' });
  });
});

describe('pinWebUiClientAddress', () => {
  afterEach(() => { delete process.env['LYNOX_TRUSTED_PROXY_HOPS']; });

  it('without a trusted proxy, the Web UI sees the socket peer, whatever the visitor sent', () => {
    const req = { socket: { remoteAddress: '::ffff:10.0.0.5' }, headers: { 'x-forwarded-for': '198.51.100.66' } as IncomingMessage['headers'] };
    pinWebUiClientAddress(req, false);
    expect(adapterAddress(req.headers, 1)).toBe('10.0.0.5');
  });

  it('behind the trusted proxy, a forged left-most entry does not move the address', () => {
    const req = { socket: { remoteAddress: '172.18.0.3' }, headers: { 'x-forwarded-for': '198.51.100.66, 203.0.113.9' } as IncomingMessage['headers'] };
    pinWebUiClientAddress(req, true);
    expect(req.headers['x-forwarded-for']).toBe('203.0.113.9');
    expect(adapterAddress(req.headers, 1)).toBe('203.0.113.9');
  });

  it('two visitors behind the proxy get two addresses, so two lock keys', () => {
    const a = { socket: { remoteAddress: '172.18.0.3' }, headers: { 'x-forwarded-for': '203.0.113.9' } as IncomingMessage['headers'] };
    const b = { socket: { remoteAddress: '172.18.0.3' }, headers: { 'x-forwarded-for': '203.0.113.10' } as IncomingMessage['headers'] };
    pinWebUiClientAddress(a, true);
    pinWebUiClientAddress(b, true);
    expect(adapterAddress(a.headers, 1)).not.toBe(adapterAddress(b.headers, 1));
  });

  it('writes a header when the request carried none, so adapter-node never meets a missing one', () => {
    const req = { socket: { remoteAddress: '172.18.0.3' }, headers: {} as IncomingMessage['headers'] };
    pinWebUiClientAddress(req, true);
    expect(adapterAddress(req.headers, 1)).toBe('172.18.0.3');
  });

  it('honours LYNOX_TRUSTED_PROXY_HOPS and still hands the Web UI one entry', () => {
    process.env['LYNOX_TRUSTED_PROXY_HOPS'] = '2';
    const req = { socket: { remoteAddress: '172.18.0.3' }, headers: { 'x-forwarded-for': '198.51.100.66, 203.0.113.9, 10.1.1.1' } as IncomingMessage['headers'] };
    pinWebUiClientAddress(req, true);
    expect(req.headers['x-forwarded-for']).toBe('203.0.113.9');
  });
});

describe('the installed adapter-node reads the address the way this relies on', () => {
  const src = readFileSync(join(HERE, '../../packages/web-ui/node_modules/@sveltejs/adapter-node/files/handler.js'), 'utf-8');

  it('reads ADDRESS_HEADER and XFF_DEPTH once, at module init, with depth 1 as its default', () => {
    expect(src).toMatch(/^const xff_depth = parseInt\(env\('XFF_DEPTH', '1'\)\);$/m);
    expect(src).toMatch(/^const address_header = env\('ADDRESS_HEADER', ''\)\.toLowerCase\(\);$/m);
  });

  it('takes the entry XFF_DEPTH from the right of X-Forwarded-For', () => {
    expect(src).toContain("if (address_header === 'x-forwarded-for') {");
    expect(src).toContain('return addresses[addresses.length - xff_depth].trim();');
  });
});

describe('loading the Web UI handler sets ADDRESS_HEADER before the module runs', () => {
  const KEYS = ['LYNOX_WEBUI_HANDLER', 'LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'ADDRESS_HEADER', 'XFF_DEPTH', 'LYNOX_ADDR_SENTINEL'] as const;

  /** Loads a stub handler that records ADDRESS_HEADER and XFF_DEPTH at module init, as adapter-node reads them. */
  async function load(env: Partial<Record<(typeof KEYS)[number], string>>): Promise<{ atInit: string; fromEngine: boolean }> {
    const dataDir = mkdtempSync(join(tmpdir(), 'lynox-webui-addr-load-'));
    const sentinel = join(dataDir, 'address-at-import');
    const stub = join(dataDir, 'handler.mjs');
    writeFileSync(stub,
      `import { writeFileSync } from 'node:fs';\n` +
      `writeFileSync(process.env.LYNOX_ADDR_SENTINEL, (process.env.ADDRESS_HEADER ?? '<unset>') + '|' + (process.env.XFF_DEPTH ?? '<unset>'));\n` +
      `export function handler() {}\n`);
    const prev = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    const next: Record<string, string | undefined> = { LYNOX_HTTP_SECRET: 'x'.repeat(64), ...env, LYNOX_WEBUI_HANDLER: stub, LYNOX_DATA_DIR: dataDir, LYNOX_ADDR_SENTINEL: sentinel };
    try {
      for (const k of KEYS) {
        const v = next[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      const api = new LynoxHTTPApi();
      const inner = api as unknown as { _tryLoadWebUiHandler(): Promise<void>; webUiAddressFromEngine: boolean };
      await inner._tryLoadWebUiHandler();
      expect(api.hasWebUi()).toBe(true);
      return { atInit: readFileSync(sentinel, 'utf-8'), fromEngine: inner.webUiAddressFromEngine };
    } finally {
      for (const k of KEYS) {
        const v = prev[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dataDir, { recursive: true, force: true });
    }
  }

  it('the handler module sees ADDRESS_HEADER=x-forwarded-for and XFF_DEPTH=1, and the engine pins requests', async () => {
    expect(await load({})).toEqual({ atInit: 'x-forwarded-for|1', fromEngine: true });
  });

  it("an operator's ADDRESS_HEADER reaches the module unchanged, and the engine leaves requests alone", async () => {
    expect(await load({ ADDRESS_HEADER: 'x-real-ip' })).toEqual({ atInit: 'x-real-ip|<unset>', fromEngine: false });
  });
});

describe('LynoxHTTPApi passes the Web UI the address it trusts', () => {
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_TRUST_PROXY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE'];
  const saved: Record<string, string | undefined> = {};
  let api: LynoxHTTPApi;
  let dir: string;
  let base: string;
  type Inner = {
    webUiHandler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | null;
    webUiAddressFromEngine: boolean;
    server: Server | null;
  };
  const inner = (): Inner => api as unknown as Inner;
  let seen: Array<string | string[] | undefined> = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-webui-addr-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    delete process.env['LYNOX_BILLING_TIER'];
    delete process.env['LYNOX_MANAGED_MODE'];
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = inner().server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('fixture: no port');
    base = `http://127.0.0.1:${String(addr.port)}`;
    inner().webUiHandler = async (req, res) => {
      seen.push(req.headers['x-forwarded-for']);
      res.writeHead(200);
      res.end('shell');
    };
  }, 120_000);

  afterAll(async () => {
    try {
      await api?.shutdown();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      reloadConfig();
    }
  });

  const page = async (xff: string | undefined): Promise<void> => {
    seen = [];
    const res = await fetch(`${base}/login`, { headers: xff === undefined ? {} : { 'X-Forwarded-For': xff } });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('shell');
  };

  it('without LYNOX_TRUST_PROXY, a page request reaches the Web UI with the socket address only', async () => {
    inner().webUiAddressFromEngine = true;
    delete process.env['LYNOX_TRUST_PROXY'];
    await page('198.51.100.66');
    expect(seen).toEqual(['127.0.0.1']);
  });

  it('with LYNOX_TRUST_PROXY=true, it reaches the Web UI with the proxy-appended entry, not the forged one', async () => {
    inner().webUiAddressFromEngine = true;
    process.env['LYNOX_TRUST_PROXY'] = 'true';
    try {
      await page('198.51.100.66, 203.0.113.9');
      expect(seen).toEqual(['203.0.113.9']);
    } finally { delete process.env['LYNOX_TRUST_PROXY']; }
  });

  it("leaves the header as sent when the operator set ADDRESS_HEADER (the engine did not claim it)", async () => {
    inner().webUiAddressFromEngine = false;
    await page('198.51.100.66, 203.0.113.9');
    expect(seen).toEqual(['198.51.100.66, 203.0.113.9']);
  });
});
