import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServerResponse, type Server } from 'node:http';
import type Anthropic from '@anthropic-ai/sdk';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { EngineDb } from '../core/engine-db.js';
import { RESTORE_INBOX_BOUND_MS, RESTORE_HOOKS_BOUND_MS, RESTORE_SHUTDOWN_BOUND_MS, type LynoxHooks } from '../core/engine.js';
import { TARGET_REQUEST_TIMEOUTS_MS } from '../core/migration-target-reply.js';
import { SHUTDOWN_FLUSH_BUDGET_MS } from '../core/managed-hook.js';
import { MigrationExporter } from '../core/migration-export.js';
import type { MigrationImporter } from '../core/migration-import.js';
import { MailStateDb } from '../integrations/mail/state.js';
import { bootstrapInbox, type InboxRuntime } from '../integrations/inbox/bootstrap.js';
import type { InboxQueuePayload } from '../integrations/inbox/runner.js';
import { BackupManager, RESTORE_REFUSED_FOR_IMPORT } from '../core/backup.js';
import { IMPORT_REFUSED_FOR_RESTORE, RESTORE_LOCK_FILE, RESTORE_LOCK_UNCHECKED, releaseRestoreLock, restoreLockHolder, takeRestoreLock } from '../core/restore-lock.js';
import { generateEphemeralKeypair, serializePublicKey, deserializePublicKey, deriveTransferKey } from '../core/migration-crypto.js';

/**
 * The shutdown a migration restore runs before it replaces the databases. A backlog in the inbox
 * classifier queue would hold it for as long as classifying the backlog takes, and an inbox
 * rebootstrap had no bound at all: the instance answered 503 until someone restarted it. Measured
 * on a real engine boot, through the route.
 */
