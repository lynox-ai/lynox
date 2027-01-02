import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { EXPORT_STAGING_DIR } from '../core/workspace-export.js';
import { acquireSlot, readSlot } from '../core/export-slot.js';
import { resetShellIsolationForTest, setShellIsolationForTest, type ShellIsolation } from '../core/shell-isolation.js';

/**
 * The workspace files of the Art. 15 / Art. 20 export, on a real engine: the JSON export names
 * them, `GET /api/export/workspace` streams them as a tar, and the staged copy never outlives the
 * request — not a completed one, not an aborted one, not a crashed one (the boot sweep).
 */
describe('workspace files in the export (real engine)', () => {
  // Built at RUNTIME: a key-shaped literal in a fixture is what the commit-time secret scan looks for.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  let api: LynoxHTTPApi;
  let baseUrl: string;
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE'];
  const staging = (): string => join(dir, EXPORT_STAGING_DIR);
  const get = (path: string, init: RequestInit = {}): Promise<Response> =>
    fetch(`${baseUrl}${path}`, { ...init, headers: { Authorization: `Bearer ${SECRET}` } });
  const LEFTOVER = 'workspace-crashed';
  /** The handler removes its staged copy once the stream has ended on ITS side, which can be a
   *  moment after the client holds the last byte. */
  const stagingEmptied = async (): Promise<string[]> => {
    const deadline = Date.now() + 10_000;
    while (readdirSync(staging()).length > 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
    return readdirSync(staging());
  };
  /** A whole export, body read to the end: an unread body holds the export slot. */
  const fullExport = async (): Promise<number> => {
    const res = await get('/api/export/workspace');
    await res.arrayBuffer();
    await stagingEmptied();
    return res.status;
  };

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-export-ws-'));
    // What a process that died mid-export leaves behind; the boot sweep must remove it.
    mkdirSync(join(dir, EXPORT_STAGING_DIR, LEFTOVER), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, EXPORT_STAGING_DIR, LEFTOVER, 'workspace.tar'), 'half an archive');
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

  it('the boot sweep removed the staged copy a crashed export left behind', () => {
    expect(existsSync(join(staging(), LEFTOVER))).toBe(false);
  });

  it('streams the workspace as a tar GNU tar reads, names it in the JSON export, and leaves no staged copy', async () => {
    mkdirSync(join(dir, 'workspace', 'out'), { recursive: true });
    writeFileSync(join(dir, 'workspace', 'out', 'report.md'), '# Quarterly');

    const json = await (await get('/api/export')).json() as { workspace: { files: Array<{ path: string; size: number }> }; workspace_archive: string };
    expect(json.workspace.files).toEqual([{ path: 'out/report.md', size: 11 }]);
    expect(json.workspace_archive).toBe('/api/export/workspace');

    const res = await get('/api/export/workspace');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/x-tar');
    expect(res.headers.get('x-lynox-workspace-files')).toBe('1');
    expect(res.headers.get('x-lynox-workspace-incomplete')).toBe('false');
    const tar = Buffer.from(await res.arrayBuffer());
    const tarPath = join(dir, 'got.tar');
    writeFileSync(tarPath, tar);
    expect(execFileSync('tar', ['-xOf', tarPath, 'workspace/out/report.md']).toString()).toBe('# Quarterly');
    const manifest = JSON.parse(execFileSync('tar', ['-xOf', tarPath, 'workspace-manifest.json']).toString()) as { files: Array<{ sha256: string }> };
    expect(manifest.files[0]!.sha256).toBe(createHash('sha256').update('# Quarterly').digest('hex'));
    expect(await stagingEmptied()).toEqual([]);
  });

  it('refuses a request without the admin bearer', async () => {
    expect((await fetch(`${baseUrl}/api/export/workspace`)).status).toBe(401);
  });

  it('answers 409 while another export holds the slot (the export command, another process), and serves again once it is over', async () => {
    const taken = acquireSlot(dir, 'export', 'command');
    if (!taken.ok) throw new Error('fixture: slot held');
    try {
      const res = await get('/api/export/workspace');
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe('export_in_progress');
    } finally {
      taken.slot.release();
    }
    expect(await fullExport()).toBe(200);
  });

  it('answers 409 while an erasure runs', async () => {
    const flag = api as unknown as { erasureInProgress: boolean };
    flag.erasureInProgress = true;
    try {
      const res = await get('/api/export/workspace');
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe('erasure_in_progress');
    } finally {
      flag.erasureInProgress = false;
    }
  });

  it('still streams the workspace while a store connection\'s erasure has not finished: the erasure takes nothing from it', async () => {
    const engineDb = (api as unknown as { engine: { getEngineDb(): { getDb(): import('better-sqlite3').Database } | null } }).engine.getEngineDb();
    if (engineDb === null) throw new Error('fixture: no engine.db');
    engineDb.getDb().prepare("INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline) VALUES ('e-shop-x', 'api', 'shop-x', 'owner_remove', 'marked', 0, 'running', 'now', 'later')").run();
    try {
      expect(await fullExport()).toBe(200);
    } finally {
      engineDb.getDb().prepare("DELETE FROM containment_erasures WHERE id = 'e-shop-x'").run();
    }
  });

  it('keeps its slot live by a heartbeat while it streams, so a download slower than the slot\'s TTL still holds the erasures off', async () => {
    const api2 = api as unknown as { exportSlotHeartbeatMs: number };
    const saved = api2.exportSlotHeartbeatMs;
    api2.exportSlotHeartbeatMs = 20;
    const ac = new AbortController();
    // Large enough that the unread download cannot finish into the socket buffers: it stays open
    // while the test watches the heartbeat.
    const big = join(dir, 'workspace', 'big.bin');
    writeFileSync(big, randomBytes(48 * 1024 * 1024));
    try {
      const res = await fetch(`${baseUrl}/api/export/workspace`, { headers: { Authorization: `Bearer ${SECRET}` }, signal: ac.signal });
      expect(res.status).toBe(200);
      const first = readSlot(dir);
      expect(first?.kind).toBe('export');
      await new Promise(r => setTimeout(r, 150));
      const later = readSlot(dir);
      expect(later?.job).toBe(first?.job);
      expect(later!.at).toBeGreaterThan(first!.at);
      ac.abort();
      await res.body?.cancel().catch(() => {});
    } finally {
      api2.exportSlotHeartbeatMs = saved;
      rmSync(big, { force: true });
    }
    await stagingEmptied();
    const deadline = Date.now() + 5000;
    while (readSlot(dir) !== null && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
    expect(readSlot(dir)).toBeNull();
  });

  it('refuses an erasure while an export holds the slot (the export command, another process), and erases nothing', async () => {
    const taken = acquireSlot(dir, 'export', 'command');
    if (!taken.ok) throw new Error('fixture: slot held');
    try {
      const res = await fetch(`${baseUrl}/api/data`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: 'DELETE_ALL_DATA' }),
      });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe('workspace_export_running');
    } finally {
      taken.slot.release();
    }
    expect(existsSync(join(dir, 'workspace', 'out', 'report.md'))).toBe(true);
  });

  it('cuts a download the client stopped reading, and frees the slot', async () => {
    const api_ = api as unknown as { workspaceExportIdleMs: number };
    api_.workspaceExportIdleMs = 300;
    try {
      writeFileSync(join(dir, 'workspace', 'stall.bin'), randomBytes(16 * 1024 * 1024));
      const res = await get('/api/export/workspace');
      expect(res.status).toBe(200);
      // Never read: the socket buffers fill and the server waits on the client.
      expect(await stagingEmptied()).toEqual([]);
      await res.body?.cancel().catch(() => { /* cut by the server */ });
    } finally {
      api_.workspaceExportIdleMs = 120_000;
      rmSync(join(dir, 'workspace', 'stall.bin'), { force: true });
    }
    expect(await fullExport()).toBe(200);
  });

  it('removes the staged copy when the client leaves mid-download', async () => {
    // Large enough that the body is still streaming when the client aborts.
    writeFileSync(join(dir, 'workspace', 'big.bin'), randomBytes(8 * 1024 * 1024));
    const ctrl = new AbortController();
    const res = await fetch(`${baseUrl}/api/export/workspace`, { headers: { Authorization: `Bearer ${SECRET}` }, signal: ctrl.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    await reader.read();
    ctrl.abort();
    await reader.cancel().catch(() => { /* aborted */ });
    expect(await stagingEmptied()).toEqual([]);
    // The flag is released too: the next export is served.
    expect(await fullExport()).toBe(200);
  });

  // PRD shell-sidecar-activation D7, walkers 5 and 6, through the routes. The tier stays unset
  // (beforeAll), so nothing here is left out because of a tier.
  it('in sidecar mode leaves the workspace out of both routes, names the control plane, and names no archive route', async () => {
    mkdirSync(join(dir, 'workspace'), { recursive: true });
    writeFileSync(join(dir, 'workspace', 'sidecar-probe.md'), 'NOT-FOR-THE-ENGINE');
    setShellIsolationForTest({ kind: 'sidecar', socket: '/run/lynox/shell.sock', root: {} } as unknown as ShellIsolation);
    try {
      const json = await (await get('/api/export')).json() as Record<string, unknown> & { workspace: { files: unknown[]; omitted?: unknown } };
      expect(json.workspace.omitted).toEqual({ reason: 'sidecar', source: 'control-plane' });
      expect(json.workspace.files).toEqual([]);
      expect('workspace_archive' in json).toBe(false);

      const res = await get('/api/export/workspace');
      expect(res.status).toBe(200);
      expect(res.headers.get('x-lynox-workspace-omitted')).toBe('control-plane');
      expect(res.headers.get('x-lynox-workspace-files')).toBe('0');
      const tar = Buffer.from(await res.arrayBuffer());
      expect(tar.includes('NOT-FOR-THE-ENGINE')).toBe(false);
      await stagingEmptied();
    } finally {
      resetShellIsolationForTest();
    }
    // Control: back in local mode the same file is listed, the archive route is named, no omission header.
    const json = await (await get('/api/export')).json() as { workspace: { files: Array<{ path: string }> }; workspace_archive?: string };
    expect(json.workspace.files.map(f => f.path)).toContain('sidecar-probe.md');
    expect(json.workspace_archive).toBe('/api/export/workspace');
    const res = await get('/api/export/workspace');
    expect(res.headers.get('x-lynox-workspace-omitted')).toBeNull();
    await res.arrayBuffer();
    await stagingEmptied();
    rmSync(join(dir, 'workspace', 'sidecar-probe.md'), { force: true });
  });
});
