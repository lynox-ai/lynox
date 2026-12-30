import { describe, it, expect, afterEach, vi } from 'vitest';
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync, rmSync, utimesSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { Engine } from './engine.js';
import { reloadConfig } from './config.js';
import type { GDriveBackupUploader, RootFolderPin, UploadResult } from './backup-upload-gdrive.js';
import type { LynoxConfig } from '../types/index.js';
import { SubjectStore } from './subject-store.js';
import { RunHistory } from './run-history.js';
import { persistentBudgetHeadroom, budgetCapSetByEnv } from './session-budget.js';
import { WIRE_CAPTURE_RETENTION_MS, type WireSnapshot } from './wire-capture.js';
import type { ExtractionResult } from './entity-extractor.js';

// Gate 3 (below) stores one memory through the real KnowledgeLayer; extraction is mocked so no
// LLM is needed and the minted subject is deterministic. Hoisted by vitest — inert for gates 1/2.
const extractorMock = vi.hoisted(() => ({ extraction: { entities: [], relations: [] } as ExtractionResult }));
vi.mock('./entity-extractor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./entity-extractor.js')>();
  return { ...actual, extractEntities: vi.fn(async () => extractorMock.extraction) };
});

/**
 * The BOOT-WIRING proof for the gates in {@link Engine.init} that carry data-protection
 * behaviour: the merge-ledger retention sweep, the Drive-upload tier gate, and the debug-capture
 * retention sweep (at boot and hourly — capture is switched off after use, so a prune that waited
 * for the next capture would never run). The orphan-subject reap has its own block below.
 *
 * Their DECISIONS are covered elsewhere — `pruneExpiredLedgers` and `driveBackupAllowed` each
 * have their own suite. What was not covered is that `init()` CALLS them: delete either line
 * and the whole suite stays green, while the behaviour disappears silently. Fall away the boot
 * sweep and ledgers holding email, phone, `vat_id` and domain grow forever on an instance that
 * received a restore and never merges. Fall away the Drive gate and CP-provisioned instances
 * upload those same backups to a third party again.
 *
 * Both shipped as declared survivors on the premise that reaching `init()` needs the heavy
 * mock chain `engine-propagate-provider.test.ts` builds. That premise looked at the wrong
 * precedent: `engine-startup-reap-boot.test.ts` and `engine-verb-backfill-boot.test.ts` boot
 * a real Engine against a tmp data dir and call `init()` directly. This test is that same
 * shape.
 */
