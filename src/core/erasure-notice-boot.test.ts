/**
 * The boot-wiring proof for the owner's pushes about a store connection's erasure that failed.
 * `erasure-notice.test.ts` proves the words and when they go with the notifier built by hand, and
 * `containment-erasure-finish.test.ts` that a run ending failed calls its listener. What only a
 * real boot shows: that `Engine.init` hands the erasure a listener that reaches the router the
 * engine notifies with, in the configured language, to the owner only; and that the hourly backup
 * check hands its day to the same notifier.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine } from './engine.js';
import { reloadConfig } from './config.js';
import type { NotificationChannel, NotificationMessage } from './notification-router.js';
import type { LynoxConfig } from '../types/config.js';

// The engine's hourly check, recorded: what it hands the sweep as the owner's listener.
const handed: Array<((goesAt: Date) => void) | undefined> = [];
vi.mock('./backup-age-sweep.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./backup-age-sweep.js')>();
  return {
    ...real,
    sweepBackupAge: vi.fn((_m: unknown, _d: string, _l: unknown, onLastGoes?: (goesAt: Date) => void) => {
      handed.push(onLastGoes);
      return Promise.resolve('ok' as const);
    }),
  };
});

describe('a booted engine tells the owner of a store erasure that failed', () => {
  const dirs: string[] = [];
  const engines: Engine[] = [];
  const ENV_KEYS = ['LYNOX_DATA_DIR', 'LYNOX_VAULT_KEY', 'LYNOX_MANAGED_INSTANCE_ID'] as const;
  const saved = new Map<string, string | undefined>();
  function setEnv(key: string, value: string | undefined): void {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }

  afterEach(async () => {
    for (const e of engines) { try { await e.shutdown(); } catch { /* best effort */ } }
    engines.length = 0;
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    saved.clear();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
    handed.length = 0;
    reloadConfig();
  });

  async function boot(language: string): Promise<{ engine: Engine; received: NotificationMessage[] }> {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-erasure-notice-boot-'));
    dirs.push(dir);
    for (const k of ENV_KEYS) setEnv(k, undefined);
    setEnv('LYNOX_DATA_DIR', dir);
    reloadConfig();
    const engine = new Engine({ language } as LynoxConfig);
    engines.push(engine);
    await engine.init();
    const received: NotificationMessage[] = [];
    const channel: NotificationChannel = { name: 'test-recorder', send: async (msg) => { received.push(msg); return 'delivered'; } };
    engine.getNotificationRouter().register(channel);
    return { engine, received };
  }

  it('a run that ends failed reaches the owner\'s devices through the engine\'s router, in the configured language', async () => {
    const { engine, received } = await boot('en');
    const erasure = engine.getToolContext().containmentErasure;
    expect(erasure, 'the boot builds the erasure over engine.db').toBeTruthy();
    // The listener the boot handed the erasure, as a run that just ended failed calls it.
    const inner = erasure as unknown as { deps: { db: import('better-sqlite3').Database; onFailed?: (id: string) => void } };
    expect(inner.deps.onFailed).toBeTypeOf('function');
    // An erasure that ended failed and keeps its mark, as the run leaves it.
    inner.deps.db.prepare(
      "INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, failed_step, marked_at, deadline) VALUES ('e-1', 'api', 'shop-acme', 'owner_remove', 'enumerated', 2, 'failed', 'sinks', 'now', 'later')",
    ).run();
    inner.deps.onFailed!('e-1');
    // One the owner started again since says nothing: the engine asks the erasure before it pushes.
    inner.deps.onFailed!('e-unknown');
    await new Promise((r) => setTimeout(r, 10));
    expect(received.map((m) => [m.audience, m.body])).toEqual([
      ['owner', 'The erasure of store data on this instance failed and has stopped. Ask lynox in the chat to start it again.'],
    ]);
  });

  it('the engine\'s notifier asks this instance, the erasure and the backups before the backup push', async () => {
    const { engine, received } = await boot('de');
    const goes = new Date(Date.now() + 3 * 24 * 60 * 60_000);
    const erasure = engine.getToolContext().containmentErasure!;
    const backups = engine.getBackupManager()!;
    let failed = true;
    vi.spyOn(erasure, 'failedOpen').mockImplementation(() => failed);
    vi.spyOn(backups, 'lastGoesAt').mockImplementation(() => goes);
    const notifier = (engine as unknown as { _erasureNotifier(): { lastBackupGoes(d: Date): void } })._erasureNotifier();
    // Self-hosted: no backup push at all.
    notifier.lastBackupGoes(goes);
    await new Promise((r) => setTimeout(r, 10));
    expect(received).toEqual([]);
    setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst-test');
    failed = false;
    notifier.lastBackupGoes(goes);
    await new Promise((r) => setTimeout(r, 10));
    expect(received, 'no erasure that failed').toEqual([]);
    failed = true;
    notifier.lastBackupGoes(goes);
    await new Promise((r) => setTimeout(r, 10));
    expect(received.map((m) => [m.audience, m.body.slice(0, 13)])).toEqual([['owner', `Am ${goes.toISOString().slice(0, 10)}`]]);
  });

  it('the hourly backup check hands its day to the same notifier', async () => {
    const { engine } = await boot('de');
    const inner = engine as unknown as { _backupAge: unknown; _sweepBackupAge(): Promise<void>; _erasureNotifier(): { lastBackupGoes(d: Date): void } };
    const told: Date[] = [];
    vi.spyOn(inner, '_erasureNotifier').mockReturnValue({ lastBackupGoes: (d: Date) => told.push(d) } as never);
    // A self-hosted boot starts no timer; the round is run as the timer runs it.
    inner._backupAge = { cleanAt: 0, failed: false };
    await inner._sweepBackupAge();
    expect(handed).toHaveLength(1);
    const goes = new Date('2026-02-10T23:00:00Z');
    handed[0]!(goes);
    expect(told).toEqual([goes]);
  });
});
