import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import Database from 'better-sqlite3';
import { MigrationImporter } from '../core/migration-import.js';
import { deriveSigningKey, signHandshake, type MigrationManifest } from '../core/migration-crypto.js';
import { TARGET_BODY_CAPS } from '../core/migration-target-reply.js';

// A target that sends slowly is given up on after this long here (30 s in production).
vi.mock('../core/migration-target-reply.js', async (original) => ({
  ...(await original<typeof import('../core/migration-target-reply.js')>()),
  TARGET_BODY_TIMEOUT_MS: 1500,
  TARGET_REQUEST_TIMEOUTS_MS: { handshake: 300, manifest: 400, chunk: 500, restore: 3000 },
  // The whole transfer's deadline (from the bundle's size in production), set per test here.
  transferDeadlineMs: () => transferDeadline.ms,
}));
const transferDeadline = vi.hoisted(() => ({ ms: 60_000 }));
import { resetShellIsolationForTest, setShellIsolationForTest, type ShellIsolation } from '../core/shell-isolation.js';
import { _resetWorkspaceAccess } from '../core/workspace-access.js';

/**
 * The target of the export: a real importer in a temp dir, answering the four calls the route
 * makes. The route reaches the network only through `network-guard.js` (imported lazily there),
 * so stubbing that module is the seam: the route, the exporter and the transfer run for real.
 */
const target: {
  importer: MigrationImporter | null; manifest: MigrationManifest | null;
  /** The health body the target answers (absent: 404). */
  health?: unknown; healthCalls: number;
  /** Answer the handshake with `acceptsPlainStores: true` whatever the importer says. */
  claimsPlain?: boolean;
  /** Answer the handshake completion with 500. */
  failCompletion?: boolean;
  /** Refuse the manifest with this `error` (any JSON value). */
  manifestError?: unknown;
  /** The status of that refusal (default 422). */
  manifestStatus?: number | undefined;
  /** Refuse the manifest with this raw body. */
  manifestRaw?: string | undefined;
  /** Refuse the chunk at this index with this `error`. */
  chunkError?: { at: number; error: string } | undefined;
  /** Refuse the restore with this `error`. */
  restoreError?: string | undefined;
  /** Refuse the restore with this status and `error`. */
  restoreStatus?: { status: number; error: string } | undefined;
  /** Fail this request as a refused connection would. */
  unreachable?: 'handshake' | 'completion' | 'manifest' | 'chunk' | undefined;
  /** Fail this request as a connection that broke after it was sent would (ECONNRESET). */
  reset?: 'handshake' | 'completion' | undefined;
  /** Answer the handshake with a server key that does not parse. */
  badKey?: boolean;
  /** Answer the handshake with a signature that does not check. */
  badSignature?: boolean;
  /** Answer the handshake with a valid, signed key on another curve. */
  otherCurve?: boolean;
  /** Fail the restore request with the network guard's own refusal. */
  guardBlocksRestore?: boolean;
  /** The network guard refuses this request before it goes out, naming the address the name resolved to. */
  guardBlocks?: 'handshake' | 'completion' | 'manifest' | 'chunk' | undefined;
  /** Answer this request with a status the response cannot be built from (an error without a code, after the request went out). */
  oddStatus?: 'handshake' | 'completion' | 'manifest' | 'chunk' | undefined;
  /** The text of that refusal, when not the default one. */
  guardText?: string | undefined;
  /** Answer this step with a body of `bytes` bytes: the handshake, its refusal, or the restore's report. */
  large?: { at: 'handshake' | 'handshake-refusal' | 'restore'; bytes: number } | undefined;
  /** Answer the handshake with this raw body and 200. */
  handshakeRaw?: string | undefined;
  /** Answer this step with a body that starts and never ends. */
  slow?: 'handshake' | 'handshake-refusal' | 'manifest' | 'restore' | undefined;
  /** Answer each part and the restore after this long (each inside its own deadline). */
  lagMs?: number | undefined;
  /** Parts answered after their lag. */
  partsAnswered: number;
  /** The last part's answer: its body ends after this long (inside the body's own deadline). */
  lastPartBodyLagMs?: number | undefined;
  /** Answer the restore with this raw body and 200. */
  restoreRaw?: string | undefined;
  /** Answer the restore with a reply that breaks when the route reads its status. */
  restoreBreaks?: boolean | undefined;
  /** Answer this step with a refusal whose body breaks off mid-way. */
  broken?: 'handshake-refusal' | 'manifest' | undefined;
  /** Refuse the handshake with 400 and this body. */
  handshakeRefusal?: { error: string; code?: string } | undefined;
  /** Never start answering this request (until it is aborted). */
  silent?: 'handshake' | 'completion' | 'manifest' | 'chunk' | 'restore' | undefined;
  /** Every answer the target gave with 200 to a manifest or a chunk, to see that the source read it. */
  okBodies: Response[];
  /** Answer the restore with this `verification`. */
  restoreReport?: unknown;
  /**
   * How the target answers `POST /api/migration/abort`: with its importer (`real`), with this status
   * and body, or not at all (absent: 404, as an older target without the route).
   */
  abort?: 'real' | { status: number; body: unknown } | undefined;
  /** The session ids every abort the source sent named. */
  abortCalls: unknown[];
  /** Answer the handshake without its session id, as an older target. */
  noSessionId?: boolean;
  /** Answer the handshake completion only once this settles. */
  holdCompletion?: Promise<void> | undefined;
  /** Every request the source made, by step, in order. */
  steps: string[];
} = { importer: null, manifest: null, healthCalls: 0, okBodies: [], abortCalls: [], partsAnswered: 0, steps: [] };
/** A body that sends its first bytes and then breaks off. */
const brokenOff = (status: number): Response => new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('{"error":"x')); c.error(new Error('other side closed')); } }), { status });
/** A body that sends its first bytes and never ends. */
const endless = (status: number): Response => new Response(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode('{"a')); } }), { status });
/** A JSON body of exactly `bytes` bytes, `fields` and a filler. */
const sized = (fields: Record<string, unknown>, bytes: number): string => {
  const bare = JSON.stringify({ ...fields, pad: '' });
  return JSON.stringify({ ...fields, pad: 'x'.repeat(bytes - Buffer.byteLength(bare)) });
};
/** Every transfer key the route derives, to see whether it is zeroized. */
const derivedKeys: Buffer[] = [];
const TOKEN = 'e'.repeat(64);
const IS_ROOT = process.getuid?.() === 0;

vi.mock('../core/network-guard.js', async (original) => {
  const real = await original<typeof import('../core/network-guard.js')>();
  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  return {
    ...real,
    assertPublicUrl: vi.fn(async () => undefined),
    fetchPinned: vi.fn(async (url: string, init: RequestInit = {}) => {
      const imp = target.importer!;
      const path = new URL(url).pathname;
      const body = typeof init.body === 'string' ? JSON.parse(init.body) as unknown : undefined;
      const method = init.method ?? 'GET';
      const step = path === '/api/migration/handshake' ? (method === 'GET' ? 'handshake' : 'completion') : path.split('/').pop();
      target.steps.push(step ?? path);
      if (step === 'completion' && target.holdCompletion !== undefined) await target.holdCompletion;
      if (target.unreachable !== undefined && target.unreachable === step) {
        throw Object.assign(new Error('connect ECONNREFUSED 203.0.113.7:443'), { code: 'ECONNREFUSED' });
      }
      if (target.reset !== undefined && target.reset === step) {
        throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      }
      if (target.otherCurve && step === 'handshake') {
        const p = target.importer!.startHandshake(TOKEN);
        const foreign = generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
        return json({ ...p, serverPubKey: foreign, signature: signHandshake(foreign, deriveSigningKey(TOKEN)) });
      }
      if (target.oddStatus !== undefined && target.oddStatus === step) throw new RangeError('init["status"] must be in the range of 200 to 599, inclusive.');
      if (target.guardBlocks !== undefined && target.guardBlocks === step) throw new Error('Blocked: "target.example" resolves to private IP "10.0.0.5"');
      if (target.guardBlocksRestore && step === 'restore') throw new Error(target.guardText ?? 'Blocked: the redirect points to a private address');
      if (target.badSignature && step === 'handshake') {
        const p = target.importer!.startHandshake(TOKEN);
        return json({ ...p, signature: '00'.repeat(32) });
      }
      if (target.badKey && step === 'handshake') {
        // A key that does not parse, signed with the token as a real target would: it passes the check.
        const p = target.importer!.startHandshake(TOKEN);
        const key = deriveSigningKey(TOKEN);
        return json({ ...p, serverPubKey: 'not-a-key', signature: signHandshake('not-a-key', key) });
      }
      if (target.silent !== undefined && target.silent === step) {
        return new Promise<Response>((_resolve, reject) => { init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); });
      }
      if (target.lagMs !== undefined && (path === '/api/migration/chunk' || path === '/api/migration/restore')) {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, target.lagMs);
          init.signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('aborted')); }, { once: true });
        });
        if (path === '/api/migration/chunk') target.partsAnswered++;
      }
      try {
        if (path === '/api/health') { target.healthCalls++; return target.health === undefined ? json({ error: 'none' }, 404) : json(target.health); }
        if (path === '/api/migration/handshake' && (init.method ?? 'GET') === 'GET' && target.broken === 'handshake-refusal') return brokenOff(503);
        if (path === '/api/migration/manifest' && target.broken === 'manifest') return brokenOff(422);
        if (path === '/api/migration/handshake' && (init.method ?? 'GET') === 'GET' && target.handshakeRefusal) return json(target.handshakeRefusal, 400);
        if (path === '/api/migration/handshake' && (init.method ?? 'GET') === 'GET' && target.slow === 'handshake') return endless(200);
        if (path === '/api/migration/handshake' && (init.method ?? 'GET') === 'GET' && target.slow === 'handshake-refusal') return endless(503);
        if (path === '/api/migration/manifest' && target.slow === 'manifest') return endless(422);
        if (path === '/api/migration/restore' && target.slow === 'restore') return endless(200);
        if (path === '/api/migration/restore' && target.restoreRaw !== undefined) return new Response(target.restoreRaw, { status: 200 });
        if (path === '/api/migration/restore' && target.restoreBreaks === true) {
          return Object.defineProperty(new Response('{}', { status: 200 }), 'ok', { get(): boolean { throw new Error(`the reply broke at ${homedir()}/.lynox`); } });
        }
        if (path === '/api/migration/handshake' && (init.method ?? 'GET') === 'GET' && target.handshakeRaw !== undefined) return new Response(target.handshakeRaw, { status: 200 });
        if (path === '/api/migration/handshake' && (init.method ?? 'GET') === 'GET' && target.large?.at === 'handshake') return new Response(sized({ ...imp.startHandshake(TOKEN) }, target.large.bytes), { status: 200 });
        if (path === '/api/migration/handshake' && (init.method ?? 'GET') === 'GET' && target.large?.at === 'handshake-refusal') return new Response('x'.repeat(target.large.bytes), { status: 503 });
        if (path === '/api/migration/handshake' && (init.method ?? 'GET') === 'GET') {
          const { sessionId, ...older } = imp.startHandshake(TOKEN);
          return json({ ...older, ...(target.noSessionId ? {} : { sessionId }), ...(target.claimsPlain ? { acceptsPlainStores: true } : {}) });
        }
        if (path === '/api/migration/abort' && target.abort !== undefined) {
          const named = (body as { sessionId?: unknown } | undefined)?.sessionId;
          target.abortCalls.push(named);
          if (target.abort !== 'real') return json(target.abort.body, target.abort.status);
          const outcome = imp.abortBeforeManifest(typeof named === 'string' ? named : '');
          return outcome === 'in-transfer' ? json({ error: 'in transfer', code: 'migration_in_transfer' }, 409) : json({ aborted: outcome === 'aborted' });
        }
        if (path === '/api/migration/handshake') {
          if (target.failCompletion) return json({ error: 'completion refused' }, 500);
          imp.completeHandshake((body as { clientPubKey: string }).clientPubKey); return json({ ready: true });
        }
        if (path === '/api/migration/manifest' && target.manifestRaw !== undefined) return new Response(target.manifestRaw, { status: 422 });
        if (path === '/api/migration/manifest' && target.manifestError !== undefined) return json({ error: target.manifestError }, target.manifestStatus ?? 422);
        if (path === '/api/migration/manifest') { target.manifest = body as MigrationManifest; imp.setManifest(target.manifest); const r = json({ accepted: true }); target.okBodies.push(r); return r; }
        if (path === '/api/migration/chunk' && target.chunkError && (body as { seq: number }).seq === target.chunkError.at) return json({ error: target.chunkError.error }, 422);
        if (path === '/api/migration/restore' && target.restoreError !== undefined) return json({ error: target.restoreError }, 500);
        if (path === '/api/migration/restore' && target.restoreStatus) return json({ error: target.restoreStatus.error }, target.restoreStatus.status);
        if (path === '/api/migration/chunk' && target.lastPartBodyLagMs !== undefined && (body as { seq: number }).seq === (target.manifest?.chunks.length ?? 0) - 1) {
          imp.receiveChunk(body as Parameters<MigrationImporter['receiveChunk']>[0]);
          const lag = target.lastPartBodyLagMs;
          return new Response(new ReadableStream<Uint8Array>({ start(c) { setTimeout(() => { c.enqueue(new TextEncoder().encode('{}')); c.close(); }, lag); } }), { status: 200 });
        }
        if (path === '/api/migration/chunk') { const r = json(imp.receiveChunk(body as Parameters<MigrationImporter['receiveChunk']>[0])); target.okBodies.push(r); return r; }
        // The target's restore is not under test: answered without writing.
        if (path === '/api/migration/restore' && target.large?.at === 'restore') return new Response(sized({ success: true, verification: {} }, target.large.bytes), { status: 200 });
        if (path === '/api/migration/restore' && target.restoreReport !== undefined) return json({ success: true, verification: target.restoreReport });
        if (path === '/api/migration/restore') return json({ success: true, verification: {} });
      } catch (err: unknown) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
      return json({ error: `unexpected ${path}` }, 404);
    }),
  };
});

