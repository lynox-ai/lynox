import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';

/**
 * A REAL boot with engine.db (as in `engine-less-profile-writes.test.ts`): the settings page's
 * delete takes the address the deleted profile alone sent a vault name to from that name's binding,
 * through the store the engine wired at boot, so a later profile on the old host is asked again.
 */

const SECRET = 'binding-narrows-test-secret-value';
const PROFILE = (id: string): Record<string, unknown> => ({
  id, name: id, base_url: 'https://reports.example/v1', description: 'Reports.',
  custom_endpoint_ack: { accepted: true, hosts: ['reports.example'], accepted_at: '2026-12-01T00:00:00.000Z' },
  auth: { type: 'bearer', vault_keys: ['REPORT_KEY'] },
});

let booted: { api: LynoxHTTPApi; dir: string } | null = null;

afterEach(async () => {
  if (booted !== null) {
    const { api, dir } = booted;
    booted = null;
    await api.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  reloadConfig();
});

async function boot(...ids: string[]): Promise<{ base: string; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-binding-narrows-'));
  mkdirSync(join(dir, 'apis'));
  for (const id of ids) writeFileSync(join(dir, 'apis', `${id}.json`), JSON.stringify(PROFILE(id), null, 2));
  vi.stubEnv('LYNOX_DATA_DIR', dir);
  vi.stubEnv('LYNOX_HTTP_SECRET', SECRET);
  vi.stubEnv('LYNOX_ALLOW_PLAIN_HTTP', 'true');
  vi.stubEnv('ORIGIN', 'http://127.0.0.1');
  if (process.env['LYNOX_MANAGED_INSTANCE_ID'] === undefined) vi.stubEnv('LYNOX_MANAGED_INSTANCE_ID', '');
  reloadConfig();
  const api = new LynoxHTTPApi();
  booted = { api, dir };
  await api.init();
  await api.start(0);
  const port = api.boundPort;
  if (port === undefined) throw new Error('server is not bound after start()');
  return { base: `http://127.0.0.1:${String(port)}`, dir };
}

async function ownerCookie(): Promise<string> {
  const { loginSession } = await import('../../packages/web-ui/src/lib/server/auth.js');
  const owner = loginSession(SECRET, null)?.token;
  if (owner === undefined) throw new Error('fixture: no cookie');
  return `lynox_session=${owner}`;
}

function boundOf(dir: string, name: string): unknown {
  const db = new Database(join(dir, 'engine.db'), { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare('SELECT endpoints FROM vault_name_bindings WHERE name = ?').get(name) as { endpoints: string } | undefined;
    return row === undefined ? null : JSON.parse(row.endpoints);
  } finally {
    db.close();
  }
}

describe('the settings delete narrows a vault name\'s binding', { timeout: 60_000 }, () => {
  it('a profile deleted from the settings page takes the address it alone held', async () => {
    const { base, dir } = await boot('reports');
    expect(boundOf(dir, 'REPORT_KEY')).toEqual(['https://reports.example']);
    const res = await fetch(`${base}/api/api-profiles/reports`, { method: 'DELETE', headers: { cookie: await ownerCookie() } });
    expect(res.status).toBe(200);
    expect(boundOf(dir, 'REPORT_KEY')).toEqual(['https://erased.invalid:443']);
  });

  it('a start narrows an address an earlier change left bound, as on an instance updated to this', async () => {
    const first = await boot('reports');
    await booted!.api.shutdown();
    booted = null;
    const db = new Database(join(first.dir, 'engine.db'));
    db.prepare('UPDATE vault_name_bindings SET endpoints = ? WHERE name = ?').run(JSON.stringify(['https://old.example', 'https://reports.example']), 'REPORT_KEY');
    db.close();
    reloadConfig();
    const api = new LynoxHTTPApi();
    booted = { api, dir: first.dir };
    await api.init();
    expect(boundOf(first.dir, 'REPORT_KEY')).toEqual(['https://reports.example']);
  });

  it('control: an address another profile still sends the name to stays', async () => {
    const { base, dir } = await boot('reports', 'twin');
    expect(boundOf(dir, 'REPORT_KEY')).toEqual(['https://reports.example']);
    const res = await fetch(`${base}/api/api-profiles/twin`, { method: 'DELETE', headers: { cookie: await ownerCookie() } });
    expect(res.status).toBe(200);
    expect(boundOf(dir, 'REPORT_KEY')).toEqual(['https://reports.example']);
  });
});