describe('the shutdown before a migration restore', () => {
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const SRC_KEY = `s-${randomBytes(12).toString('hex')}`;
  let api: LynoxHTTPApi;
  let baseUrl: string;
  let dir: string;
  let src: string;
  let mail: MailStateDb | null = null;
  const saved: Record<string, string | undefined> = {};
  const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE'];

  type EngineInternals = { _inboxRuntime: InboxRuntime | null; _inboxRebootstrapInflight: Promise<void> | null };
  const engine = (): EngineInternals => (api as unknown as { engine: EngineInternals }).engine;

  /** A migration session holding the source's bundle, set up as the handshake/manifest/chunk routes do. */
  async function session(): Promise<MigrationImporter> {
    const importer = await (api as unknown as { _getOrCreateMigrationImporter: () => Promise<MigrationImporter | null> })._getOrCreateMigrationImporter();
    if (importer === null) throw new Error('fixture: no importer');
    const sh = importer.startHandshake('e'.repeat(64));
    const kp = generateEphemeralKeypair();
    const key = deriveTransferKey(kp.privateKey, deserializePublicKey(sh.serverPubKey), Buffer.from(sh.challengeNonce, 'hex'));
    importer.completeHandshake(serializePublicKey(kp.publicKey));
    const { manifest, chunks } = new MigrationExporter({ lynoxDir: src, vaultKey: SRC_KEY }).export(key);
    importer.setManifest(manifest);
    for (const c of chunks) importer.receiveChunk(c);
    return importer;
  }

  /**
   * A real inbox runtime with `jobs` mails in its queue, installed in the running engine. Each
   * classification takes 200 ms: classifying the backlog two at a time takes seconds. `hang`
   * makes it never answer within the test: the running jobs outlast the bound, as a call that
   * does not honour its timeout would.
   */
  async function inboxWithBacklog(jobs: number, classify: 'slow' | 'hang' = 'slow'): Promise<{ runtime: InboxRuntime; classifierCalls: () => number }> {
    mail = new MailStateDb({ path: ':memory:' });
    mail.upsertAccount({
      id: 'acct-1', displayName: 'Me', address: 'me@acme.example', preset: 'custom',
      imap: { host: 'i', port: 993, secure: true }, smtp: { host: 's', port: 465, secure: true },
      authType: 'imap', type: 'personal', isDefault: true,
    });
    const create = vi.fn(async () => {
      await new Promise((r) => { if (classify === 'slow') setTimeout(r, 200); });
      return { content: [{ type: 'text', text: JSON.stringify({ bucket: 'auto_handled', confidence: 0.9, one_line_why_de: 'Newsletter' }) }], usage: { input_tokens: 1, output_tokens: 1 } };
    });
    const runtime = bootstrapInbox({ mailStateDb: mail, anthropicClient: { messages: { create } } as unknown as Anthropic });
    for (let n = 1; n <= jobs; n++) {
      const payload: InboxQueuePayload = {
        accountId: 'acct-1',
        threadKey: `imap:t${String(n)}`,
        classifierInput: { accountAddress: 'me@acme.example', accountDisplayName: 'Me', subject: `S${String(n)}`, fromAddress: 'a@example.com', fromDisplayName: 'A', body: `B${String(n)}` },
        envelope: { fromAddress: 'a@example.com', subject: `S${String(n)}`, messageId: `<m${String(n)}@x>` },
      };
      expect(runtime.queue.enqueue(payload)).toBe(true);
    }
    for (let i = 0; i < 200 && runtime.queue.activeCount < 2; i++) await new Promise((r) => setImmediate(r));
    expect(runtime.queue.activeCount, 'fixture: two jobs running').toBe(2);
    engine()._inboxRuntime = runtime;
    return { runtime, classifierCalls: () => create.mock.calls.length };
  }

  /**
   * Every file under `root` with its inode, size and modification time, the journals of open
   * databases left out. A file the restore renamed over an old one, wrote in place or added shows
   * as a changed entry or a new name.
   */
  function filesIn(root: string): Record<string, string> {
    const out: Record<string, string> = {};
    const walk = (d: string, rel: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        const r = rel === '' ? e.name : `${rel}/${e.name}`;
        if (e.isDirectory()) walk(p, r);
        else if (!/-(wal|shm|journal)$/.test(e.name)) {
          const s = statSync(p);
          out[r] = `${String(s.ino)}:${String(s.size)}:${String(s.mtimeMs)}`;
        }
      }
    };
    walk(root, '');
    return out;
  }

  const versions = (): string[] =>
    (mail!.getConnection().prepare('SELECT classifier_version FROM inbox_items').all() as Array<{ classifier_version: string }>).map((r) => r.classifier_version);

  beforeAll(() => {
    for (const k of ENV) saved[k] = process.env[k];
    src = mkdtempSync(join(tmpdir(), 'lynox-restore-sd-src-'));
    new EngineDb(join(src, 'engine.db'), SRC_KEY).close();
  });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-restore-sd-'));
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
    // The route answers on a managed instance only and reads the tier per request.
    process.env['LYNOX_BILLING_TIER'] = 'starter';
  }, 120_000);

  afterEach(async () => {
    vi.useRealTimers();
    engine()._inboxRebootstrapInflight = null;
    engine()._inboxRuntime = null; // a hung runtime would hold the plain shutdown below
    await api?.shutdown().catch(() => undefined);
    await new Promise<void>((r) => { const s = (api as unknown as { server: Server | null }).server; if (s === null) r(); else s.close(() => r()); });
    try { mail?.close(); } catch { /* closed */ }
    mail = null;
    rmSync(dir, { recursive: true, force: true });
  });

  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(src, { recursive: true, force: true });
    reloadConfig();
  });

  it('a backlog of 100 waiting mails does not hold the restore: they are surfaced unclassified', async () => {
    await session();
    const { classifierCalls } = await inboxWithBacklog(102);
    // How many mails the classifier had been called for when the restore began. The two running
    // jobs finish, and on a busy machine the queue may start more before the request arrives;
    // from the shutdown on, no mail goes to the classifier. Counted at that point, the count holds
    // on any machine.
    const eng = (api as unknown as { engine: { shutdown: (o?: { inboxBacklog?: 'classify' | 'dead-letter' | 'bounded' }) => Promise<void> } }).engine;
    const shutdown = eng.shutdown.bind(eng);
    let callsAtShutdown = -1;
    const spy = vi.spyOn(eng, 'shutdown').mockImplementation(async (o) => { callsAtShutdown = classifierCalls(); await shutdown(o); });

    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      const started = Date.now();
      const res = await fetch(`${baseUrl}/api/migration/restore`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } });
      const tookMs = Date.now() - started;
      expect(res.status).toBe(200);
      // Classifying the backlog two at a time takes over 9 s: at least 93 mails left at the shutdown,
      // 200 ms each, two in parallel.
      // The bound sits below that floor with room for a loaded machine: the short path took 5.2 s
      // once while other suites ran.
      expect(tookMs).toBeLessThan(8_000);
      expect(callsAtShutdown).toBeGreaterThanOrEqual(2);
      expect(callsAtShutdown).toBeLessThan(10);
      expect(classifierCalls()).toBe(callsAtShutdown);
      // Every mail is kept: the ones classified before the restore began, and all others
      // surfaced unclassified.
      const kept = versions();
      expect(kept).toHaveLength(102);
      expect(kept.filter((v) => v === 'restore-drain')).toHaveLength(102 - callsAtShutdown);
      await new Promise((r) => setTimeout(r, 1100));
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      exit.mockRestore();
      spy.mockRestore();
    }
  }, 120_000);

  it('an inbox shutdown that never settles ends the restore after the bound: no restore, a restart, the hooks still run', async () => {
    await inboxWithBacklog(4, 'hang');
    const importer = await session();
    const restore = vi.spyOn(importer, 'restore');
    // A hook that still holds something to send when the bound runs out. The process ends right
    // after the answer, so the hook's shutdown is its last chance: its first shutdown waits until
    // the test lets it finish (the one in afterEach does not).
    let hookShutdowns = 0;
    let finishHook: (() => void) | undefined;
    (api as unknown as { engine: { registerHooks: (h: LynoxHooks) => void } }).engine.registerHooks({
      onShutdown: () => {
        hookShutdowns++;
        return hookShutdowns === 1 ? new Promise<void>((r) => { finishHook = r; }) : Promise.resolve();
      },
    });

    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let res: Response | undefined;
      void fetch(`${baseUrl}/api/migration/restore`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } }).then((r) => { res = r; });
      // Just short of the bound nothing has answered yet.
      for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(RESTORE_INBOX_BOUND_MS - 1_000);
      for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
      expect(res, 'answered before the bound').toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      for (let i = 0; i < 200 && finishHook === undefined; i++) await new Promise((r) => setImmediate(r));
      expect(hookShutdowns, 'the hooks ran when the bound ran out').toBe(1);
      for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
      expect(res, 'answered while a hook was still shutting down').toBeUndefined();
      finishHook!();
      for (let i = 0; i < 200 && res === undefined; i++) await new Promise((r) => setImmediate(r));
      expect(res?.status).toBe(500);
      expect(((await res!.json()) as { error?: string }).error).toMatch(/inbox shutdown did not settle within 60 s/);
      expect(restore).not.toHaveBeenCalled();
      // The engine's stores were never closed: the lock stays held until the exit.
      expect(restoreLockHolder()).toBe('import');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      vi.useRealTimers();
      exit.mockRestore();
      releaseRestoreLock('import');
    }
  }, 120_000);

  it('a shutdown hook that throws before returning its promise: the next hook still runs, and the restore reports the inbox', async () => {
    await inboxWithBacklog(4, 'hang');
    await session();
    let laterRan = 0;
    const eng = (api as unknown as { engine: { registerHooks: (h: LynoxHooks) => void } }).engine;
    eng.registerHooks({ onShutdown: () => { throw new Error('thrown before a promise'); } });
    eng.registerHooks({ onShutdown: async () => { laterRan++; } });

    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let res: Response | undefined;
      void fetch(`${baseUrl}/api/migration/restore`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } }).then((r) => { res = r; });
      for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(RESTORE_INBOX_BOUND_MS);
      for (let i = 0; i < 200 && res === undefined; i++) await new Promise((r) => setImmediate(r));
      expect(laterRan, 'the hook after the throwing one ran').toBe(1);
      expect(res?.status).toBe(500);
      expect(((await res!.json()) as { error?: string }).error).toMatch(/inbox shutdown did not settle within 60 s/);
    } finally {
      vi.useRealTimers();
      exit.mockRestore();
    }
  }, 120_000);

  it('a shutdown hook that never finishes does not hold the restore past its bounds: still an answer and a restart', async () => {
    // Above the managed hook's own budget.
    expect(RESTORE_HOOKS_BOUND_MS).toBeGreaterThan(SHUTDOWN_FLUSH_BUDGET_MS);
    await inboxWithBacklog(4, 'hang');
    await session();
    let hookShutdowns = 0;
    (api as unknown as { engine: { registerHooks: (h: LynoxHooks) => void } }).engine.registerHooks({
      // The first shutdown never ends; the one in afterEach does.
      onShutdown: () => { hookShutdowns++; return hookShutdowns === 1 ? new Promise<void>(() => {}) : Promise.resolve(); },
    });

    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let res: Response | undefined;
      void fetch(`${baseUrl}/api/migration/restore`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } }).then((r) => { res = r; });
      for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(RESTORE_INBOX_BOUND_MS);
      for (let i = 0; i < 200 && hookShutdowns === 0; i++) await new Promise((r) => setImmediate(r));
      expect(hookShutdowns, 'the hooks ran when the inbox bound ran out').toBe(1);
      // Just short of the hooks' bound nothing has answered yet.
      await vi.advanceTimersByTimeAsync(RESTORE_HOOKS_BOUND_MS - 1_000);
      for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
      expect(res, 'answered before the hooks were given up').toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      for (let i = 0; i < 200 && res === undefined; i++) await new Promise((r) => setImmediate(r));
      expect(res?.status).toBe(500);
      // The inbox error, not the hooks', is what the restore reports.
      expect(((await res!.json()) as { error?: string }).error).toMatch(/inbox shutdown did not settle within 60 s/);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      vi.useRealTimers();
      exit.mockRestore();
    }
  }, 120_000);

  it('bounds the whole shutdown above its inbox and hook bounds and below the source\'s wait for the restore', () => {
    expect(RESTORE_SHUTDOWN_BOUND_MS).toBeGreaterThan(RESTORE_INBOX_BOUND_MS + RESTORE_HOOKS_BOUND_MS + 30_000);
    expect(RESTORE_SHUTDOWN_BOUND_MS).toBeLessThan(TARGET_REQUEST_TIMEOUTS_MS.restore);
  });

  it('a shutdown that never ends after its inbox settled ends the restore after the bound: nothing applied, the session released, a failure for the source, the lock held until the restart', async () => {
    const importer = await session();
    const restore = vi.spyOn(importer, 'restore');
    let hookShutdowns = 0;
    (api as unknown as { engine: { registerHooks: (h: LynoxHooks) => void } }).engine.registerHooks({
      // The first shutdown never ends; the one in afterEach does.
      onShutdown: () => { hookShutdowns++; return hookShutdowns === 1 ? new Promise<void>(() => {}) : Promise.resolve(); },
    });

    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let res: Response | undefined;
      void fetch(`${baseUrl}/api/migration/restore`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } }).then((r) => { res = r; });
      for (let i = 0; i < 400 && hookShutdowns === 0; i++) await new Promise((r) => setImmediate(r));
      expect(hookShutdowns, 'the shutdown reached the hooks without waiting on the inbox').toBe(1);
      // From here on only the restore could change the data dir.
      const before = filesIn(dir);
      // Just short of the bound nothing has answered yet.
      await vi.advanceTimersByTimeAsync(RESTORE_SHUTDOWN_BOUND_MS - 1_000);
      for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
      expect(res, 'answered before the bound').toBeUndefined();
      await vi.advanceTimersByTimeAsync(1_000);
      for (let i = 0; i < 200 && res === undefined; i++) await new Promise((r) => setImmediate(r));
      // A 5xx, which the source reports as a restore that failed on the target.
      expect(res?.status).toBe(500);
      expect(((await res!.json()) as { error?: string }).error).toBe('The engine did not finish shutting down within 3 minutes, so nothing was restored. The instance restarts on its own data.');
      expect(restore).not.toHaveBeenCalled();
      expect(filesIn(dir)).toEqual(before);
      // The session and its data are released.
      expect(importer.isComplete()).toBe(false);
      expect((api as unknown as { _migrationImporter: unknown })._migrationImporter).toBeNull();
      // The shutdown may still hold stores open: nothing else may replace the data dir before the exit.
      expect(restoreLockHolder()).toBe('import');
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(999);
      expect(restoreLockHolder(), 'still held just before the exit').toBe('import');
      expect(exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(exit).toHaveBeenCalledWith(1);
      expect(exit).not.toHaveBeenCalledWith(0);
    } finally {
      vi.useRealTimers();
      exit.mockRestore();
      releaseRestoreLock('import');
    }
  }, 120_000);

  it('a slow shutdown that ends within the bound still restores', async () => {
    const importer = await session();
    const restore = vi.spyOn(importer, 'restore');
    let hookShutdowns = 0;
    (api as unknown as { engine: { registerHooks: (h: LynoxHooks) => void } }).engine.registerHooks({
      // The first shutdown ends a second before the bound; the one in afterEach at once.
      onShutdown: () => { hookShutdowns++; return hookShutdowns === 1 ? new Promise<void>((r) => { setTimeout(r, RESTORE_SHUTDOWN_BOUND_MS - 1_000); }) : Promise.resolve(); },
    });

    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let res: Response | undefined;
      void fetch(`${baseUrl}/api/migration/restore`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } }).then((r) => { res = r; });
      for (let i = 0; i < 400 && hookShutdowns === 0; i++) await new Promise((r) => setImmediate(r));
      expect(hookShutdowns, 'the shutdown reached the hooks').toBe(1);
      await vi.advanceTimersByTimeAsync(RESTORE_SHUTDOWN_BOUND_MS - 1_000);
      for (let i = 0; i < 400 && res === undefined; i++) await new Promise((r) => setImmediate(r));
      expect(res?.status).toBe(200);
      expect(restore).toHaveReturned();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      vi.useRealTimers();
      exit.mockRestore();
    }
  }, 120_000);

  it('a rebootstrap that failed does not stop the restore', async () => {
    await session();
    const failed = Promise.reject(new Error('rebootstrap boom'));
    failed.catch(() => undefined);
    engine()._inboxRebootstrapInflight = failed;

    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      const res = await fetch(`${baseUrl}/api/migration/restore`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } });
      expect(res.status).toBe(200);
      await new Promise((r) => setTimeout(r, 1100));
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      exit.mockRestore();
    }
  }, 120_000);

  it('takes the restore lock before the shutdown: a backup restore and a second import meanwhile are refused, and the lock stays held after success', async () => {
    await session();
    const eng = (api as unknown as { engine: { shutdown: (o?: { inboxBacklog?: 'classify' | 'dead-letter' | 'bounded' }) => Promise<void> } }).engine;
    const shutdown = eng.shutdown.bind(eng);
    let release: (() => void) | undefined;
    let holderAtShutdown: unknown = 'not called';
    const spy = vi.spyOn(eng, 'shutdown').mockImplementation(async (o) => {
      holderAtShutdown = restoreLockHolder();
      await new Promise<void>((r) => { release = r; });
      await shutdown(o);
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      const first = fetch(`${baseUrl}/api/migration/restore`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } });
      for (let i = 0; i < 400 && release === undefined; i++) await new Promise((r) => setTimeout(r, 5));
      expect(release, 'the shutdown started').toBeDefined();
      expect(holderAtShutdown).toBe('import');
      // A backup restore started while the shutdown runs is refused at once.
      const bm = new BackupManager(dir, { backupDir: join(dir, 'backups'), retentionDays: 30, encrypt: false }, null);
      const refused = await bm.restoreBackup(join(dir, 'no-such-backup'), { allowUnverified: true });
      expect(refused).toEqual({ success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: 0, code: 'import_in_progress', error: RESTORE_REFUSED_FOR_IMPORT });
      // A second import request meanwhile starts no second shutdown.
      const second = await fetch(`${baseUrl}/api/migration/restore`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } });
      expect(second.status).toBe(503);
      expect(spy).toHaveBeenCalledTimes(1);
      release!();
      const res = await first;
      expect(res.status).toBe(200);
      expect(restoreLockHolder()).toBe('import');
      await new Promise((r) => setTimeout(r, 1100));
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      release?.();
      exit.mockRestore();
      spy.mockRestore();
    }
  }, 120_000);

  it('refuses an import while a restore holds the lock, before any shutdown', async () => {
    await session();
    const eng = (api as unknown as { engine: { shutdown: (o?: { inboxBacklog?: 'classify' | 'dead-letter' | 'bounded' }) => Promise<void> } }).engine;
    const spy = vi.spyOn(eng, 'shutdown');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    expect(takeRestoreLock('restore', dir)).toBeNull();
    try {
      const res = await fetch(`${baseUrl}/api/migration/restore`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: IMPORT_REFUSED_FOR_RESTORE, code: 'restore_in_progress' });
      expect(spy).not.toHaveBeenCalled();
      expect(restoreLockHolder()).toBe('restore');
      // Served normally afterwards: the refusal did not set the instance restoring.
      const health = await fetch(`${baseUrl}/api/health`);
      expect(health.status).not.toBe(503);
      expect(exit).not.toHaveBeenCalled();
    } finally {
      exit.mockRestore();
      spy.mockRestore();
    }
  }, 120_000);

  it.skipIf(process.getuid?.() === 0)('refuses an import while the lock file cannot be read, with the same code, and leaves the file', async () => {
    await session();
    const eng = (api as unknown as { engine: { shutdown: (o?: { inboxBacklog?: 'classify' | 'dead-letter' | 'bounded' }) => Promise<void> } }).engine;
    const spy = vi.spyOn(eng, 'shutdown');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const lockFile = join(dir, RESTORE_LOCK_FILE);
    writeFileSync(lockFile, JSON.stringify({
      who: 'restore', identity: 'host:here', bootId: 'boot-a', pid: 4242, startTicks: '1000', token: 'another-process', at: Date.now(),
    }));
    chmodSync(lockFile, 0o000);
    try {
      const res = await fetch(`${baseUrl}/api/migration/restore`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: RESTORE_LOCK_UNCHECKED, code: 'restore_lock_unchecked' });
      expect(spy).not.toHaveBeenCalled();
      expect(restoreLockHolder()).toBeNull();
      expect(exit).not.toHaveBeenCalled();
      chmodSync(lockFile, 0o600);
      expect(JSON.parse(readFileSync(lockFile, 'utf8'))).toMatchObject({ token: 'another-process' });
    } finally {
      chmodSync(lockFile, 0o600);
      rmSync(lockFile, { force: true });
      exit.mockRestore();
      spy.mockRestore();
    }
  }, 120_000);

  it('refuses an import while a holder it cannot check holds the lock file, with its own code and the text naming the file', async () => {
    await session();
    const eng = (api as unknown as { engine: { shutdown: (o?: { inboxBacklog?: 'classify' | 'dead-letter' | 'bounded' }) => Promise<void> } }).engine;
    const spy = vi.spyOn(eng, 'shutdown');
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const lockFile = join(dir, RESTORE_LOCK_FILE);
    writeFileSync(lockFile, JSON.stringify({
      who: 'restore', identity: 'host:elsewhere', bootId: 'boot-a', pid: 4242, startTicks: '1000', token: 'another-process', at: Date.now(),
    }));
    try {
      const res = await fetch(`${baseUrl}/api/migration/restore`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } });
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: RESTORE_LOCK_UNCHECKED, code: 'restore_lock_unchecked' });
      expect(spy).not.toHaveBeenCalled();
      expect(restoreLockHolder()).toBeNull();
      expect(existsSync(lockFile)).toBe(true);
      expect(exit).not.toHaveBeenCalled();
    } finally {
      rmSync(lockFile, { force: true });
      exit.mockRestore();
      spy.mockRestore();
    }
  }, 120_000);

  it('keeps the lock held and the exit(0) scheduled when writing the success answer throws, and schedules no exit(1)', async () => {
    await session();
    const writeHead = ServerResponse.prototype.writeHead;
    let thrown = 0;
    const spy = vi.spyOn(ServerResponse.prototype, 'writeHead').mockImplementation(function (this: ServerResponse, ...args: Parameters<ServerResponse['writeHead']>) {
      if (args[0] === 200 && thrown === 0) {
        thrown++;
        throw new Error('the answer could not be written');
      }
      return (writeHead as (...a: Parameters<ServerResponse['writeHead']>) => ServerResponse).apply(this, args);
    } as ServerResponse['writeHead']);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      const res = await fetch(`${baseUrl}/api/migration/restore`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } });
      expect(thrown, 'the success answer threw').toBe(1);
      expect(res.status).toBe(500);
      expect(restoreLockHolder()).toBe('import');
      await new Promise((r) => setTimeout(r, 1100));
      expect(exit).toHaveBeenCalledWith(0);
      expect(exit).not.toHaveBeenCalledWith(1);
    } finally {
      exit.mockRestore();
      spy.mockRestore();
    }
  }, 120_000);

  it('frees the lock when the import fails after the shutdown ended', async () => {
    const importer = await session();
    const restore = vi.spyOn(importer, 'restore').mockImplementation(() => { throw new Error('restore failed'); });
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      const res = await fetch(`${baseUrl}/api/migration/restore`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } });
      expect(restore).toHaveBeenCalledTimes(1);
      expect(res.status).toBe(500);
      expect(restoreLockHolder()).toBeNull();
      await new Promise((r) => setTimeout(r, 1100));
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      exit.mockRestore();
      restore.mockRestore();
    }
  }, 120_000);

  it('keeps the lock held until the exit when the shutdown throws, since its stores may still be open', async () => {
    await session();
    const eng = (api as unknown as { engine: { shutdown: (o?: { inboxBacklog?: 'classify' | 'dead-letter' | 'bounded' }) => Promise<void> } }).engine;
    const spy = vi.spyOn(eng, 'shutdown').mockRejectedValue(new Error('shutdown failed'));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      const res = await fetch(`${baseUrl}/api/migration/restore`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } });
      expect(res.status).toBe(500);
      expect(restoreLockHolder()).toBe('import');
      await new Promise((r) => setTimeout(r, 1100));
      expect(restoreLockHolder()).toBe('import');
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      exit.mockRestore();
      spy.mockRestore();
      releaseRestoreLock('import');
    }
  }, 120_000);

  it('still schedules the exit when writing the failure answer throws', async () => {
    await session();
    const eng = (api as unknown as { engine: { shutdown: (o?: { inboxBacklog?: 'classify' | 'dead-letter' | 'bounded' }) => Promise<void> } }).engine;
    const shutdownSpy = vi.spyOn(eng, 'shutdown').mockRejectedValue(new Error('shutdown failed'));
    const writeHead = ServerResponse.prototype.writeHead;
    let thrown = 0;
    const spy = vi.spyOn(ServerResponse.prototype, 'writeHead').mockImplementation(function (this: ServerResponse, ...args: Parameters<ServerResponse['writeHead']>) {
      if (args[0] === 500 && thrown === 0) {
        thrown++;
        throw new Error('the answer could not be written');
      }
      return (writeHead as (...a: Parameters<ServerResponse['writeHead']>) => ServerResponse).apply(this, args);
    } as ServerResponse['writeHead']);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      const res = await fetch(`${baseUrl}/api/migration/restore`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } });
      expect(thrown, 'the failure answer threw').toBe(1);
      expect(res.status).toBe(500);
      expect(restoreLockHolder()).toBe('import');
      await new Promise((r) => setTimeout(r, 1100));
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      exit.mockRestore();
      spy.mockRestore();
      shutdownSpy.mockRestore();
    }
  }, 120_000);

  it('a shutdown other than the restore still classifies the backlog', async () => {
    const { classifierCalls } = await inboxWithBacklog(6);

    await api.shutdown();

    expect(classifierCalls()).toBe(6);
    expect(versions().filter((v) => v === 'restore-drain')).toEqual([]);
    expect(versions()).toHaveLength(6);
  }, 120_000);

  it('keeps the session it restores when its time runs out during the shutdown', async () => {
    // Fake timers from the handshake on, so the session's own deadline is one the test can pass.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const importer = await session();
    const restore = vi.spyOn(importer, 'restore');
    const eng = (api as unknown as { engine: { shutdown: (o?: { inboxBacklog?: 'classify' | 'dead-letter' | 'bounded' }) => Promise<void> } }).engine;
    const shutdown = eng.shutdown.bind(eng);
    // The session's 30 minutes run out while the engine shuts down for the restore.
    const spy = vi.spyOn(eng, 'shutdown').mockImplementation(async (o) => { vi.advanceTimersByTime(30 * 60 * 1000 + 1); await shutdown(o); });

    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      let res: Response | undefined;
      void fetch(`${baseUrl}/api/migration/restore`, { method: 'POST', headers: { Authorization: `Bearer ${SECRET}` } }).then((r) => { res = r; });
      for (let i = 0; i < 400 && res === undefined; i++) {
        await new Promise((r) => setImmediate(r));
        await vi.advanceTimersByTimeAsync(10);
      }
      expect(spy).toHaveBeenCalledTimes(1);
      expect(res?.status).toBe(200);
      expect(restore).toHaveReturned();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(exit).toHaveBeenCalledWith(0);
    } finally {
      vi.useRealTimers();
      exit.mockRestore();
      spy.mockRestore();
    }
  }, 120_000);
});