vi.mock('../core/migration-crypto.js', async (original) => {
  const real = await original<typeof import('../core/migration-crypto.js')>();
  return {
    ...real,
    deriveTransferKey: vi.fn((...args: Parameters<typeof real.deriveTransferKey>) => { const k = real.deriveTransferKey(...args); derivedKeys.push(k); return k; }),
    // A failure with no words of its own, after the target answered the handshake.
    verifyHandshake: vi.fn((...args: Parameters<typeof real.verifyHandshake>) => { if (cryptoFault.verify) throw new Error(''); return real.verifyHandshake(...args); }),
  };
});
const cryptoFault = vi.hoisted(() => ({ verify: false }));

const { LynoxHTTPApi } = await import('./http-api.js');
const { reloadConfig } = await import('../core/config.js');

/**
 * Walker 2 through its route (PRD D7): `POST /api/migration/export` in shell sidecar mode, the
 * tier unset. The workspace is left out of what reaches the target, the rest goes, and the
 * route's result says so. A pool directory at `chmod 000` is in the workspace: wired to a walk,
 * the export would end in an error event instead.
 */
describe('the migration export route in sidecar mode (real engine)', () => {
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const sidecar = { kind: 'sidecar', socket: '/run/lynox/shell.sock', root: {} } as unknown as ShellIsolation;
  let api: InstanceType<typeof LynoxHTTPApi>;
  let baseUrl: string;
  let dir: string;
  let dst: string;
  let locked: string;
  const saved: Record<string, string | undefined> = {};
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE'];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-sidecar-export-'));
    dst = mkdtempSync(join(tmpdir(), 'lynox-sidecar-export-dst-'));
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
    const addr = (api as unknown as { server: Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('no port');
    baseUrl = `http://127.0.0.1:${String(addr.port)}`;
    locked = join(dir, 'workspace', 'pool-7');
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(dir, 'workspace', 'mine.txt'), 'ZZ-mine');
    chmodSync(locked, 0o000);
    _resetWorkspaceAccess();
  }, 120_000);

  afterEach(() => {
    resetShellIsolationForTest();
    target.importer?.cleanup();
    target.importer = null;
    target.manifest = null;
    target.health = undefined;
    target.healthCalls = 0;
    target.claimsPlain = false;
    target.failCompletion = false;
    target.manifestError = undefined;
    target.manifestRaw = undefined;
    target.chunkError = undefined;
    target.restoreError = undefined;
    target.large = undefined;
    target.handshakeRaw = undefined;
    target.restoreReport = undefined;
    target.slow = undefined;
    target.lagMs = undefined;
    target.partsAnswered = 0;
    target.lastPartBodyLagMs = undefined;
    transferDeadline.ms = 60_000;
    target.restoreRaw = undefined;
    target.restoreBreaks = undefined;
    target.silent = undefined;
    target.okBodies = [];
    target.handshakeRefusal = undefined;
    target.broken = undefined;
    target.restoreStatus = undefined;
    target.unreachable = undefined;
    target.reset = undefined;
    target.badKey = false;
    target.badSignature = false;
    target.otherCurve = false;
    target.guardBlocksRestore = false;
    target.guardBlocks = undefined;
    target.oddStatus = undefined;
    target.guardText = undefined;
    target.abort = undefined;
    target.abortCalls = [];
    target.manifestStatus = undefined;
    target.noSessionId = false;
    target.holdCompletion = undefined;
    target.steps = [];
    derivedKeys.length = 0;
  });

  afterAll(async () => {
    try {
      await api?.shutdown();
    } finally {
      chmodSync(locked, 0o700);
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
      rmSync(dst, { recursive: true, force: true });
      reloadConfig();
    }
  });

  /** Runs the export and returns the SSE events by name. */
  async function exportTo(opts: { acceptPlainStores?: boolean; sameTarget?: boolean; ack?: unknown } = {}): Promise<Map<string, unknown>> {
    // `sameTarget`: the importer of the attempt before, with whatever session it still holds.
    if (opts.sameTarget !== true || target.importer === null) {
      target.importer = new MigrationImporter({ lynoxDir: dst, vaultKey: 'a-dst-vault-key-for-the-route-test', acceptPlainStores: opts.acceptPlainStores === true });
    }
    const res = await fetch(`${baseUrl}/api/migration/export`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetUrl: 'https://target.example', migrationToken: TOKEN, ...('ack' in opts ? { apis_not_carried_ack: opts.ack } : {}) }),
    });
    expect(res.status).toBe(200);
    const events = new Map<string, unknown>();
    for (const block of (await res.text()).split('\n\n')) {
      const name = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      if (name !== undefined && data !== undefined) events.set(name, JSON.parse(data));
    }
    return events;
  }

  it('leaves the workspace out of what reaches the target, carries the rest, and says so', async () => {
    setShellIsolationForTest(sidecar);
    const events = await exportTo();
    expect(events.get('error')).toBeUndefined();
    expect(events.get('done')).toMatchObject({ success: true, workspace: 'omitted-sidecar' });
    const names = target.manifest!.chunks.map(c => c.name);
    expect(names).toContain('engine.db');
    expect(names.filter(n => n.split(':')[0] === 'workspace')).toEqual([]);
  });

  it('names what the bundle left out of contained chats and bulk runs in the done step', async () => {
    setShellIsolationForTest(sidecar);
    const { MigrationExporter } = await import('../core/migration-export.js');
    const proto = MigrationExporter.prototype as unknown as { export: (...a: unknown[]) => unknown };
    const real = proto.export;
    const left = { threads: 1, bulk_runs: 1, rows: 7, files: 0 };
    // The real export, with the counts a pass over a contained chat reports.
    const spy = vi.spyOn(proto, 'export').mockImplementation(function (this: unknown, ...a: unknown[]) {
      return { ...(real.apply(this, a) as object), containedLeftOut: left };
    });
    try {
      const events = await exportTo();
      expect(events.get('error')).toBeUndefined();
      expect(events.get('done')).toMatchObject({ success: true, contained_left_out: left });
    } finally {
      spy.mockRestore();
    }
  });

  it('names nothing left out of contained data when the bundle left nothing out', async () => {
    setShellIsolationForTest(sidecar);
    const events = await exportTo();
    expect((events.get('done') as { contained_left_out?: unknown }).contained_left_out).toBeUndefined();
  });

  // As root a `chmod 000` directory closes nothing, so there is no failure to show.
  it.skipIf(IS_ROOT)('control: in local mode the same route walks the tree and fails on the closed directory', async () => {
    const events = await exportTo();
    expect(events.get('done')).toBeUndefined();
    expect((events.get('error') as { message: string }).message).toMatch(/EACCES|permission/i);
  });

  const HEALTH = { migration: { import_limit_mb: 100_000, baseline_mb: 1, k: 1.5, rest_factor: 1 } };
  const typeOf = (store: string): string | undefined => target.manifest?.chunks.find(c => c.name === store || c.name === `${store}:part0`)?.type;

  it('sends the stores as plaintext to a destination that takes them and publishes its numbers', async () => {
    setShellIsolationForTest(sidecar);
    target.health = HEALTH;
    const events = await exportTo({ acceptPlainStores: true });
    expect(events.get('error')).toBeUndefined();
    expect(typeOf('engine.db')).toBe('sqlite_db_plain');
    expect((events.get('done') as { plain: { stores: Array<{ store: string; path: string }> } }).plain.stores.find(s => s.store === 'engine.db')?.path).toBe('plain');
  });

  it('sends the stores raw, as today, when the destination does not say it takes plaintext, without asking its health', async () => {
    setShellIsolationForTest(sidecar);
    target.health = HEALTH;
    const events = await exportTo();
    expect(events.get('error')).toBeUndefined();
    expect(typeOf('engine.db')).toBe('sqlite_db');
    expect(target.healthCalls).toBe(0);
    expect((events.get('done') as { plain?: unknown }).plain).toBeUndefined();
  });

  it('sends the stores raw when the destination takes plaintext but its health body has no usable numbers', async () => {
    setShellIsolationForTest(sidecar);
    target.health = { migration: { ...HEALTH.migration, k: 0 } };
    const events = await exportTo({ acceptPlainStores: true });
    expect(events.get('error')).toBeUndefined();
    expect(target.healthCalls).toBe(1);
    expect(typeOf('engine.db')).toBe('sqlite_db');
  });

  it('shows a destination\'s refusal as its own text', async () => {
    setShellIsolationForTest(sidecar);
    // The handshake says yes, the importer does not take plaintext: it refuses the manifest.
    target.claimsPlain = true;
    target.health = HEALTH;
    const events = await exportTo();
    expect((events.get('error') as { message: string }).message)
      .toBe('The target instance refused the migration. It says: "The manifest carries a store as plaintext, which the target instance does not take yet; the source has to send it raw.". You can start the migration again in 30 minutes at the latest.');
  });

  it('shows at most 500 characters of a destination\'s text, and marks the cut', async () => {
    setShellIsolationForTest(sidecar);
    target.manifestError = 'x'.repeat(499) + 'yz';
    expect(((await exportTo()).get('error') as { message: string }).message).toBe(`The target instance refused the migration. It says: "${'x'.repeat(499)}y…". You can start the migration again in 30 minutes at the latest.`);
    target.manifestError = 'x'.repeat(500);
    expect(((await exportTo()).get('error') as { message: string }).message).toBe(`The target instance refused the migration. It says: "${'x'.repeat(500)}". You can start the migration again in 30 minutes at the latest.`);
  });

  it('keeps the raw answer in quotes after the step\'s own sentence when the destination gives no usable error text', async () => {
    setShellIsolationForTest(sidecar);
    for (const error of ['', 42, null]) {
      target.manifestError = error;
      expect(((await exportTo()).get('error') as { message: string }).message).toBe(`The target instance refused the migration. It says: ${JSON.stringify(JSON.stringify({ error }))}. You can start the migration again in 30 minutes at the latest.`);
    }
    target.manifestError = undefined;
    target.manifestRaw = 'bad gateway';
    expect(((await exportTo()).get('error') as { message: string }).message).toBe('The target instance refused the migration. It says: "bad gateway". You can start the migration again in 30 minutes at the latest.');
    // No words left to quote, in the error text or the raw answer: said as such, never as empty quotes.
    target.manifestRaw = undefined;
    for (const error of ['\n\t ', '\u202e']) {
      target.manifestError = error;
      expect(((await exportTo()).get('error') as { message: string }).message).toBe('The target instance refused the migration. The target instance gave no readable reason. You can start the migration again in 30 minutes at the latest.');
    }
    target.manifestError = undefined;
    for (const raw of ['', ' \u200b ']) {
      target.manifestRaw = raw;
      expect(((await exportTo()).get('error') as { message: string }).message).toBe('The target instance refused the migration. The target instance gave no readable reason. You can start the migration again in 30 minutes at the latest.');
    }
  });

  it('reads each answer of the destination up to its cap and names the step when one is larger', async () => {
    setShellIsolationForTest(sidecar);
    const message = async (): Promise<string | undefined> => ((await exportTo()).get('error') as { message: string } | undefined)?.message;
    // The handshake's key material: at the cap it is read and the migration goes on, one byte over it is not read.
    target.large = { at: 'handshake', bytes: TARGET_BODY_CAPS.handshake };
    expect(await message()).toBeUndefined();
    target.large = { at: 'handshake', bytes: TARGET_BODY_CAPS.handshake + 1 };
    expect(await message()).toBe('lynox could not set up the connection to the target instance: its answer is over 64 KiB, so lynox did not read it. Nothing was transferred. You can start the migration again in 30 minutes at the latest.');
    // The handshake's refusal.
    target.large = { at: 'handshake-refusal', bytes: TARGET_BODY_CAPS.handshake + 1 };
    expect(await message()).toBe('lynox could not set up the connection to the target instance: its answer is over 64 KiB, so lynox did not read it. Nothing was transferred.');
    // An answer too large to be lynox's: no wait, and nothing a retry changes.
    expect(((await exportTo()).get('error') as { retry?: unknown }).retry).toBe('none');
    target.large = { at: 'handshake-refusal', bytes: 600 };
    expect(await message()).toBe(`The target instance did not accept the migration. It says: "${'x'.repeat(500)}…". Nothing was transferred.`);
    // A refusal of the manifest (the same reader serves the chunks and the restore).
    target.large = undefined;
    target.manifestRaw = 'x'.repeat(TARGET_BODY_CAPS.refusal + 1);
    expect(await message()).toBe('The target instance refused the migration. Its answer is over 64 KiB, so lynox did not read it. You can start the migration again in 30 minutes at the latest.');
    target.manifestRaw = 'x'.repeat(TARGET_BODY_CAPS.refusal);
    expect(await message()).toBe(`The target instance refused the migration. It says: "${'x'.repeat(500)}…". You can start the migration again in 30 minutes at the latest.`);
    // The restore's report.
    target.manifestRaw = undefined;
    target.large = { at: 'restore', bytes: TARGET_BODY_CAPS.restore };
    expect(await message()).toBeUndefined();
    target.large = { at: 'restore', bytes: TARGET_BODY_CAPS.restore + 1 };
    expect(await message()).toBe('The target instance\'s report on restoring the data could not be read: its answer is over 8 MiB. Check on the target instance whether your data arrived before you migrate again.');
  });

  it('fails on an answer that is not JSON without quoting it, and says what the user can know', async () => {
    setShellIsolationForTest(sidecar);
    const message = async (): Promise<string | undefined> => ((await exportTo()).get('error') as { message: string } | undefined)?.message;
    target.handshakeRaw = 'not json \u202E at all';
    expect(await message()).toBe('lynox could not set up the connection to the target instance: its answer is not in the expected format. Nothing was transferred. You can start the migration again in 30 minutes at the latest.');
    target.handshakeRaw = undefined;
    target.restoreRaw = 'not json';
    expect(await message()).toBe('The target instance\'s report on restoring the data could not be read: its answer is not in the expected format. Check on the target instance whether your data arrived before you migrate again.');
  });

  it('says that the target still holds an earlier attempt, by its code or by an older target\'s text', async () => {
    setShellIsolationForTest(sidecar);
    const message = async (): Promise<string | undefined> => ((await exportTo()).get('error') as { message: string } | undefined)?.message;
    const told = 'The target instance is still holding an earlier migration attempt, so it did not accept a new one. Nothing was transferred. You can start the migration again in 30 minutes at the latest.';
    // The importer's own refusal text, pinned: the older targets in the fleet send it without a code.
    const imp = new MigrationImporter({ lynoxDir: dst, vaultKey: 'a-dst-vault-key-for-the-route-test' });
    imp.startHandshake(TOKEN);
    expect(() => imp.startHandshake(TOKEN)).toThrow(/^Migration session already active/);
    imp.cleanup();
    target.handshakeRefusal = { error: 'Migration session already active. Finalize or cleanup first.' };
    expect(await message()).toBe(told);
    target.handshakeRefusal = { error: 'something else', code: 'migration_session_active' };
    expect(await message()).toBe(told);
    // Control: another refusal is shown as the target's text.
    target.handshakeRefusal = { error: 'Invalid migration token' };
    expect(await message()).toBe('The target instance did not accept the migration. It says: "Invalid migration token". Nothing was transferred.');
    // A refusal without any words of its own.
    for (const error of ['', '\n\t ', '\u202e']) {
      target.handshakeRefusal = { error };
      expect(await message()).toBe('The target instance did not accept the migration. The target instance gave no readable reason. Nothing was transferred.');
    }
  });

  it('ends the target\'s session when it stops before the manifest, so the next attempt goes through at once', async () => {
    setShellIsolationForTest(sidecar);
    target.abort = 'real';
    target.failCompletion = true;
    const first = await exportTo();
    expect((first.get('error') as { message: string }).message).toBe('lynox could not finish setting up the connection to the target instance. Nothing was transferred. You can start the migration again now.');
    expect(target.abortCalls).toHaveLength(1);
    expect(target.abortCalls[0]).toMatch(/^[0-9a-f]{32}$/);
    // The same target, at once: its session is gone, so the handshake is not turned away.
    target.failCompletion = false;
    const second = await exportTo({ sameTarget: true });
    expect(second.get('error')).toBeUndefined();
    expect(second.get('done')).toMatchObject({ success: true });
  });

  it('after a refused manifest, lets the target\'s words stand alone once it ended the session', async () => {
    setShellIsolationForTest(sidecar);
    const message = async (): Promise<string | undefined> => ((await exportTo()).get('error') as { message: string } | undefined)?.message;
    target.manifestError = 'The bundle names a store this instance does not know';
    target.abort = 'real';
    expect(await message()).toBe('The target instance refused the migration. It says: "The bundle names a store this instance does not know".');
    // Not confirmed: the session may still be held, so the 30 minutes stay.
    target.abort = { status: 200, body: { aborted: false } };
    expect(await message()).toBe('The target instance refused the migration. It says: "The bundle names a store this instance does not know". You can start the migration again in 30 minutes at the latest.');
    expect(target.abortCalls).toHaveLength(2);
    // The target failing or busy is no refusal of the manifest: once the session ended, start again now.
    target.abort = 'real';
    for (const status of [503, 429]) {
      target.manifestStatus = status;
      expect(await message()).toBe('The target instance refused the migration. It says: "The bundle names a store this instance does not know". You can start the migration again now.');
    }
  });

  it('keeps the 30 minutes where the target did not confirm that it ended the session', async () => {
    setShellIsolationForTest(sidecar);
    const message = async (): Promise<string | undefined> => ((await exportTo()).get('error') as { message: string } | undefined)?.message;
    const later = 'lynox could not finish setting up the connection to the target instance. Nothing was transferred. You can start the migration again in 30 minutes at the latest.';
    target.failCompletion = true;
    // An older target: no route (404), or no session id in its handshake, so no abort is sent.
    expect(await message()).toBe(later);
    target.abort = 'real';
    target.noSessionId = true;
    expect(await message()).toBe(later);
    expect(target.abortCalls).toEqual([]);
    target.noSessionId = false;
    // The target answers, but does not say it ended the session.
    for (const abort of [{ status: 200, body: { aborted: false } }, { status: 200, body: { aborted: 'true' } }, { status: 409, body: { error: 'in transfer' } }, { status: 500, body: { aborted: true } }]) {
      target.abort = abort;
      expect(await message()).toBe(later);
    }
    expect(target.abortCalls).toHaveLength(4);
  });

  it('sends no abort once the target took the manifest, nor after a refused handshake or a signature that does not check', async () => {
    setShellIsolationForTest(sidecar);
    target.abort = 'real';
    target.chunkError = { at: 0, error: 'chunk refused' };
    const after = (await exportTo()).get('error') as { message: string };
    expect(after.message).toMatch(/You can start the migration again in 30 minutes at the latest\.$/);
    target.chunkError = undefined;
    // A target whose signature does not check is not asked anything further.
    target.badSignature = true;
    expect(((await exportTo()).get('error') as { message: string }).message).toMatch(/^lynox could not confirm that it is talking to the target instance/);
    target.badSignature = false;
    target.handshakeRefusal = { error: 'Migration session already active. Finalize or cleanup first.' };
    const refused = (await exportTo()).get('error') as { message: string };
    expect(refused.message).toMatch(/still holding an earlier migration attempt/);
    expect(target.abortCalls).toEqual([]);
  });

  it('gives up on a target that does not start answering, per step, with what the user can know', { timeout: 30_000 }, async () => {
    setShellIsolationForTest(sidecar);
    const message = async (): Promise<string | undefined> => ((await exportTo()).get('error') as { message: string } | undefined)?.message;
    target.silent = 'handshake';
    expect(await message()).toBe('lynox could not set up the connection to the target instance: it did not answer within 0.3 seconds. Nothing was transferred. You can start the migration again in 30 minutes at the latest.');
    target.silent = 'completion';
    expect(await message()).toBe('lynox could not set up the connection to the target instance: it did not answer within 0.3 seconds. Nothing was transferred. You can start the migration again in 30 minutes at the latest.');
    target.silent = 'manifest';
    expect(await message()).toBe('The target instance did not answer within 0.4 seconds. lynox stopped before sending your data. You can start the migration again in 30 minutes at the latest.');
    target.silent = 'chunk';
    expect(await message()).toBe('The target instance did not answer within 0.5 seconds while receiving part 1 of the data. lynox stopped; the target instance has not restored anything. You can start the migration again in 30 minutes at the latest.');
    target.silent = 'restore';
    expect(await message()).toBe('The target instance\'s report on restoring the data could not be read: it did not answer within 3 seconds. Check on the target instance whether your data arrived before you migrate again.');
  });

  it('reads the target\'s answers to the manifest and every chunk to their end', async () => {
    setShellIsolationForTest(sidecar);
    const events = await exportTo();
    expect(events.get('error')).toBeUndefined();
    expect(target.okBodies.length).toBeGreaterThan(1);
    expect(target.okBodies.every((r) => r.bodyUsed)).toBe(true);
  });

  it('fails the handshake on an answer without its fields, and passes a nested restore report on cut, not as an error', async () => {
    setShellIsolationForTest(sidecar);
    const message = async (): Promise<string | undefined> => ((await exportTo()).get('error') as { message: string } | undefined)?.message;
    for (const raw of ['null', '{}', '{"serverPubKey":1,"signature":"s","challengeNonce":"n"}']) {
      target.handshakeRaw = raw;
      expect(await message()).toBe('lynox could not set up the connection to the target instance: its answer is not in the expected format. Nothing was transferred. You can start the migration again in 30 minutes at the latest.');
    }
    target.handshakeRaw = undefined;
    target.restoreRaw = JSON.stringify({ success: true, verification: { secretsImported: 1 } }).replace('{"secretsImported":1}', '['.repeat(200_000) + ']'.repeat(200_000));
    const events = await exportTo();
    expect(events.get('error')).toBeUndefined();
    expect(events.get('done')).toMatchObject({ success: true });
  });

  it('passes the network guard\'s refusal of the restore request on with the retry sentence, and asks to check the target for anything else', async () => {
    setShellIsolationForTest(sidecar);
    target.guardBlocksRestore = true;
    expect(((await exportTo()).get('error') as { message: string }).message).toBe('lynox did not send the request to restore the data: the redirect points to a private address. The target instance has not restored anything. You can start the migration again in 30 minutes at the latest.');
    // One without any words of its own.
    target.guardText = '';
    expect(((await exportTo()).get('error') as { message: string }).message).toBe('The request to restore the data ended unexpectedly. Check on the target instance whether your data arrived before you migrate again.');
  });

  it('words a connection that cannot be made per step, never with the transport\'s own text', async () => {
    setShellIsolationForTest(sidecar);
    const message = async (): Promise<string | undefined> => ((await exportTo()).get('error') as { message: string } | undefined)?.message;
    target.unreachable = 'handshake';
    expect(await message()).toBe('lynox could not set up the connection to the target instance: it could not be reached. Nothing was transferred.');
    target.unreachable = 'manifest';
    expect(await message()).toBe('lynox could not reach the target instance. lynox stopped before sending your data. You can start the migration again in 30 minutes at the latest.');
    target.unreachable = 'chunk';
    expect(await message()).toBe('lynox lost the connection to the target instance while sending part 1 of the data. lynox stopped; the target instance has not restored anything. You can start the migration again in 30 minutes at the latest.');
  });

  it('words a request the guard does not let out per step, never with the guard\'s own text', async () => {
    setShellIsolationForTest(sidecar);
    const message = async (): Promise<string | undefined> => ((await exportTo()).get('error') as { message: string } | undefined)?.message;
    target.guardBlocks = 'handshake';
    expect(await message()).toBe('lynox could not set up the connection to the target instance: lynox could not send its request to it. Nothing was transferred.');
    target.guardBlocks = 'completion';
    expect(await message()).toBe('lynox could not set up the connection to the target instance: lynox could not send its request to it. Nothing was transferred. You can start the migration again in 30 minutes at the latest.');
    target.guardBlocks = 'manifest';
    expect(await message()).toBe('lynox could not send its request to the target instance. lynox stopped before sending your data. You can start the migration again in 30 minutes at the latest.');
    target.guardBlocks = 'chunk';
    const written = vi.spyOn(process.stderr, 'write');
    try {
      expect(await message()).toBe('lynox could not send part 1 of the data to the target instance. lynox stopped; the target instance has not restored anything. You can start the migration again in 30 minutes at the latest.');
      // The log names the kind only, never the address the guard saw.
      const logged = written.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('migration: a request to the target'));
      expect(logged).toEqual(['[lynox:http] migration: a request to the target did not go out (Error)\n']);
      expect(written.mock.calls.some((c) => String(c[0]).includes('10.0.0.5'))).toBe(false);
    } finally {
      written.mockRestore();
    }
  });

  it('waits where the first handshake request got no answer in time or failed after it went out: in the sentence, in the retry and in the abort', { timeout: 30_000 }, async () => {
    setShellIsolationForTest(sidecar);
    const WAIT = 'You can start the migration again in 30 minutes at the latest.';
    type Stop = { code?: unknown; retry?: unknown; message?: string };
    type Cause = 'guardBlocks' | 'unreachable' | 'reset' | 'silent' | 'oddStatus';
    const stopAt = async (cause: Cause, step: 'handshake' | 'completion'): Promise<Stop> => {
      target.guardBlocks = undefined; target.unreachable = undefined; target.reset = undefined; target.silent = undefined; target.oddStatus = undefined;
      target.abortCalls = [];
      // The target ends a session it was asked to end, so an abort that went out shows here.
      target.abort = 'real';
      (target as Record<Cause, unknown>)[cause] = step;
      try { return ((await exportTo()).get('error') ?? {}) as Stop; } finally { (target as Record<Cause, unknown>)[cause] = undefined; }
    };
    // The first request: kept in by the guard, or a connection failure — refused, or reset after the
    // request was sent. A connection failure is taken as not reached; a reset may have reached the
    // target, and a retry then meets the target's own wait (this pins today's behaviour for it).
    for (const cause of ['guardBlocks', 'unreachable', 'reset'] as const) {
      const stop = await stopAt(cause, 'handshake');
      expect(stop.message?.endsWith('Nothing was transferred.'), cause).toBe(true);
      expect(stop.message, cause).not.toContain(WAIT);
      expect(stop.retry, cause).toBe(cause === 'guardBlocks' ? 'none' : 'now');
      expect(target.abortCalls, cause).toEqual([]);
    }
    // The first request: no answer in time, or failed after it went out — the target may hold a session.
    for (const cause of ['silent', 'oddStatus'] as const) {
      const stop = await stopAt(cause, 'handshake');
      expect(stop.message?.endsWith(WAIT), cause).toBe(true);
      expect(stop.retry, cause).toBe('later');
      // The target named no session yet: there is nothing to end.
      expect(target.abortCalls, cause).toEqual([]);
    }
    // The completion: the target answered the first request and named its session, whatever the cause;
    // lynox ends it, and once the target confirms, the user can start again now.
    for (const cause of ['guardBlocks', 'unreachable', 'reset', 'silent', 'oddStatus'] as const) {
      const stop = await stopAt(cause, 'completion');
      expect(stop.code, cause).toBe('handshake_unreachable');
      expect(target.abortCalls.length, cause).toBe(1);
      expect(stop.retry, cause).toBe('now');
      expect(stop.message?.endsWith('You can start the migration again now.'), cause).toBe(true);
      expect(stop.message, cause).not.toContain(WAIT);
    }
  });

  it('words a request that went out and failed without a connection error per step, never as one that was not sent', async () => {
    setShellIsolationForTest(sidecar);
    const message = async (): Promise<string | undefined> => ((await exportTo()).get('error') as { message: string } | undefined)?.message;
    target.oddStatus = 'handshake';
    expect(await message()).toBe('lynox could not set up the connection to the target instance: the request to it failed. Nothing was transferred. You can start the migration again in 30 minutes at the latest.');
    target.oddStatus = 'manifest';
    expect(await message()).toBe('The request to the target instance failed. lynox stopped before sending your data. You can start the migration again in 30 minutes at the latest.');
    target.oddStatus = 'chunk';
    expect(await message()).toBe('The request with part 1 of the data to the target instance failed. lynox stopped; the target instance has not restored anything. You can start the migration again in 30 minutes at the latest.');
  });

  it('treats a server key that does not parse, or is on another curve, as an answer in the wrong format', async () => {
    setShellIsolationForTest(sidecar);
    target.otherCurve = true;
    expect(((await exportTo()).get('error') as { message: string }).message).toBe('lynox could not set up the connection to the target instance: its answer is not in the expected format. Nothing was transferred. You can start the migration again in 30 minutes at the latest.');
    target.otherCurve = false;
    target.badKey = true;
    expect(((await exportTo()).get('error') as { message: string }).message).toBe('lynox could not set up the connection to the target instance: its answer is not in the expected format. Nothing was transferred. You can start the migration again in 30 minutes at the latest.');
  });

  it('says nothing was transferred for a stop without words before the handshake', async () => {
    setShellIsolationForTest(sidecar);
    const proto = (await import('../core/migration-export.js')).MigrationExporter.prototype as unknown as { preview: () => unknown };
    const spy = vi.spyOn(proto, 'preview').mockImplementation(() => { throw new Error(''); });
    try {
      expect(((await exportTo()).get('error') as { message: string }).message).toBe('The migration stopped for a reason lynox could not read. Nothing was transferred.');
    } finally { spy.mockRestore(); }
  });

  it('adds no retry sentence where the same attempt would fail again', async () => {
    setShellIsolationForTest(sidecar);
    // The source's own bound: the bundle does not fit one migration.
    const proto = (await import('../core/migration-export.js')).MigrationExporter.prototype as unknown as { export: (...a: unknown[]) => unknown };
    const spy = vi.spyOn(proto, 'export').mockImplementation(() => { throw new Error('This instance\'s data does not fit one migration: it is 600 MiB. None of your data was sent, and the data on this instance is unchanged. A migration cannot move only part of it; write to support@lynox.ai with this message and we will look at it with you.'); });
    try {
      expect(((await exportTo()).get('error') as { message: string }).message).toBe('This instance\'s data does not fit one migration: it is 600 MiB. None of your data was sent, and the data on this instance is unchanged. A migration cannot move only part of it; write to support@lynox.ai with this message and we will look at it with you.');
    } finally { spy.mockRestore(); }
    // A handshake whose signature does not check.
    target.badSignature = true;
    expect(((await exportTo()).get('error') as { message: string }).message).toBe('lynox could not confirm that it is talking to the target instance, so it did not set up the connection. Nothing was transferred. If this happens again, write to support@lynox.ai.');
  });

  it('adds the retry sentence to a stop after the handshake that did not word one', async () => {
    setShellIsolationForTest(sidecar);
    // The export refuses on the source after the handshake (here: a collector fails).
    const proto = (await import('../core/migration-export.js')).MigrationExporter.prototype as unknown as { collectConfig: () => unknown };
    const spy = vi.spyOn(proto, 'collectConfig').mockImplementation(() => { throw new Error('config unreadable'); });
    try {
      expect(((await exportTo()).get('error') as { message: string }).message).toBe('config unreadable. You can start the migration again in 30 minutes at the latest.');
      // A stop without any words of its own still says what the user can do.
      spy.mockImplementation(() => { throw new Error(''); });
      expect(((await exportTo()).get('error') as { message: string }).message).toBe('The migration stopped for a reason lynox could not read. You can start the migration again in 30 minutes at the latest.');
      // Any text reaching the user is cleaned, also one that did not come from the target.
      spy.mockImplementation(() => { throw new Error('config\u202e unreadable\n'); });
      expect(((await exportTo()).get('error') as { message: string }).message).toBe('config unreadable. You can start the migration again in 30 minutes at the latest.');
    } finally { spy.mockRestore(); }
  });

  it('says that the connection broke when a refusal breaks off mid-way, never the transport\'s own words', async () => {
    setShellIsolationForTest(sidecar);
    const message = async (): Promise<string | undefined> => ((await exportTo()).get('error') as { message: string } | undefined)?.message;
    target.broken = 'handshake-refusal';
    expect(await message()).toBe('lynox could not set up the connection to the target instance: the connection broke before its answer was complete. Nothing was transferred.');
    // A refused handshake starts no session on the target: the retry is now, as the sentence says.
    expect(((await exportTo()).get('error') as { retry?: unknown }).retry).toBe('now');
    target.broken = 'manifest';
    expect(await message()).toBe('The target instance refused the migration. The connection broke before its answer was complete. You can start the migration again in 30 minutes at the latest.');
  });

  it('stops a target that answers every step just inside its deadline once the whole transfer runs out of time', { timeout: 30_000 }, async () => {
    setShellIsolationForTest(sidecar);
    const message = async (): Promise<string | undefined> => ((await exportTo()).get('error') as { message: string } | undefined)?.message;
    // Each part answered after 300 ms, inside its 500 ms; the whole transfer may take 700 ms.
    target.lagMs = 300;
    transferDeadline.ms = 700;
    expect(await message()).toBe('The migration took longer than 0.7 seconds, so lynox stopped it. The target instance has not restored anything. You can start the migration again in 30 minutes at the latest.');
    // Stopped while a part was still waiting, not after all of them: at most two of the five answered.
    expect(target.manifest?.chunks.length).toBe(5);
    expect(target.partsAnswered).toBeLessThanOrEqual(2);
    // Out of time while the restore was asked for: the data has gone out, so check the target.
    // (The restore does not answer; the whole transfer's 1.5 s end before its own 3 s.)
    target.lagMs = undefined;
    target.silent = 'restore';
    transferDeadline.ms = 1500;
    expect(await message()).toBe('The migration took longer than 1.5 seconds, so lynox stopped waiting for the target instance to restore the data. Check on the target instance whether your data arrived before you migrate again.');
    target.silent = undefined;
    // Out of time before the restore was asked for (the last part's answer took the rest): nothing
    // was restored, so the user can try again.
    transferDeadline.ms = 300;
    target.lastPartBodyLagMs = 600;
    expect(await message()).toBe('The migration took longer than 0.3 seconds, so lynox stopped it. The target instance has not restored anything. You can start the migration again in 30 minutes at the latest.');
    target.lastPartBodyLagMs = undefined;
    // Control: the same lag with time enough completes.
    target.lagMs = 300;
    transferDeadline.ms = 60_000;
    const done = await exportTo();
    expect(done.get('error')).toBeUndefined();
    expect(done.get('done')).toBeDefined();
  });

  it('gives up on an answer that does not arrive in full in time, per step', { timeout: 30_000 }, async () => {
    setShellIsolationForTest(sidecar);
    const message = async (): Promise<string | undefined> => ((await exportTo()).get('error') as { message: string } | undefined)?.message;
    target.slow = 'handshake';
    expect(await message()).toBe('lynox could not set up the connection to the target instance: it did not finish its answer within 1.5 seconds. Nothing was transferred. You can start the migration again in 30 minutes at the latest.');
    target.slow = 'handshake-refusal';
    expect(await message()).toBe('lynox could not set up the connection to the target instance: it did not finish its answer within 1.5 seconds. Nothing was transferred.');
    // A refused handshake starts no session on the target: the retry is now, as the sentence says.
    expect(((await exportTo()).get('error') as { retry?: unknown }).retry).toBe('now');
    target.slow = 'manifest';
    expect(await message()).toBe('The target instance refused the migration. It did not finish its answer within 1.5 seconds. You can start the migration again in 30 minutes at the latest.');
    target.slow = 'restore';
    expect(await message()).toBe('The target instance\'s report on restoring the data could not be read: it did not finish its answer within 1.5 seconds. Check on the target instance whether your data arrived before you migrate again.');
  });

  it('passes the target\'s restore report on with its strings cleaned', async () => {
    setShellIsolationForTest(sidecar);
    target.restoreReport = { databasesRestored: ['engine.db'], portableDirSkipped: ['workspace/a\u202Eb\nc'], secretsImported: 2 };
    const events = await exportTo();
    expect(events.get('error')).toBeUndefined();
    expect((events.get('done') as { verification: unknown }).verification).toEqual({ databasesRestored: ['engine.db'], portableDirSkipped: ['workspace/ab c'], secretsImported: 2 });
  });

  it('names what the user can do next with the error: start again now, later, check the target first, or nothing a retry changes', async () => {
    setShellIsolationForTest(sidecar);
    const retry = async (): Promise<unknown> => ((await exportTo()).get('error') as { retry?: unknown } | undefined)?.retry;
    // The handshake refused as it is (a 4xx): the same attempt fails again, so no retry.
    target.handshakeRefusal = { error: 'Invalid migration token' };
    expect(await retry()).toBe('none');
    target.handshakeRefusal = undefined;
    // The target busy with the manifest (a 5xx): a session may still be held and the target did not end it: wait.
    target.manifestError = 'no';
    target.manifestStatus = 503;
    expect(await retry()).toBe('later');
    // The target ended it: start again now.
    target.abort = 'real';
    expect(await retry()).toBe('now');
    // The manifest refused as it is (a 4xx): no retry, whether or not the session was ended.
    target.manifestStatus = undefined;
    expect(await retry()).toBe('none');
    target.manifestError = undefined;
    target.abort = undefined;
    // The restore may have run in part: check the target first.
    target.restoreError = 'restore refused';
    expect(await retry()).toBe('check');
    target.restoreError = undefined;
    // A signature that does not check fails the same way on every attempt: no retry.
    target.badSignature = true;
    expect(await retry()).toBe('none');
    target.badSignature = undefined;
  });

  /** The error event's code, params and retry; its English message is checked by the tests above. */
  async function stopOf(): Promise<{ code?: unknown; params?: Record<string, unknown>; retry?: unknown; message?: unknown }> {
    return ((await exportTo()).get('error') ?? {}) as { code?: unknown; params?: Record<string, unknown>; retry?: unknown; message?: unknown };
  }

  it('gives each stop a code, its parameters and its retry for the UI\'s own sentence', { timeout: 30_000 }, async () => {
    setShellIsolationForTest(sidecar);
    // The handshake: three groups, the fine cause only in the log.
    target.unreachable = 'handshake';
    expect(await stopOf()).toMatchObject({ code: 'handshake_unreachable', params: {}, retry: 'now' });
    target.unreachable = undefined;
    target.guardBlocks = 'handshake';
    expect(await stopOf()).toMatchObject({ code: 'handshake_blocked', retry: 'none' });
    target.guardBlocks = undefined;
    target.handshakeRaw = 'not json';
    expect(await stopOf()).toMatchObject({ code: 'handshake_not_lynox', retry: 'none' });
    target.handshakeRaw = undefined;
    // A request of the completion that does not get through reads as the first one not getting through.
    target.guardBlocks = 'completion';
    expect((await stopOf()).code).toBe('handshake_unreachable');
    target.guardBlocks = undefined;
    // The completion refused, with the target's words for the box.
    target.failCompletion = true;
    expect(await stopOf()).toMatchObject({ code: 'handshake_incomplete', params: { targetText: 'completion refused' } });
    target.failCompletion = false;
    // A target still holding an earlier attempt.
    target.handshakeRefusal = { error: 'x', code: 'migration_session_active' };
    expect(await stopOf()).toMatchObject({ code: 'target_session_active', params: {} });
    // The handshake refused (4xx), with its words; without words, no box.
    target.handshakeRefusal = { error: 'Invalid migration token' };
    expect(await stopOf()).toEqual({ code: 'handshake_refused', params: { targetText: 'Invalid migration token' }, retry: 'none', message: 'The target instance did not accept the migration. It says: "Invalid migration token". Nothing was transferred.' });
    target.handshakeRefusal = { error: '\u200E' };
    expect(await stopOf()).toMatchObject({ code: 'handshake_refused', params: {} });
    target.handshakeRefusal = undefined;
    // The handshake refused by a target failing (5xx): a retry may pass.
    target.large = { at: 'handshake-refusal', bytes: 100 };
    expect(await stopOf()).toMatchObject({ code: 'handshake_unavailable', params: { targetText: 'x'.repeat(100) }, retry: 'now' });
    target.large = undefined;
    target.badSignature = true;
    expect(await stopOf()).toMatchObject({ code: 'handshake_unverified', params: {}, retry: 'none' });
    target.badSignature = false;
    // The manifest: refused as it is, the target failing, and not reachable.
    target.manifestError = 'The bundle names a store this instance does not know';
    expect(await stopOf()).toMatchObject({ code: 'manifest_refused', params: { targetText: 'The bundle names a store this instance does not know' }, retry: 'none' });
    target.manifestStatus = 503;
    expect(await stopOf()).toMatchObject({ code: 'manifest_unavailable', retry: 'later' });
    target.manifestError = undefined;
    target.manifestStatus = undefined;
    target.broken = 'manifest';
    expect((await stopOf()).code).toBe('manifest_unreachable');
    target.broken = undefined;
    target.unreachable = 'manifest';
    expect(await stopOf()).toMatchObject({ code: 'manifest_unreachable', params: {}, retry: 'later' });
    target.unreachable = undefined;
  });

  it('gives the stops whose retry follows the target\'s session their code and that retry', async () => {
    setShellIsolationForTest(sidecar);
    // A target still holding an earlier attempt: its refusal starts no session of this one, but the
    // earlier attempt holds the target until it expires, so a new one waits for it.
    target.handshakeRefusal = { error: 'x', code: 'migration_session_active' };
    expect(await stopOf()).toMatchObject({ code: 'target_session_active', retry: 'later' });
    target.handshakeRefusal = undefined;
    // The completion refused: the target answered the handshake and holds a session it did not end.
    target.failCompletion = true;
    expect(await stopOf()).toMatchObject({ code: 'handshake_incomplete', retry: 'later' });
    // The target ended it: start again now.
    target.abort = 'real';
    expect(await stopOf()).toMatchObject({ code: 'handshake_incomplete', retry: 'now' });
    target.abort = undefined;
    target.failCompletion = false;
    // A refusal of the manifest that breaks off mid-way: read as the target not being reachable, its
    // session still held.
    target.broken = 'manifest';
    expect(await stopOf()).toMatchObject({ code: 'manifest_unreachable', params: {}, retry: 'later' });
    target.abort = 'real';
    expect(await stopOf()).toMatchObject({ code: 'manifest_unreachable', params: {}, retry: 'now' });
    target.abort = undefined;
    target.broken = undefined;
  });

  // An API profile file no row names does not travel.
  describe('API profile files that are not transferred', () => {
    const auditRows = (): Array<{ action: string; target: string | null; actor_kind: string }> => {
      const db = new Database(join(dir, 'engine.db'), { readonly: true });
      try {
        return db.prepare("SELECT action, target, actor_kind FROM audit_log WHERE action = 'migration:apis_not_carried'").all() as Array<{ action: string; target: string | null; actor_kind: string }>;
      } finally {
        db.close();
      }
    };
    const plant = (): string => {
      const path = join(dir, 'apis', 'z.json');
      mkdirSync(join(dir, 'apis'), { recursive: true });
      writeFileSync(path, JSON.stringify({ id: 'z', name: 'z', base_url: 'https://api.example.com' }));
      return path;
    };

    it('without the confirmation the route stops before it asks the target anything, and records nothing', async () => {
      setShellIsolationForTest(sidecar);
      const path = plant();
      try {
        const events = await exportTo();
        expect(events.get('error')).toMatchObject({ code: 'apis_not_carried', params: { count: 1 }, retry: 'none' });
        expect(target.steps, 'no request to the target').toEqual([]);
        expect(auditRows()).toEqual([]);
        // A confirmation that is not a number stops it the same way, never confirms.
        target.steps = [];
        expect((await exportTo({ ack: true })).get('error')).toMatchObject({ code: 'apis_changed', retry: 'none' });
        expect(target.steps).toEqual([]);
      } finally {
        rmSync(path, { force: true });
      }
    });

    it('with the count confirmed, the export goes, the file stays behind, and the source records the confirmation once', async () => {
      setShellIsolationForTest(sidecar);
      const path = plant();
      try {
        const events = await exportTo({ ack: 1 });
        expect(events.get('error')).toBeUndefined();
        expect(events.get('done')).toMatchObject({ success: true });
        expect(target.manifest!.chunks.filter(c => c.apisNotCarried !== undefined).map(c => [c.name, c.apisNotCarried])).toEqual([['engine.db', { count: 1 }]]);
        expect(target.manifest!.chunks.some(c => c.name.split(':')[0] === 'apis')).toBe(false);
        expect(auditRows()).toEqual([{ action: 'migration:apis_not_carried', target: 'count 1', actor_kind: 'owner' }]);
      } finally {
        rmSync(path, { force: true });
      }
    });

    it('a confirmation the source cannot record stops the export before the manifest goes', async () => {
      setShellIsolationForTest(sidecar);
      const path = plant();
      const { AuditLog } = await import('../core/audit-log.js');
      const real = AuditLog.prototype.record;
      const spy = vi.spyOn(AuditLog.prototype, 'record').mockImplementation(function (this: InstanceType<typeof AuditLog>, entry) {
        if (entry.action === 'migration:apis_not_carried') throw new Error('disk full');
        real.call(this, entry);
      });
      try {
        const events = await exportTo({ ack: 1 });
        expect(events.get('error')).toMatchObject({ code: 'export_failed' });
        expect(String((events.get('error') as { message: string }).message)).toMatch(/could not record/);
        expect(target.steps).not.toContain('manifest');
      } finally {
        spy.mockRestore();
        rmSync(path, { force: true });
      }
    });
  });

  it('gives a folder over the limits its code and no retry, after the handshake too', async () => {
    // Local mode, so the workspace is walked: open the closed directory for this case.
    chmodSync(locked, 0o700);
    const { MigrationExporter } = await import('../core/migration-export.js');
    const proto = MigrationExporter.prototype as unknown as { export: (...a: unknown[]) => unknown };
    const real = proto.export;
    // The real exporter, with limits the data dir's `workspace` folder is over: two files, one allowed.
    const extra = join(dir, 'workspace', 'more.txt');
    writeFileSync(extra, 'more');
    const spy = vi.spyOn(proto, 'export').mockImplementation(function (this: unknown, ...a: unknown[]) {
      (this as { portableDirLimits: unknown }).portableDirLimits = { maxEntries: 1, maxBytes: 1024 };
      return real.apply(this, a);
    });
    try {
      expect(await stopOf()).toMatchObject({ code: 'folder_too_large', params: { dir: 'workspace', entries: 1, bytes: 1024 }, retry: 'none' });
    } finally {
      spy.mockRestore();
      rmSync(extra, { force: true });
      chmodSync(locked, 0o000);
    }
  });

  it('names a part by its number out of all parts and by its kind, never by its name', async () => {
    setShellIsolationForTest(sidecar);
    target.unreachable = 'chunk';
    const lost = await stopOf();
    expect(lost).toMatchObject({ code: 'chunk_unreachable', retry: 'later' });
    expect(lost.params).toEqual({ part: 1, parts: expect.any(Number) as number, kind: expect.any(String) as string });
    target.unreachable = undefined;
    target.chunkError = { at: 2, error: 'chunk refused' };
    const refused = await stopOf();
    expect(refused).toMatchObject({ code: 'chunk_refused', retry: 'later', params: { part: 3, targetText: 'chunk refused' } });
    // The kind is the manifest's type for that part, one of the fixed types, never a file or table name.
    expect(refused.params?.['kind']).toBe(target.manifest?.chunks[2]?.type);
    expect(JSON.stringify(refused.params)).not.toContain(target.manifest?.chunks[2]?.name ?? '-');
    target.chunkError = undefined;
  });

  it('gives the restore\'s stops their codes: refused before it began, failed on the target, unreadable, blocked, failed', async () => {
    setShellIsolationForTest(sidecar);
    target.restoreStatus = { status: 400, error: 'Cannot restore — not all chunks received.' };
    expect(await stopOf()).toMatchObject({ code: 'restore_refused', params: { targetText: 'Cannot restore — not all chunks received.' }, retry: 'later' });
    target.restoreStatus = { status: 500, error: 'restore refused' };
    expect(await stopOf()).toMatchObject({ code: 'restore_failed_on_target', params: { targetText: 'restore refused' }, retry: 'check' });
    target.restoreStatus = undefined;
    target.restoreRaw = 'not json';
    expect(await stopOf()).toMatchObject({ code: 'restore_unreadable', params: {}, retry: 'check' });
    target.restoreRaw = undefined;
    target.guardBlocksRestore = true;
    expect(await stopOf()).toMatchObject({ code: 'restore_blocked', params: {}, retry: 'later' });
    target.guardText = 'socket hang up in the restore';
    expect(await stopOf()).toMatchObject({ code: 'restore_failed', params: { detail: 'socket hang up in the restore' }, retry: 'check' });
    // This instance's home directory shows as ~ in the restore's error text too.
    target.guardText = `cannot read ${homedir()}/.lynox/restore.log`;
    expect(await stopOf()).toMatchObject({ code: 'restore_failed', params: { detail: 'cannot read ~/.lynox/restore.log' } });
    // The home directory goes before the text is cut, so a cut cannot leave part of it.
    target.guardText = `${'x'.repeat(490)} ${homedir()}/.lynox/restore.log`;
    expect(await stopOf()).toMatchObject({ code: 'restore_failed', params: { detail: `${'x'.repeat(490)} ~/.lynox/…` } });
    target.guardText = undefined;
    target.guardBlocksRestore = false;
    // A stop lynox cannot name, once the restore was asked for: it may have run, so check the target first.
    target.restoreBreaks = true;
    const unnamed = await stopOf();
    expect(unnamed).toMatchObject({ code: 'unknown', retry: 'check' });
    // Its English sentence for the log and the API shows the home directory as ~ as well.
    expect(unnamed.message).toContain('the reply broke at ~/.lynox');
    expect(unnamed.message).not.toContain(homedir());
    target.restoreBreaks = undefined;
  });

  it('says how long the migration may take with the deadline\'s stops, in milliseconds for the UI to word', { timeout: 30_000 }, async () => {
    setShellIsolationForTest(sidecar);
    transferDeadline.ms = 700;
    target.lagMs = 300;
    expect(await stopOf()).toEqual(expect.objectContaining({ code: 'transfer_out_of_time', params: { durationMs: 700 }, retry: 'later' }));
    target.lagMs = undefined;
    transferDeadline.ms = 1500;
    target.silent = 'restore';
    expect(await stopOf()).toEqual(expect.objectContaining({ code: 'restore_out_of_time', params: { durationMs: 1500 }, retry: 'check' }));
    target.silent = undefined;
  });

  it('gives the exporter\'s own stops their codes, and an empty stop the unreadable one', async () => {
    setShellIsolationForTest(sidecar);
    const { MigrationExporter } = await import('../core/migration-export.js');
    const { MigrationStop } = await import('../core/migration-stop.js');
    const proto = MigrationExporter.prototype as unknown as { export: (...a: unknown[]) => unknown; preview: () => unknown };
    let spy = vi.spyOn(proto, 'export').mockImplementation(() => { throw new MigrationStop('data_too_large', 'too large', { bytes: 600, maxBytes: 500 }); });
    try {
      expect(await stopOf()).toMatchObject({ code: 'data_too_large', params: { bytes: 600, maxBytes: 500 }, retry: 'none' });
    } finally { spy.mockRestore(); }
    spy = vi.spyOn(proto, 'export').mockImplementation(() => { throw new Error('config\u202E unreadable'); });
    try {
      // After the handshake, and the target did not end its session: wait for it.
      expect(await stopOf()).toMatchObject({ code: 'export_failed', params: { detail: 'config unreadable' }, retry: 'later' });
    } finally { spy.mockRestore(); }
    // This instance's home directory shows as ~, in the UI's detail and in the English message.
    const home = homedir();
    spy = vi.spyOn(proto, 'export').mockImplementation(() => { throw new Error(`cannot open ${home}/.lynox/a.db`); });
    try {
      expect(await stopOf()).toMatchObject({ code: 'export_failed', params: { detail: 'cannot open ~/.lynox/a.db' }, message: expect.stringMatching(/^cannot open ~\/\.lynox\/a\.db\b/) });
    } finally { spy.mockRestore(); }
    // Nothing readable before the handshake: lynox could not read why, and nothing was sent.
    spy = vi.spyOn(proto, 'preview').mockImplementation(() => { throw 'no error object'; });
    try {
      const unread = await stopOf();
      expect(unread.code).toBe('export_failed');
      expect(unread.params).toEqual({});
    } finally { spy.mockRestore(); }
    // A stop without a code after the handshake: unreadable, and not said to have sent nothing.
    cryptoFault.verify = true;
    try {
      expect(await stopOf()).toMatchObject({ code: 'unknown', params: { nothingSent: false }, retry: 'later', message: 'The migration stopped for a reason lynox could not read. You can start the migration again in 30 minutes at the latest.' });
    } finally { cryptoFault.verify = false; }
    const saved = process.env['LYNOX_VAULT_KEY'];
    delete process.env['LYNOX_VAULT_KEY'];
    try {
      expect(await stopOf()).toMatchObject({ code: 'vault_key_missing', params: {}, retry: 'none' });
    } finally { process.env['LYNOX_VAULT_KEY'] = saved; }
  });

  it('keeps the target\'s words in quotes, so they cannot pose as lynox\'s own sentence', async () => {
    setShellIsolationForTest(sidecar);
    const message = async (): Promise<string | undefined> => ((await exportTo()).get('error') as { message: string } | undefined)?.message;
    const AGAIN = 'You can start the migration again in 30 minutes at the latest.';
    const NOW = 'You can start the migration again now.';
    // Words carrying a quote and lynox's own sentences, in both forms.
    const posing = `Say "ok". ${AGAIN} ${NOW}`;
    const quoted = '"Say \\"ok\\". You can start the migration again in 30 minutes at the latest. You can start the migration again now."';
    // Refused manifest, session ended: the words stand alone, untouched inside their quotes.
    target.manifestError = posing;
    target.abort = 'real';
    expect(await message()).toBe(`The target instance refused the migration. It says: ${quoted}.`);
    // Not confirmed: lynox's own 30 minutes follow the words, once.
    target.abort = { status: 200, body: { aborted: false } };
    expect(await message()).toBe(`The target instance refused the migration. It says: ${quoted}. ${AGAIN}`);
    // The target busy, session ended: lynox's sentence becomes "now", the quoted copy stays as it was.
    target.abort = 'real';
    target.manifestStatus = 503;
    expect(await message()).toBe(`The target instance refused the migration. It says: ${quoted}. ${NOW}`);
    target.manifestError = undefined;
    target.manifestStatus = undefined;
    // After the manifest no session can be ended: the target's "now" does not replace lynox's 30 minutes.
    target.chunkError = { at: 0, error: posing };
    expect(await message()).toBe(`The target instance refused part 1 of 5 of the data. It says: ${quoted}. ${AGAIN}`);
    target.chunkError = undefined;
  });

  it('shows the destination\'s words without control or bidi characters', async () => {
    setShellIsolationForTest(sidecar);
    target.manifestError = 'refused\u202E gnp.exe\nnext\u2066line\u0007';
    expect(((await exportTo()).get('error') as { message: string }).message).toBe('The target instance refused the migration. It says: "refused gnp.exe nextline". You can start the migration again in 30 minutes at the latest.');
    target.manifestError = undefined;
    target.manifestRaw = 'bad\r\ngateway\u202D';
    expect(((await exportTo()).get('error') as { message: string }).message).toBe('The target instance refused the migration. It says: "bad  gateway". You can start the migration again in 30 minutes at the latest.');
  });

  it('says which part of the data the destination refused, counted from 1 out of all parts, and that it could not restore', async () => {
    setShellIsolationForTest(sidecar);
    target.chunkError = { at: 0, error: 'chunk refused' };
    expect(((await exportTo()).get('error') as { message: string }).message).toBe('The target instance refused part 1 of 5 of the data. It says: "chunk refused". You can start the migration again in 30 minutes at the latest.');
    target.chunkError = { at: 2, error: 'chunk refused' };
    expect(((await exportTo()).get('error') as { message: string }).message).toBe('The target instance refused part 3 of 5 of the data. It says: "chunk refused". You can start the migration again in 30 minutes at the latest.');
    target.chunkError = undefined;
    target.restoreError = 'restore refused';
    expect(((await exportTo()).get('error') as { message: string }).message).toBe('The target instance could not restore the data. It says: "restore refused". Check on the target instance whether your data arrived before you migrate again.');
    // Words that would grow in quotes (lone surrogates) and carry lynox's own sentence: they are
    // dropped, so lynox's closing sentence still ends the message and no retry is offered.
    target.restoreError = `Check on the target instance. ${'\ud800'.repeat(600)}`;
    expect(((await exportTo()).get('error') as { message: string }).message).toBe('The target instance could not restore the data. It says: "Check on the target instance.". Check on the target instance whether your data arrived before you migrate again.');
    target.chunkError = { at: 0, error: `support@lynox.ai ${'\ud800'.repeat(600)}` };
    target.restoreError = undefined;
    expect(((await exportTo()).get('error') as { message: string }).message).toBe('The target instance refused part 1 of 5 of the data. It says: "support@lynox.ai". You can start the migration again in 30 minutes at the latest.');
    target.chunkError = undefined;
    // A refusal before the restore started (here: a missing chunk, 400) keeps the retry sentence.
    target.restoreError = undefined;
    target.restoreStatus = { status: 400, error: 'Cannot restore — not all chunks received.' };
    expect(((await exportTo()).get('error') as { message: string }).message).toBe('The target instance could not restore the data. It says: "Cannot restore — not all chunks received.". You can start the migration again in 30 minutes at the latest.');
  });

  it('zeroizes the transfer key when the handshake completion fails', async () => {
    setShellIsolationForTest(sidecar);
    target.failCompletion = true;
    const events = await exportTo();
    expect((events.get('error') as { message: string }).message).toMatch(/lynox could not finish setting up the connection to the target instance/);
    expect(derivedKeys).toHaveLength(1);
    expect(derivedKeys[0]!.every(b => b === 0)).toBe(true);
  });

  it('zeroizes the transfer key when the export refuses', async () => {
    const { MigrationExporter } = await import('../core/migration-export.js');
    let key: Buffer | undefined;
    const spy = vi.spyOn(MigrationExporter.prototype, 'export').mockImplementation((transferKey: Buffer) => {
      key = transferKey;
      expect(transferKey.some(b => b !== 0)).toBe(true);
      throw new Error('This instance\'s data does not fit one migration');
    });
    try {
      const events = await exportTo();
      expect((events.get('error') as { message: string }).message).toMatch(/does not fit one migration/);
      expect(key).toBeDefined();
      expect(key!.every(b => b === 0)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  describe('the stream to the browser', () => {
    /** Waits until `holds` is true, up to five seconds; says whether it came. The test asserts on it. */
    const until = async (holds: () => boolean): Promise<boolean> => {
      for (let waited = 0; !holds(); waited += 10) {
        if (waited > 5_000) return false;
        await new Promise((r) => setTimeout(r, 10));
      }
      return true;
    };
    /** The stops the route logged. */
    const stopsIn = (said: string[]): string[] => said.filter(l => l.includes('migration: stopped ('));
    /**
     * Stopped once, as a cancel and nothing else (no error event, no request that failed after it):
     * the exact line, before or after the target took the manifest.
     */
    const ONE_CANCEL = ['[lynox:http] migration: stopped (cancelled)\n'];
    const ONE_CANCEL_AFTER_MANIFEST = ['[lynox:http] migration: stopped (cancelled, after the target took the manifest)\n'];
    const count = (step: string): number => target.steps.filter(s => s === step).length;

    /**
     * Starts the export and cancels it as the browser does, by closing the stream, once `when`
     * holds; `then` runs right after. Resolves once the route has stopped (or after five seconds)
     * with what the test asserts: the start's status, whether `when` came before the cancel, the
     * stops the route logged and all it logged.
     */
    async function cancelWhen(when: () => boolean, then: () => Promise<void> = async () => undefined): Promise<{ status: number; reached: boolean; stops: string[]; said: string[] }> {
      target.importer = new MigrationImporter({ lynoxDir: dst, vaultKey: 'a-dst-vault-key-for-the-route-test' });
      const said: string[] = [];
      const log = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { said.push(String(chunk)); return true; });
      const cancel = new AbortController();
      try {
        const res = await fetch(`${baseUrl}/api/migration/export`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetUrl: 'https://target.example', migrationToken: TOKEN }),
          signal: cancel.signal,
        });
        const reading = res.text().catch(() => undefined);
        const reached = await until(when);
        cancel.abort();
        await then();
        await reading;
        await until(() => stopsIn(said).length > 0);
        return { status: res.status, reached, stops: stopsIn(said), said };
      } finally {
        log.mockRestore();
      }
    }

    it('while the parts go out: no further part and no restore request, and the target keeps what it took until its session expires', { timeout: 30_000 }, async () => {
      setShellIsolationForTest(sidecar);
      target.abort = 'real';
      // Each part answered after 300 ms: the cancel comes once the first is answered.
      target.lagMs = 300;
      const run = await cancelWhen(() => target.partsAnswered >= 1);
      expect(run.status).toBe(200);
      expect(run.reached, 'the moment to cancel').toBe(true);
      expect(run.stops, JSON.stringify(run.said)).toEqual(ONE_CANCEL_AFTER_MANIFEST);
      expect(target.manifest?.chunks.length).toBe(5);
      // The first part was answered when the cancel came; the second may already be on its way (it
      // is not called back), and none goes after it.
      expect(count('chunk')).toBeGreaterThanOrEqual(1);
      expect(count('chunk')).toBeLessThanOrEqual(2);
      expect(count('restore')).toBe(0);
      // Once the target has the manifest the source does not end its session: it ends at its expiry.
      expect(target.abortCalls).toEqual([]);
      expect(target.importer!.isActive).toBe(true);
    });

    it('while the last part is answered: no restore request', { timeout: 30_000 }, async () => {
      setShellIsolationForTest(sidecar);
      target.lastPartBodyLagMs = 600;
      const run = await cancelWhen(() => target.manifest !== null && count('chunk') === target.manifest.chunks.length);
      expect(run.status).toBe(200);
      expect(run.reached, 'the moment to cancel').toBe(true);
      expect(run.stops, JSON.stringify(run.said)).toEqual(ONE_CANCEL_AFTER_MANIFEST);
      expect(count('chunk')).toBe(5);
      expect(count('restore')).toBe(0);
    });

    it('before the manifest: no data goes, and the target is asked to end its session', { timeout: 30_000 }, async () => {
      setShellIsolationForTest(sidecar);
      target.abort = 'real';
      let answer = (): void => undefined;
      target.holdCompletion = new Promise<void>((r) => { answer = r; });
      // Cancelled while the target sets up the connection; it answers at once, and the export runs
      // before the manifest without a turn of the event loop of its own.
      const run = await cancelWhen(() => target.steps.includes('completion'), async () => { answer(); });
      expect(run.status).toBe(200);
      expect(run.reached, 'the moment to cancel').toBe(true);
      expect(run.stops, JSON.stringify(run.said)).toEqual(ONE_CANCEL);
      expect(count('manifest')).toBe(0);
      expect(count('chunk')).toBe(0);
      expect(target.abortCalls).toHaveLength(1);
      expect(target.importer!.isActive).toBe(false);
    });

    it('during the export: the manifest does not go, and the target is asked to end its session', { timeout: 30_000 }, async () => {
      setShellIsolationForTest(sidecar);
      target.abort = 'real';
      target.importer = new MigrationImporter({ lynoxDir: dst, vaultKey: 'a-dst-vault-key-for-the-route-test' });
      const { MigrationExporter } = await import('../core/migration-export.js');
      const { connect } = await import('node:net');
      // A plain socket, closed from inside the export: the closed connection reaches this instance
      // while the export, which never gives the event loop a turn, is still running.
      const payload = JSON.stringify({ targetUrl: 'https://target.example', migrationToken: TOKEN });
      const socket = connect(Number(new URL(baseUrl).port), '127.0.0.1');
      socket.on('error', () => undefined);
      const real = MigrationExporter.prototype.export;
      const packing = vi.spyOn(MigrationExporter.prototype, 'export').mockImplementation(function (this: InstanceType<typeof MigrationExporter>, ...args: Parameters<typeof real>) {
        socket.destroy();
        return real.apply(this, args);
      });
      const said: string[] = [];
      const log = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { said.push(String(chunk)); return true; });
      try {
        socket.write(`POST /api/migration/export HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${SECRET}\r\nContent-Type: application/json\r\nContent-Length: ${String(Buffer.byteLength(payload))}\r\n\r\n${payload}`);
        await until(() => stopsIn(said).length > 0);
        expect(packing).toHaveBeenCalledTimes(1);
        expect(stopsIn(said), JSON.stringify(said)).toEqual(ONE_CANCEL);
        expect(count('manifest')).toBe(0);
        expect(target.abortCalls).toHaveLength(1);
        expect(target.importer.isActive).toBe(false);
      } finally {
        log.mockRestore();
        packing.mockRestore();
        socket.destroy();
      }
    });

    it('a part on its way when the stream closes, refused after it: stopped as a cancel, named by the refusal, and no further part', { timeout: 30_000 }, async () => {
      setShellIsolationForTest(sidecar);
      target.abort = 'real';
      // The first part is answered after 300 ms, with a refusal: the cancel comes while it waits.
      target.lagMs = 300;
      target.chunkError = { at: 0, error: 'chunk refused' };
      const run = await cancelWhen(() => count('chunk') >= 1);
      expect(run.status).toBe(200);
      expect(run.reached, 'the moment to cancel').toBe(true);
      expect(run.stops, JSON.stringify(run.said)).toEqual(['[lynox:http] migration: stopped (cancelled, after the target took the manifest, then chunk_refused)\n']);
      expect(count('chunk')).toBe(1);
      expect(count('restore')).toBe(0);
    });

    it('a reset connection while the parts go out: stopped as a cancel, no further part and no restore request', { timeout: 30_000 }, async () => {
      setShellIsolationForTest(sidecar);
      target.abort = 'real';
      target.lagMs = 300;
      target.importer = new MigrationImporter({ lynoxDir: dst, vaultKey: 'a-dst-vault-key-for-the-route-test' });
      const { connect } = await import('node:net');
      // A reset ends the connection without an end: the route learns it from the destroyed socket.
      const payload = JSON.stringify({ targetUrl: 'https://target.example', migrationToken: TOKEN });
      const socket = connect(Number(new URL(baseUrl).port), '127.0.0.1');
      socket.on('error', () => undefined);
      const said: string[] = [];
      const log = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { said.push(String(chunk)); return true; });
      try {
        socket.write(`POST /api/migration/export HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${SECRET}\r\nContent-Type: application/json\r\nContent-Length: ${String(Buffer.byteLength(payload))}\r\n\r\n${payload}`);
        const reached = await until(() => target.partsAnswered >= 1);
        socket.resetAndDestroy();
        await until(() => stopsIn(said).length > 0);
        expect(reached, 'the moment to cancel').toBe(true);
        expect(stopsIn(said), JSON.stringify(said)).toEqual(ONE_CANCEL_AFTER_MANIFEST);
        expect(target.manifest?.chunks.length).toBe(5);
        expect(count('chunk')).toBeGreaterThanOrEqual(1);
        expect(count('chunk')).toBeLessThanOrEqual(2);
        expect(count('restore')).toBe(0);
      } finally {
        log.mockRestore();
        socket.destroy();
      }
    });

    it('heard before the export: the data is not even packed', { timeout: 30_000 }, async () => {
      setShellIsolationForTest(sidecar);
      target.abort = 'real';
      let answer = (): void => undefined;
      target.holdCompletion = new Promise<void>((r) => { answer = r; });
      const { MigrationExporter } = await import('../core/migration-export.js');
      const packed = vi.spyOn(MigrationExporter.prototype, 'export');
      try {
        // The closed connection has reached this instance before the target answers.
        const run = await cancelWhen(() => target.steps.includes('completion'), async () => {
          await new Promise((r) => setTimeout(r, 50));
          answer();
        });
        expect(run.status).toBe(200);
        expect(run.reached, 'the moment to cancel').toBe(true);
        expect(run.stops, JSON.stringify(run.said)).toEqual(ONE_CANCEL);
        expect(packed).not.toHaveBeenCalled();
        expect(count('manifest')).toBe(0);
      } finally {
        packed.mockRestore();
      }
    });

    it('before the stream opened: nothing goes to the target', { timeout: 30_000 }, async () => {
      setShellIsolationForTest(sidecar);
      const guard = await import('../core/network-guard.js');
      let pass: (() => void) | undefined;
      vi.mocked(guard.assertPublicUrl).mockImplementationOnce(() => new Promise<void>((r) => { pass = r; }));
      target.importer = new MigrationImporter({ lynoxDir: dst, vaultKey: 'a-dst-vault-key-for-the-route-test' });
      const said: string[] = [];
      const log = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { said.push(String(chunk)); return true; });
      const cancel = new AbortController();
      try {
        const started = fetch(`${baseUrl}/api/migration/export`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetUrl: 'https://target.example', migrationToken: TOKEN }),
          signal: cancel.signal,
        }).catch(() => undefined);
        // Cancelled while the route still checks the address, before it answers with the stream.
        expect(await until(() => pass !== undefined), 'the address check').toBe(true);
        cancel.abort();
        await started;
        // The connection is closed before the check passes, so before the route listens for it.
        await new Promise((r) => setTimeout(r, 50));
        pass!();
        await until(() => stopsIn(said).length > 0);
        expect(stopsIn(said), JSON.stringify(said)).toEqual(ONE_CANCEL);
        expect(target.steps).toEqual([]);
      } finally {
        log.mockRestore();
      }
    });

    it('keeps a quiet stream open with a comment line every 15 s, and writes none once the export has ended', { timeout: 30_000 }, async () => {
      setShellIsolationForTest(sidecar);
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        let answer = (): void => undefined;
        target.holdCompletion = new Promise<void>((r) => { answer = r; });
        target.importer = new MigrationImporter({ lynoxDir: dst, vaultKey: 'a-dst-vault-key-for-the-route-test' });
        const res = await fetch(`${baseUrl}/api/migration/export`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetUrl: 'https://target.example', migrationToken: TOKEN }),
        });
        const body = res.text();
        expect(await until(() => target.steps.includes('completion')), 'the handshake completion').toBe(true);
        // Quiet while the target sets up the connection: one comment line after 15 s, none before.
        expect(vi.getTimerCount()).toBe(1);
        const { ServerResponse } = await import('node:http');
        const writes = vi.spyOn(ServerResponse.prototype, 'write');
        const kept = (): number => writes.mock.calls.filter(([chunk]) => chunk === ': keep-alive\n\n').length;
        try {
          vi.advanceTimersByTime(14_999);
          expect(kept()).toBe(0);
          vi.advanceTimersByTime(1);
          expect(kept()).toBe(1);
        } finally {
          writes.mockRestore();
        }
        answer();
        const text = await body;
        expect(text.split(': keep-alive').length - 1).toBe(1);
        expect(text).toContain('event: done');
        // Ended: nothing is left to write to the stream.
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('control: the same export without a cancel sends every part and asks for the restore', { timeout: 30_000 }, async () => {
      setShellIsolationForTest(sidecar);
      target.lastPartBodyLagMs = 600;
      const events = await exportTo();
      expect(events.get('done')).toBeDefined();
      expect(count('chunk')).toBe(5);
      expect(count('restore')).toBe(1);
    });
  });
});
