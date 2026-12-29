import { describe, it, expect, afterEach, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from './engine.js';
import { reloadConfig } from './config.js';
import { _resetVaultKeySource } from './vault-key-source.js';
import { BACKUP_AGE_FIRST_SWEEP_MS, BACKUP_AGE_SWEEP_MS } from './backup-age-sweep.js';
import type { LynoxConfig } from '../types/index.js';

/**
 * The hourly backup age check is wired at engine boot, on an instance the hosting provisioned and
 * nowhere else. `backup-age-sweep.test.ts` calls the check itself and cannot see that.
 */
describe('Engine boot — the hourly backup age check', () => {
  let engine: Engine | undefined;
  let dir = '';

  afterEach(async () => {
    vi.restoreAllMocks();
    try { await engine?.shutdown(); } catch { /* best effort */ }
    engine = undefined;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    _resetVaultKeySource();
    rmSync(dir, { recursive: true, force: true });
    reloadConfig();
  });

  const OLD = '2020-01-01T00000000Z';

  /** Boots over one backup far past the bound, and hands back the hourly timers the boot set. */
  async function boot(tier: string | undefined, delay = BACKUP_AGE_SWEEP_MS, before: (engine: Engine) => void = () => undefined): Promise<Array<() => void>> {
    dir = mkdtempSync(join(tmpdir(), 'lynox-backup-age-boot-'));
    vi.stubEnv('LYNOX_DATA_DIR', dir);
    // A hosted instance does not start without a vault key and a control plane.
    const hosted = tier !== undefined;
    vi.stubEnv('LYNOX_VAULT_KEY', hosted ? randomBytes(32).toString('hex') : undefined);
    vi.stubEnv('LYNOX_VAULT_KEY_SOURCE', hosted ? 'env' : undefined);
    vi.stubEnv('LYNOX_HTTP_SECRET', 'backup-age-boot-secret-value');
    vi.stubEnv('LYNOX_MANAGED_INSTANCE_ID', hosted ? 'inst-1' : undefined);
    vi.stubEnv('LYNOX_MANAGED_CONTROL_PLANE_URL', hosted ? 'https://cp.test' : undefined);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ allowed: true, balance_cents: 100, spend_gate: 'balance' }) }));
    _resetVaultKeySource();
    vi.stubEnv('LYNOX_BILLING_TIER', tier);
    reloadConfig();
    const old = join(dir, 'backups', OLD);
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, 'manifest.json'), JSON.stringify({ version: '1.0.0', created_at: '2020-01-01T00:00:00.000Z', lynox_dir: dir, encrypted: false, files: [], checksum: '' }));
    const set = vi.spyOn(globalThis, delay === BACKUP_AGE_SWEEP_MS ? 'setInterval' : 'setTimeout');
    engine = new Engine({} as LynoxConfig);
    before(engine);
    await engine.init();
    const hourly = set.mock.calls.filter(([, ms]) => ms === delay).map(([fn]) => fn as () => void);
    set.mockRestore();
    return hourly;
  }

  it.each([['hour', BACKUP_AGE_SWEEP_MS], ['first check minutes after a start', BACKUP_AGE_FIRST_SWEEP_MS]])('the %s replaces the last backup past the bound without a restart, and says ok', async (_when, delay) => {
    const hourly = await boot('managed', delay);
    // The start itself leaves the newest, however old it is, and says so.
    expect(existsSync(join(dir, 'backups', OLD))).toBe(true);
    expect(engine!.getBackupRetentionState()).toBe('stalled');
    for (const run of hourly) run();
    await vi.waitFor(() => { expect(existsSync(join(dir, 'backups', OLD))).toBe(false); }, { timeout: 20_000 });
    expect(engine!.getBackupManager()!.listBackups()).toHaveLength(1);
    expect(engine!.getBackupRetentionState()).toBe('ok');
  }, 60_000);

  it('says stalled when there is no backup manager to keep the bound', async () => {
    // A folder setting no path can be made of: the manager's setup throws.
    await boot('managed', BACKUP_AGE_SWEEP_MS, (e) => { (e as unknown as { userConfig: { backup_dir: unknown } }).userConfig.backup_dir = 42; });
    expect(engine!.getBackupManager()).toBeNull();
    expect(engine!.getBackupRetentionState()).toBe('stalled');
  }, 60_000);

  it('says stalled while the fresh backup fails', async () => {
    const hourly = await boot('managed');
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.spyOn(engine!.getBackupManager()!, 'refreshNewest').mockResolvedValue({ status: 'failed', error: 'no room' });
    for (const run of hourly) run();
    await vi.waitFor(() => { expect(engine!.getBackupRetentionState()).toBe('stalled'); });
    expect(existsSync(join(dir, 'backups', OLD))).toBe(true);
  }, 60_000);

  it('is not there on a self-hosted instance: the old backup stays and there is no health word', async () => {
    const hourly = await boot(undefined);
    const refresh = vi.spyOn(engine!.getBackupManager()!, 'refreshNewest');
    for (const run of hourly) run();
    await new Promise((r) => setTimeout(r, 50));
    expect(refresh).not.toHaveBeenCalled();
    expect(existsSync(join(dir, 'backups', OLD))).toBe(true);
    expect(engine!.getBackupRetentionState()).toBeUndefined();
  }, 60_000);
});
