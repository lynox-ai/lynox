import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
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

  afterEach(async () => {
    for (const e of engines) { try { await e.shutdown(); } catch { /* best effort */ } }
    engines.length = 0;
    if (prevDataDir === undefined) delete process.env['LYNOX_DATA_DIR'];
    else process.env['LYNOX_DATA_DIR'] = prevDataDir;
    delete process.env['LYNOX_FEATURE_BULK_RETENTION'];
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
