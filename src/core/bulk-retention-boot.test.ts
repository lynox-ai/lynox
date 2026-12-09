import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Engine } from './engine.js';
import { EngineDb } from './engine-db.js';
import { BulkLedger, BULK_PURGED_TARGET_KEY } from './bulk-ledger.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { reloadConfig } from './config.js';
import type { LynoxConfig } from '../types/index.js';

/**
 * The BOOT-WIRING proof for emptying idle bulk runs: the engine's bulk sweep empties a family
 * idle for more than 90 days only while `LYNOX_FEATURE_BULK_RETENTION` is on. Off — the
 * default — a boot leaves every run as it was.
 */
describe('Engine boot — emptying idle bulk runs', () => {
  const dirs: string[] = [];
  const engines: Engine[] = [];
  let prevDataDir: string | undefined;
  const savedEnv = new Map<string, string | undefined>();

  afterEach(async () => {
    for (const e of engines) { try { await e.shutdown(); } catch { /* best effort */ } }
    engines.length = 0;
    if (prevDataDir === undefined) delete process.env['LYNOX_DATA_DIR'];
    else process.env['LYNOX_DATA_DIR'] = prevDataDir;
    delete process.env['LYNOX_FEATURE_BULK_RETENTION'];
    for (const [k, v] of savedEnv) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    savedEnv.clear();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
    reloadConfig();
  });

  /** A data directory with one written run whose every time lies 100 days back. */
  function seeded(): { dir: string; id: string } {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-bulk-retention-boot-'));
    dirs.push(dir);
    const seedDb = new EngineDb(join(dir, 'engine.db'));
    const seed = new BulkLedger(seedDb, null);
    const id = seed.recordDryRun({
      createdBy: 't', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem',
      targets: [{ key: 'k0', before: { absent: false, value: 'v0' }, after: 'w0' }],
    }).id;
    const old = new Date(Date.now() - 100 * 86_400_000).toISOString();
    seedDb.getDb().prepare(`UPDATE bulk_runs SET phase = 'done', targets_applied = 1, created_at = ? WHERE id = ?`).run(old, id);
    seedDb.getDb().prepare('UPDATE bulk_targets SET applied_at = ? WHERE run_id = ?').run(old, id);
    seedDb.close();
    return { dir, id };
  }

  async function boot(dir: string): Promise<void> {
    prevDataDir = process.env['LYNOX_DATA_DIR'];
    process.env['LYNOX_DATA_DIR'] = dir;
    reloadConfig();
    const engine = new Engine({} as LynoxConfig);
    engines.push(engine);
    await engine.init();
    await engine.shutdown();
    engines.length = 0;
  }

  function stateOf(dir: string, id: string): { purged: string | null; key: string; before: string | null } {
    const after = new EngineDb(join(dir, 'engine.db'));
    try {
      const run = after.getDb().prepare('SELECT purged_at FROM bulk_runs WHERE id = ?').get(id) as { purged_at: string | null };
      const t = after.getDb().prepare('SELECT target_key, before FROM bulk_targets WHERE run_id = ?').get(id) as { target_key: string; before: string | null };
      return { purged: run.purged_at, key: t.target_key, before: t.before };
    } finally {
      after.close();
    }
  }

  it('leaves an idle run as it was when the switch is off', async () => {
    const { dir, id } = seeded();
    await boot(dir);
    const s = stateOf(dir, id);
    expect(s.purged).toBeNull();
    expect(s.key).toBe('k0');
    expect(s.before).not.toBeNull();
  });

  /** A managed pool tier (the control plane supplies the key): bulk runs follow its flag, which is
   *  not set here, so they are off — by the lynox team unless the owner's config turned them off. */
  function poolTier(): void {
    const set = (k: string, v: string | undefined): void => {
      if (!savedEnv.has(k)) savedEnv.set(k, process.env[k]);
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    };
    set('LYNOX_BILLING_TIER', 'managed');
    set('LYNOX_MANAGED_CONTROL_PLANE_URL', 'http://127.0.0.1:9');
    set('LYNOX_MANAGED_INSTANCE_ID', 'inst-test');
    set('LYNOX_HTTP_SECRET', 'x'.repeat(32));
    set('LYNOX_FEATURE_BULK_RUNS', undefined);
  }

  it('empties nothing and holds the run while the lynox team has bulk runs off', async () => {
    const { dir, id } = seeded();
    process.env['LYNOX_FEATURE_BULK_RETENTION'] = '1';
    poolTier();
    await boot(dir);
    const s = stateOf(dir, id);
    expect(s.purged).toBeNull();
    // A managed boot keeps the key sealed at rest: only that it is not the emptied marker counts.
    expect(s.key).not.toBe(BULK_PURGED_TARGET_KEY);
    expect(s.before).not.toBeNull();
    const after = new EngineDb(join(dir, 'engine.db'));
    try {
      const hold = (after.getDb().prepare('SELECT retention_hold_at FROM bulk_runs WHERE id = ?').get(id) as { retention_hold_at: string | null }).retention_hold_at;
      expect(hold).not.toBeNull();
    } finally {
      after.close();
    }
  });

  it('empties the same run on the same tier when the owner turned bulk runs off', async () => {
    const { dir, id } = seeded();
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ bulk_runs_enabled: false }));
    process.env['LYNOX_FEATURE_BULK_RETENTION'] = '1';
    poolTier();
    await boot(dir);
    const s = stateOf(dir, id);
    expect(s.purged).not.toBeNull();
    expect(s.key).toBe(BULK_PURGED_TARGET_KEY);
  });

  it('empties the same run at boot when the switch is on', async () => {
    const { dir, id } = seeded();
    process.env['LYNOX_FEATURE_BULK_RETENTION'] = '1';
    await boot(dir);
    const s = stateOf(dir, id);
    expect(s.purged).not.toBeNull();
    expect(s.key).toBe(BULK_PURGED_TARGET_KEY);
    expect(s.before).toBeNull();
  });
});