describe('Engine boot — the init() data-protection gates are actually wired', () => {
  const dirs: string[] = [];
  const engines: Engine[] = [];
  const ENV_KEYS = [
    'LYNOX_DATA_DIR', 'LYNOX_SUBJECT_GRAPH_ENABLED',
    'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET',
    'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE',
    // `ensureVaultKey()` WRITES this into `process.env` on the first boot and then returns early
    // forever, so without clearing it the first test's key is inherited by every later boot —
    // whose own `vault.key` file is never created and whose referenced path is then deleted by
    // `afterEach`. No assertion depended on it, but it is exactly the uncontrolled cross-case
    // state the comment below argues against for the other seven.
    'LYNOX_VAULT_KEY', 'GOOGLE_SERVICE_ACCOUNT_KEY',
    // An ambient sink override would point the boot sweep at a directory outside the test's.
    'LYNOX_DEBUG_WIRE_SINK', 'LYNOX_DEBUG_WIRE_RAW_SINK',
  ] as const;
  const saved = new Map<string, string | undefined>();

  function setEnv(key: string, value: string | undefined): void {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  afterEach(async () => {
    for (const e of engines) { try { await e.shutdown(); } catch { /* best effort */ } }
    engines.length = 0;
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    saved.clear();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
    reloadConfig();
  });

  function freshDataDir(label: string): string {
    const dir = mkdtempSync(join(tmpdir(), `lynox-${label}-`));
    dirs.push(dir);
    // Every marker cleared by default: a leaked one from the ambient environment would make
    // the self-host case silently assert the managed path instead.
    for (const k of ENV_KEYS) setEnv(k, undefined);
    setEnv('LYNOX_DATA_DIR', dir);
    return dir;
  }

  async function boot(): Promise<Engine> {
    reloadConfig(); // loadConfig() caches, and an earlier boot in this file filled it
    const engine = new Engine({} as LynoxConfig);
    engines.push(engine);
    await engine.init();
    return engine;
  }

  // ─── Gate 1: the merge-ledger retention sweep ───────────────────────────────────────────

  /** A ledger file exactly as `runMerge` names and shapes it — `createdAt` is what ages it. */
  function seedLedger(sweepsDir: string, createdAt: string, suffix: string): string {
    const full = join(sweepsDir, `merge-${createdAt.replace(/[:.]/g, '-')}-${suffix}.json`);
    writeFileSync(full, JSON.stringify({
      version: 1, phase: 'merge', createdAt, applied: true,
      entry: { dupId: `s-${suffix}`, canonicalId: 's-canonical', dup: { name: 'Testfirma Nord' } },
      dataStore: [], threadAnchors: [],
    }, null, 2));
    return full;
  }

  it('sweeps a ledger a restore landed, without any merge ever running', async () => {
    const dir = freshDataDir('ledger-boot');
    const sweeps = join(dir, 'sweeps');
    mkdirSync(sweeps, { recursive: true });

    // The state a restored instance is actually in: ledgers this process never wrote, and no
    // merge on the way to sweep them.
    const now = Date.now();
    const expired = seedLedger(sweeps, new Date(now - 200 * 86_400_000).toISOString(), 'aged01');
    const fresh = seedLedger(sweeps, new Date(now - 1 * 86_400_000).toISOString(), 'fresh01');
    // Not a merge ledger. `sweeps/` is not exclusively ours, and a boot-time delete pass that
    // widened its filter would be a silent data-loss bug — the near-miss is the case that
    // matters. Aged deliberately: with a correct name filter it is never even parsed, but a
    // WIDENED filter would find it expired and delete it. That is what makes this bite.
    const foreign = join(sweeps, 'merge-plan-notes.json');
    writeFileSync(foreign, JSON.stringify({
      note: 'not a ledger', createdAt: new Date(now - 200 * 86_400_000).toISOString(),
    }));

    // The subject-graph flag gates the block this sweep lives in, and it is OFF in prod today.
    // Without it the block is skipped and every assertion below would pass vacuously.
    setEnv('LYNOX_SUBJECT_GRAPH_ENABLED', 'true');
    const engine = await boot();

    // FIXTURE GUARD: `_subjectStore` is assigned in the same `if` block, three lines above the
    // sweep. Null here means the block never ran and the assertions below prove nothing.
    expect(engine.getSubjectStore()).not.toBeNull();

    expect(existsSync(expired)).toBe(false);  // boot did the work no merge was coming to do
    expect(existsSync(fresh)).toBe(true);     // and only that work — never the newest
    expect(existsSync(foreign)).toBe(true);   // a file runMerge never wrote is not ours to delete
  });

  // ─── Debug-capture retention: pruned at boot and hourly, not on the next capture ─────────

  const wireSnap = (runId: string, capturedAt: number): WireSnapshot => ({
    runId, turnIndex: 1, model: 'm', provider: 'p', systemPromptHash: 'h', userMessage: 'u',
    userMessageChars: 1, toolNames: [], toolCount: 0, toolChoice: undefined, temperature: undefined,
    maxTokens: 1, ephemeralTailPresent: false, ephemeralTailChars: 0, capturedAt,
  });
  const wireRunIds = (engine: Engine): string[] =>
    (engine.getRunHistory()!.getDb().prepare('SELECT run_id FROM wire_snapshots ORDER BY run_id').all() as Array<{ run_id: string }>)
      .map(r => r.run_id);
  /** A sink file, backdated by `ageMs`, in a 0700 sink dir as `prepareSinkDir` would leave it. */
  function seedSinkFile(sinkDir: string, name: string, ageMs: number): string {
    mkdirSync(sinkDir, { recursive: true, mode: 0o700 });
    const full = join(sinkDir, name);
    writeFileSync(full, '{}');
    const t = (Date.now() - ageMs) / 1000;
    utimesSync(full, t, t);
    return full;
  }

  it('prunes expired debug captures at boot, with capture switched off', async () => {
    const dir = freshDataDir('wire-boot');
    const now = Date.now();
    // Captured earlier, capture since switched off: nothing will insert again, so only boot
    // can remove the expired row. `debug_wire_capture` is absent from the config here.
    const seed = new RunHistory(join(dir, 'history.db'));
    seed.insertWireSnapshot(wireSnap('run-expired', now - WIRE_CAPTURE_RETENTION_MS - 60_000));
    seed.insertWireSnapshot(wireSnap('run-fresh', now - 60_000));
    seed.close();
    const oldWire = seedSinkFile(join(dir, 'wire-sink'), 'wire-run-x-t1-1000.json', WIRE_CAPTURE_RETENTION_MS + 86_400_000);
    const oldRaw = seedSinkFile(join(dir, 'wire-sink-raw'), 'raw-run-x-t1-1000.json', WIRE_CAPTURE_RETENTION_MS + 86_400_000);
    const freshRaw = seedSinkFile(join(dir, 'wire-sink-raw'), 'raw-run-y-t1-2000.json', 60_000);

    const engine = await boot();

    expect(wireRunIds(engine)).toEqual(['run-fresh']);
    expect(existsSync(oldWire)).toBe(false);
    expect(existsSync(oldRaw)).toBe(false);
    expect(existsSync(freshRaw)).toBe(true);
  });

  it('keeps pruning hourly while the engine runs', async () => {
    freshDataDir('wire-hourly');
    const spy = vi.spyOn(globalThis, 'setInterval');
    let engine: Engine;
    let hourly: Array<Parameters<typeof setInterval>>;
    let handle: unknown;
    let auditHandle: unknown;
    try {
      engine = await boot();
      hourly = spy.mock.calls.filter(c => c[1] === 60 * 60_000);
      const at = spy.mock.calls.flatMap((c, i) => (c[1] === 60 * 60_000 ? [i] : []));
      handle = spy.mock.results[at[0]!]?.value;
      auditHandle = spy.mock.results[at[1]!]?.value;
    } finally {
      spy.mockRestore();
    }
    // Two hourly sweeps start at boot: the debug captures' first, then the instance log's.
    expect(hourly).toHaveLength(2);
    const db = engine.getEngineDb()!.getDb();
    db.prepare("INSERT INTO audit_log (ts, actor_kind, actor_email, action, phase, correlation_id) VALUES (?, 'mandate', 'helper@example.invalid', 'GET /api/inbox/items', 'read', 'c-late')")
      .run(new Date(Date.now() - 366 * 24 * 60 * 60_000).toISOString());
    (hourly[1]![0] as () => void)();
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE correlation_id = 'c-late'").get()).toEqual({ n: 0 });
    // A row that expires after boot — the boot sweep cannot have seen it.
    engine.getRunHistory()!.insertWireSnapshot(wireSnap('run-late', Date.now() - WIRE_CAPTURE_RETENTION_MS - 60_000));
    expect(wireRunIds(engine)).toEqual(['run-late']);
    (hourly[0]![0] as () => void)();
    expect(wireRunIds(engine)).toEqual([]);

    // And shutdown stops it, rather than leaving a sweep to fire on a closed store.
    const clear = vi.spyOn(globalThis, 'clearInterval');
    try {
      await engine.shutdown();
      expect(clear.mock.calls.some(c => c[0] === handle)).toBe(true);
      expect(clear.mock.calls.some(c => c[0] === auditHandle)).toBe(true);
    } finally {
      clear.mockRestore();
    }
  });

  // ─── Gate 2: the Drive-upload gates — tier at boot, consent at upload ───────────────────

  /**
   * The user config `loadConfig()` will read: `getUserConfigDir()` honours `LYNOX_DATA_DIR`, which
   * `freshDataDir` has already pointed at the tmp dir. Written BEFORE `boot()`, because `boot()`
   * calls `reloadConfig()` and the Engine constructor reads the config once.
   */
  function writeUserConfig(dir: string, config: Record<string, unknown>): void {
    writeFileSync(join(dir, 'config.json'), JSON.stringify(config, null, 2));
  }

  /** A stub with `upload`'s real signature, recording each call. */
  function spyUploader(): { calls: string[]; uploader: GDriveBackupUploader } {
    const calls: string[] = [];
    const stub = {
      upload: async (backupDir: string): Promise<UploadResult> => {
        calls.push(backupDir);
        return { success: true, folderId: 'stub', filesUploaded: 1 };
      },
    };
    return { calls, uploader: stub as unknown as GDriveBackupUploader };
  }

  /** Enough of a data dir for `createBackup()` to have something to copy. */
  function seedBackupSource(dir: string): void {
    mkdirSync(join(dir, 'memory', '_global'), { recursive: true });
    writeFileSync(join(dir, 'memory', '_global', 'facts.txt'), 'a fact');
  }

  it('wires the Drive uploader on self-host — the TIER condition, asked at boot', async () => {
    freshDataDir('drive-selfhost');
    setEnv('GOOGLE_CLIENT_ID', 'test-client-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'test-client-secret');
    // No provisioning marker → self-host, the one tier that keeps Drive. Note there is no opt-in
    // here and the uploader is attached anyway: consent is not a wiring condition any more, it is
    // asked at the upload. The two cases below prove that it is asked at all.
    const engine = await boot();

    expect(engine.getBackupManager()).not.toBeNull();
    expect(engine.getBackupManager()!.getGDriveUploader()).not.toBeNull();
  });

  it('gives the Drive uploader a root pin kept in the data directory', async () => {
    const dir = freshDataDir('drive-pin');
    setEnv('GOOGLE_CLIENT_ID', 'test-client-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'test-client-secret');
    const engine = await boot();

    const uploader = engine.getBackupManager()!.getGDriveUploader() as unknown as { rootPin?: RootFolderPin | undefined };
    expect(uploader.rootPin, 'without a pin the uploader has nowhere to keep its root and refuses to upload').toBeDefined();
    uploader.rootPin!.write('root-id');
    expect(readFileSync(join(dir, 'gdrive-backup-root'), 'utf8').trim()).toBe('root-id');
  });

  it('gives the Drive uploader no scope while calls run on a service account', async () => {
    // A service account acts as itself: its own Drive is not where a user's
    // backup belongs, even though its token asks for drive.file by default.
    freshDataDir('drive-sa');
    setEnv('GOOGLE_CLIENT_ID', 'test-client-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'test-client-secret');
    setEnv('GOOGLE_SERVICE_ACCOUNT_KEY', '/tmp/lynox-test-sa-key.json');
    const engine = await boot();

    expect(engine.getGoogleAuth()?.usesServiceAccount(), 'no user grant is stored, so calls use the service account').toBe(true);
    const uploader = engine.getBackupManager()!.getGDriveUploader() as unknown as { auth: { hasScope(s: string): boolean } };
    expect(uploader.auth.hasScope('https://www.googleapis.com/auth/drive.file')).toBe(false);
  });

  it('refuses the Drive uploader on a CP-provisioned instance', async () => {
    // Any ONE provisioning marker closes the gate — `driveBackupAllowed` delegates to
    // `isProvisionedInstance`, which fails closed on a partial env. The instance-id marker is
    // used here deliberately: `LYNOX_BILLING_TIER` additionally arms the managed usage hook
    // ~25 lines below, which demands a control-plane URL and secret and makes `init()` throw.
    // Coupling this wiring test to that hook would test the hook, not the wiring.
    //
    // Which TIERS count as provisioned — BYOK included, the case that matters most because a
    // gate written against `managed`/`managed_pro` would leave the cheapest tier open — is the
    // decision, and it is covered in `backup-drive-tier-boundary.test.ts`. This asserts only
    // that `init()` consults that decision at all.
    //
    // No opt-in is written, and none is needed: tier is now the ONLY wiring condition, so a null
    // uploader here has exactly one possible cause. That is what the previous version of this
    // test could not claim — it passed with the consent read structurally broken, because either
    // condition explained the observation.
    freshDataDir('drive-provisioned');
    setEnv('GOOGLE_CLIENT_ID', 'test-client-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'test-client-secret');
    setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst-test-0001');
    const engine = await boot();

    expect(engine.getBackupManager()).not.toBeNull();
    expect(engine.getBackupManager()!.getGDriveUploader()).toBeNull();
  });

  /** A backup folder as `createBackup` names it, `daysAgo` old by its manifest. */
  function seedBackup(backupDir: string, daysAgo: number): string {
    const at = new Date(Date.now() - daysAgo * 24 * 3600 * 1000);
    const name = `${at.toISOString().replace(/[:.]/g, '').slice(0, 19)}Z`;
    mkdirSync(join(backupDir, name), { recursive: true });
    writeFileSync(join(backupDir, name, 'manifest.json'), JSON.stringify({ version: '0.0.1', created_at: at.toISOString(), lynox_dir: '/x', encrypted: false, files: [], checksum: '' }));
    return name;
  }

  /**
   * A newest backup the prune can show to be whole: made by an engine on this data dir, under the
   * vault key the next start uses, which is then shut down. Its name, in the folder it went to.
   */
  async function wholeNewest(): Promise<string> {
    const first = await boot();
    const made = await first.getBackupManager()!.createBackup();
    expect(made.success, 'the real backup was made and passed its check').toBe(true);
    await first.shutdown();
    return basename(made.path);
  }

  it('a start prunes backups past the bound on a provisioned instance, whatever the retention setting', async () => {
    // The version the engine starts as, recorded as the last one: no version-change backup and
    // no prune of its own, so what goes here goes by the start's prune alone.
    const version = (JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf-8')) as { version: string }).version;
    for (const provisioned of [true, false]) {
      const dir = freshDataDir(provisioned ? 'backup-bound' : 'backup-selfhost');
      if (provisioned) setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst-test-0002');
      writeFileSync(join(dir, '.last_version'), version);
      // The owner asked to keep backups forever; the setting does not reach the bound.
      writeUserConfig(dir, { backup_retention_days: 0 });
      const backupDir = join(dir, 'backups');
      const newest = await wholeNewest();
      const old = seedBackup(backupDir, 45);
      const pastToo = seedBackup(backupDir, 40);
      const engine = await boot();
      expect(existsSync(join(backupDir, old)), provisioned ? 'past the bound' : 'self-host keeps its setting').toBe(!provisioned);
      expect(existsSync(join(backupDir, pastToo)), provisioned ? 'past the bound as well' : 'self-host keeps its setting').toBe(!provisioned);
      expect(existsSync(join(backupDir, newest)), 'the newest backup stays').toBe(true);
      if (provisioned) expect(engine.getBackupRetentionState(), 'nothing is left past the bound').toBe('ok');
    }
  });

  it('a start keeps only the newest past the bound when every backup is found broken', async () => {
    // Each is a manifest with no files and no proof of origin under the instance's vault key: none
    // is usable, so the newest stays and the older one goes.
    const version = (JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf-8')) as { version: string }).version;
    const dir = freshDataDir('backup-bound-unproven');
    setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst-test-0005');
    writeFileSync(join(dir, '.last_version'), version);
    const backupDir = join(dir, 'backups');
    const old = seedBackup(backupDir, 45);
    const newest = seedBackup(backupDir, 2);
    const engine = await boot();
    expect(existsSync(join(backupDir, old)), 'the older one goes beside a newest that is broken as well').toBe(false);
    expect(existsSync(join(backupDir, newest)), 'the newest stays').toBe(true);
    expect(engine.getBackupRetentionState(), 'nothing is left past the bound').toBe('ok');
  });

  it.skipIf(process.getuid?.() === 0)('a start keeps a newest whose check cannot run, and removes a broken one past the bound beside it', async () => {
    // The newest is a real backup with one file this process cannot read: the check cannot run, so
    // it is not shown broken and stays. The older one has no proof of origin: broken, and past the bound.
    const version = (JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf-8')) as { version: string }).version;
    const dir = freshDataDir('backup-bound-unchecked');
    setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst-test-0006');
    writeFileSync(join(dir, '.last_version'), version);
    const backupDir = join(dir, 'backups');
    const newest = await wholeNewest();
    const old = seedBackup(backupDir, 45);
    const files = (JSON.parse(readFileSync(join(backupDir, newest, 'manifest.json'), 'utf-8')) as { files: Array<{ path: string; type: string }> }).files;
    const file = files.find((f) => f.type !== 'directory');
    expect(file, 'the backup holds a file to make unreadable').toBeDefined();
    chmodSync(join(backupDir, newest, file!.path), 0o000);
    const engine = await boot();
    expect(existsSync(join(backupDir, old)), 'the broken one past the bound goes').toBe(false);
    expect(existsSync(join(backupDir, newest)), 'the newest whose check could not run stays').toBe(true);
    // Kept as not checked, not as broken: the start's prune keeps the newest either way, so ask what it found.
    const found = (engine.getBackupManager() as unknown as { checkState(name: string): string }).checkState(newest);
    expect(found, 'the newest counts as not checked').toBe('unknown');
    expect(engine.getBackupRetentionState(), 'nothing is left past the bound').toBe('ok');
  });

  it.skipIf(process.getuid?.() === 0)('a start reports the backup age stalled when a backup close to the bound stays because its manifest cannot be read', async () => {
    // Day 27 of 30: nothing is past the bound yet, but the prune keeps the unreadable one; the start
    // says so as the hourly check does, not only from its first round on.
    const version = (JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf-8')) as { version: string }).version;
    const dir = freshDataDir('backup-bound-held');
    setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst-test-0007');
    writeFileSync(join(dir, '.last_version'), version);
    const backupDir = join(dir, 'backups');
    await wholeNewest();
    const held = seedBackup(backupDir, 27);
    const manifest = join(backupDir, held, 'manifest.json');
    chmodSync(manifest, 0o000);
    try {
      const engine = await boot();
      expect(existsSync(join(backupDir, held)), 'the unreadable one stays').toBe(true);
      expect(engine.getBackupRetentionState(), 'held near the bound by what could not be read').toBe('stalled');
    } finally {
      chmodSync(manifest, 0o600);
    }
  });

  it('after a version change the start keeps the way back within the bound', async () => {
    const dir = freshDataDir('backup-version-change');
    setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst-test-0003');
    // A version that is not the one the engine starts as: the start takes its pre-update backup.
    writeFileSync(join(dir, '.last_version'), '0.0.1');
    // A retention shorter than the bound; the way back is older than it and younger than the bound.
    writeUserConfig(dir, { backup_retention_days: 7 });
    const backupDir = join(dir, 'backups');
    // Past the bound, of the version the update keeps the way back for: only the bound removes it.
    const ancient = seedBackup(backupDir, 45);
    const wayBack = seedBackup(backupDir, 10);
    await boot();
    const folders = readdirSync(backupDir).filter((n) => !n.endsWith('.tmp'));
    expect(existsSync(join(backupDir, ancient)), 'nothing past the bound, way back or not').toBe(false);
    expect(folders.length, 'the pre-update backup was taken').toBe(2);
    expect(existsSync(join(backupDir, wayBack)), 'the copy from before the update stays').toBe(true);
  });

  it('a start prunes the default folder too when the backups went elsewhere, and only backups in it', async () => {
    const version = (JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf-8')) as { version: string }).version;
    const dir = freshDataDir('backup-moved');
    setEnv('LYNOX_MANAGED_INSTANCE_ID', 'inst-test-0004');
    writeFileSync(join(dir, '.last_version'), version);
    writeUserConfig(dir, { backup_dir: join(dir, 'elsewhere') });
    const inUse = await wholeNewest();
    const formerDir = join(dir, 'backups');
    const old = seedBackup(formerDir, 45);
    const lastThere = seedBackup(formerDir, 40);
    // Not a backup's name: never touched in a folder that is not the one in use.
    mkdirSync(join(formerDir, 'notes'));
    writeFileSync(join(formerDir, 'notes', 'manifest.json'), JSON.stringify({ version: '0.0.1', created_at: new Date(0).toISOString() }));
    await boot();
    expect(existsSync(join(formerDir, old)), 'past the bound in the former folder').toBe(false);
    // The folder in use holds a backup of its own: the former folder's newest is past the bound too.
    expect(existsSync(join(formerDir, lastThere)), 'the newest there goes once the folder in use has one').toBe(false);
    expect(existsSync(join(formerDir, 'notes')), 'a foreign folder stays').toBe(true);
    expect(existsSync(join(dir, 'elsewhere', inUse)), 'the newest in use stays').toBe(true);
  });

  it('the SHIPPED default — setting absent — uploads nothing, end to end', async () => {
    // The most common state a real instance is in, and until now no test drove it to an actual
    // backup: the tier test above only asserts that an uploader is attached, and the revocation
    // test starts from consent GRANTED. So the engine-level consent read hung on exactly one
    // test, which a mutation round measured (removing it failed one test, not two).
    //
    // That is a concentration rather than a gap in itself — but the state it leaves untested is
    // the default one, so this is the witness worth having: self-host, nothing opted in, an
    // uploader attached, and a real backup that goes nowhere.
    const dir = freshDataDir('drive-default');
    seedBackupSource(dir);
    setEnv('GOOGLE_CLIENT_ID', 'test-client-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'test-client-secret');
    // No `config.json` at all — the shipped state, not `backup_gdrive: false`.
    const engine = await boot();

    const manager = engine.getBackupManager();
    expect(manager).not.toBeNull();
    // FIXTURE GUARD: tier says yes, so a refusal below can only be the missing consent.
    expect(manager!.getGDriveUploader(), 'self-host must have an uploader attached').not.toBeNull();
    expect(engine.getUserConfig().backup_gdrive, 'the default must be absent, not false').toBeUndefined();

    const { calls, uploader } = spyUploader();
    manager!.setGDriveUploader(uploader);
    const result = await manager!.createBackup();

    expect(result.success).toBe(true);
    // FIXTURE GUARD: the archive IS encrypted, so the encryption condition cannot be the reason.
    expect(result.manifest.encrypted, 'the boot must have produced a vault key').toBe(true);
    expect(existsSync(join(result.path, 'manifest.json'))).toBe(true);   // witness 1
    expect(calls).toHaveLength(0);                                       // witness 2
  });

  it('a daily cap changed in the settings holds for the next run, without a restart', async () => {
    // Before this, boot set the caps once and a reload left them alone: an owner who raised
    // the daily cap under Settings → Limits saw it saved while the runs kept stopping at the
    // old figure until the process restarted.
    const dir = freshDataDir('budget-reload');
    for (const k of ['LYNOX_MAX_DAILY_COST_USD', 'LYNOX_MAX_MONTHLY_COST_USD', 'LYNOX_MAX_SESSION_COST_USD']) setEnv(k, undefined);
    writeUserConfig(dir, { max_daily_cost_usd: 5 });
    await boot();
    expect(persistentBudgetHeadroom(), 'FIXTURE GUARD: the boot applied the configured cap').toBe(5);

    writeUserConfig(dir, { max_daily_cost_usd: 40 });
    reloadConfig();
    await engines[engines.length - 1]!.reloadUserConfig();
    expect(persistentBudgetHeadroom(), 'the raised cap holds at once').toBe(40);
    expect(budgetCapSetByEnv('daily'), 'and the settings set it').toBe(false);

    // An environment variable still wins over the settings, at a reload as at boot.
    setEnv('LYNOX_MAX_DAILY_COST_USD', '7');
    reloadConfig();
    await engines[engines.length - 1]!.reloadUserConfig();
    expect(persistentBudgetHeadroom()).toBe(7);
    expect(budgetCapSetByEnv('daily'), 'so the settings cannot raise it').toBe(true);
    expect(budgetCapSetByEnv('monthly'), 'FIXTURE GUARD: the monthly cap still comes from the settings').toBe(false);

    // The same for the monthly cap, and through the credentials reload, which installs a
    // freshly loaded config as well.
    setEnv('LYNOX_MAX_DAILY_COST_USD', undefined);
    setEnv('LYNOX_MAX_MONTHLY_COST_USD', '3');
    reloadConfig();
    await engines[engines.length - 1]!.reloadCredentials();
    expect(persistentBudgetHeadroom(), 'the env monthly cap, applied by the credentials reload').toBe(3);
    expect(budgetCapSetByEnv('monthly')).toBe(true);
    expect(budgetCapSetByEnv('daily'), 'and the daily cap is back with the settings').toBe(false);
  });

  it('REVOKING the opt-in stops uploads in the running process, without a restart', async () => {
    // The test the whole gate exists for, and the one a boot-time-only check cannot pass. Two
    // backups through the SAME engine, with the setting flipped in between — so the assertion is
    // about the decision being current, not about it having been made once.
    //
    // Before this, the opt-in was read in `init()` only: turning it off left the uploader
    // attached and backups going out until the process restarted. Fail-open, and the same class
    // `_reconcileBugsink` exists to close for the privacy toggle.
    const dir = freshDataDir('drive-revoke');
    seedBackupSource(dir);
    setEnv('GOOGLE_CLIENT_ID', 'test-client-id');
    setEnv('GOOGLE_CLIENT_SECRET', 'test-client-secret');
    writeUserConfig(dir, { backup_gdrive: true });
    const engine = await boot();

    const manager = engine.getBackupManager();
    expect(manager).not.toBeNull();
    const { calls, uploader } = spyUploader();
    manager!.setGDriveUploader(uploader);

    // FIXTURE GUARD, and it is the one the previous version of these tests was missing: the
    // opt-in has to have REACHED the engine's config. Writing it to disk does not establish that
    // it arrived, and without this a passing test below could be explained by either condition.
    expect(engine.getUserConfig().backup_gdrive, 'the opt-in must have reached userConfig').toBe(true);

    const first = await manager!.createBackup();
    expect(first.success).toBe(true);
    // FIXTURE GUARD: the upload also needs an encrypted archive, so if this were false the
    // assertion below would pass for the wrong reason.
    expect(first.manifest.encrypted, 'the boot must have produced a vault key').toBe(true);
    expect(calls).toEqual([first.path]);

    // Now revoke it the way the product does: write the config, clear the cache, reload.
    writeUserConfig(dir, { backup_gdrive: false });
    reloadConfig();
    await engine.reloadUserConfig();
    expect(engine.getUserConfig().backup_gdrive, 'the revocation must have reached userConfig').toBe(false);

    const second = await manager!.createBackup();
    expect(second.success).toBe(true);
    expect(second.manifest.encrypted).toBe(true);   // still encrypted — only consent changed
    expect(second.path).not.toBe(first.path);       // a second, real archive
    // WITNESS 1: the local backup still happened.
    expect(existsSync(join(second.path, 'manifest.json'))).toBe(true);
    // WITNESS 2: and nothing went out for it.
    expect(calls).toEqual([first.path]);
  });
});

// ─── Gate 3: the orphan-subject reap is wired through init() ───────────────────
//
// The reap needs the record store, which `_initCoreTools()` hands the KnowledgeLayer via
// `setRecordStore` — AFTER `_initKnowledge()`. The older bridge attach in
// `_initKnowledge()` was guarded on a DataStore that does not exist yet at that point, so it
// never fired in production; a reap riding on it would be permanently fail-closed while every
// unit test (which wires the store by hand) stays green. This boots the real Engine and asks
// the only question that proves the wiring: does an erase remove the subject it minted?
describe('Engine boot — the orphan-subject reap is reachable after init()', () => {
  const dirs: string[] = [];
  const engines: Engine[] = [];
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
    extractorMock.extraction = { entities: [], relations: [] };
    reloadConfig();
  });

  it('an erase through the booted KnowledgeLayer reaps the subject the erased memory minted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-reap-boot-'));
    dirs.push(dir);
    for (const k of ['LYNOX_DATA_DIR', 'LYNOX_SUBJECT_GRAPH_ENABLED', 'LYNOX_KG_EXTRACTOR', 'LYNOX_EMBEDDING_PROVIDER', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE'] as const) setEnv(k, undefined);
    setEnv('LYNOX_DATA_DIR', dir);
    setEnv('LYNOX_SUBJECT_GRAPH_ENABLED', 'true');
    // The V2 extractor needs a live LLM client; V1 is the path the file-level mock replaces.
    setEnv('LYNOX_KG_EXTRACTOR', 'v1');
    // The default ONNX provider fetches a ~450 MB model from the Hugging Face hub on first use,
    // and CI starts with an empty model cache — so this test was timing a download, not a boot
    // (4.5–10.2 s against the 10 s limit). The wiring under test does not depend on which
    // embedder the layer holds; `local` is the built-in network-free one.
    setEnv('LYNOX_EMBEDDING_PROVIDER', 'local');
    reloadConfig();
    const engine = new Engine({} as LynoxConfig);
    engines.push(engine);
    await engine.init();

    const layer = engine.getKnowledgeLayer();
    const engineDb = engine.getEngineDb();
    expect(layer, 'the boot must bring up the KnowledgeLayer — a null here is not a skip').not.toBeNull();
    expect(engine.getDataStore(), 'the boot must bring up the DataStore').not.toBeNull();
    expect(engineDb).not.toBeNull();

    extractorMock.extraction = { entities: [{ name: 'Boot Orphan AG', type: 'organization', confidence: 0.9 }], relations: [] };
    await layer!.store('Boot Orphan AG exists only to be erased.', 'knowledge', { type: 'context', id: 'boot' });
    const subjects = new SubjectStore(engineDb!);
    const id = subjects.findCanonical('Boot Orphan AG', 'organization')?.id;
    expect(id, 'extraction through the real layer must have minted the subject').toBeTruthy();

    expect(await layer!.eraseByPattern('exists only to be erased')).toBe(1);
    // Delete the `setRecordStore` line in _initCoreTools and this is the assertion that fails:
    // the oracle is null, the reap skips fail-closed, and the plaintext name survives.
    expect(subjects.getSubject(id!)).toBeNull();
  });
});
