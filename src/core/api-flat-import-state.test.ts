import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Where the one-shot import of the API profile files from before the move to engine.db stands is
// kept in engine.db (`api_flat_import`), mapped once at the boot from what the data directory holds,
// and the ids of removed API connections are kept beside it (`api_removed_ids`), so that a file
// left in apis/ does not bring a removed connection back. Nothing here deletes a profile file
// except the owner's delete of a file the import cannot read, by its name, as before.
// Every start goes through the same calls as the engine's boot: the state mapped directly after
// engine.db opened, then the import, the load from connections, and the store wired.

/** File-system seams: each throws for the paths it is given, as a refused permission would. */
const seams = vi.hoisted(() => ({
  readdir: null as ((path: string) => void) | null,
  readFile: null as ((path: string) => void) | null,
  writeFile: null as ((path: string) => void) | null,
}));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const readdirSync = ((...args: Parameters<typeof real.readdirSync>) => {
    seams.readdir?.(String(args[0]));
    return real.readdirSync(...args);
  }) as typeof real.readdirSync;
  const readFileSync = ((...args: Parameters<typeof real.readFileSync>) => {
    seams.readFile?.(String(args[0]));
    return real.readFileSync(...args);
  }) as typeof real.readFileSync;
  const writeFileSync = ((...args: Parameters<typeof real.writeFileSync>) => {
    seams.writeFile?.(String(args[0]));
    return real.writeFileSync(...args);
  }) as typeof real.writeFileSync;
  return { ...real, default: { ...real, readdirSync, readFileSync, writeFileSync }, readdirSync, readFileSync, writeFileSync };
});

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn().mockResolvedValue([{ address: '1.2.3.4', family: 4 }]) },
}));

// `api_setup` resolves the profile directory as `<lynox dir>/apis`.
let lynoxDir = '';
vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  getLynoxDir: () => lynoxDir,
}));

import { ApiStore, isFileWait, mapFlatImportState, purgeRecordedTokens, type ApiProfile, type FlatImportStart } from './api-store.js';
import { ConnectionStore, type FlatImportState } from './connection-store.js';
import { EngineDb } from './engine-db.js';
import { tokenFingerprint } from './oauth-refresh-failure.js';
import { resolveGuardAllows } from './profile-secret-view.js';
import { SecretStore } from './secret-store.js';
import { scopeSecretStore } from './secret-scope.js';
import { VaultNameBindings, migrateVaultNameBindings } from './vault-name-bindings.js';
import { RESTORE_LOCK_FILE, _resetRestoreLockForTests, takeRestoreLock } from './restore-lock.js';
import { apiSetupTool } from '../tools/builtin/api-setup.js';
import type { RequestPrincipal } from './request-principal.js';

const dirs: string[] = [];
const engines: EngineDb[] = [];
let engine: EngineDb;
let cs: ConnectionStore;

/** Thrown by a seam: a refused permission. */
const eacces = (path: string): NodeJS.ErrnoException => Object.assign(new Error(`EACCES: permission denied, ${path}`), { code: 'EACCES' });

/** Opens engine.db in the data directory as the boot does (a corrupt file is set aside). */
const openDb = (): EngineDb => {
  engine = new EngineDb(join(lynoxDir, 'engine.db'), '', { onCorruption: 'recreate' });
  engines.push(engine);
  cs = new ConnectionStore(engine);
  return engine;
};
const closeDb = (): void => {
  const at = engines.indexOf(engine);
  if (at >= 0) engines.splice(at, 1);
  engine.close();
};

beforeEach(() => {
  lynoxDir = mkdtempSync(join(tmpdir(), 'lynox-flat-import-'));
  dirs.push(lynoxDir);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  seams.readdir = null;
  seams.readFile = null;
  seams.writeFile = null;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  _resetRestoreLockForTests();
  for (const e of engines.splice(0)) { try { e.close(); } catch { /* closed by the test */ } }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ackFor = (...hosts: string[]) => ({ accepted: true as const, hosts, accepted_at: '2026-10-18T00:00:00.000Z' });
/** A profile without any vault name: it holds no name an unread file would hold. */
const open = (id: string): ApiProfile => ({
  id, name: id, base_url: `https://${id}.example/v1`, description: id, auth: { type: 'none' }, custom_endpoint_ack: ackFor(`${id}.example`),
});

/** A profile that names a vault name: refused beside a stored entry that holds every name. */
const bearer = (id: string, key: string): ApiProfile => ({
  id, name: id, base_url: `https://${id}.example/v1`, description: id, auth: { type: 'bearer', vault_keys: [key] }, custom_endpoint_ack: ackFor(`${id}.example`),
});

const apisDir = (): string => {
  const d = join(lynoxDir, 'apis');
  mkdirSync(d, { recursive: true });
  return d;
};
const put = (dir: string, p: ApiProfile, file = `${p.id}.json`): void => writeFileSync(join(dir, file), JSON.stringify(p));
const SENTINEL = '.imported-to-connections';
const PENDING = '.import-pending';
const mark = (dir: string, name: string): void => writeFileSync(join(dir, name), '2026-01-01T00:00:00.000Z\n');

/** The state the boot maps for this start, as `_initPersistence` asks for it. */
const mapState = (dir: string): FlatImportStart | null => mapFlatImportState(lynoxDir, dir, engine);
/** A start on the open engine.db: map the state, import, load from connections, then wire the store. */
const start = (dir: string): ApiStore => {
  const store = new ApiStore();
  store.importFromDirectoryIfNeeded(dir, cs, mapState(dir));
  store.loadFromConnections(cs);
  store.setConnectionStore(cs);
  return store;
};
const rowIds = (): string[] => cs.getByKind('api').map((r) => r.id).sort();
const removedIds = (): string[] => (engine.getDb().prepare('SELECT id FROM api_removed_ids ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);
const recorded = (): FlatImportState | null => cs.flatImportState();
/** Writes into engine.db raise, as a full disk or a failed write would, from the next statement on. */
const failWrites = (table: string): void => {
  engine.getDb().exec(`CREATE TEMP TRIGGER fail_${table}_insert BEFORE INSERT ON main.${table} BEGIN SELECT RAISE(ABORT, 'write failed'); END;
    CREATE TEMP TRIGGER fail_${table}_update BEFORE UPDATE ON main.${table} BEGIN SELECT RAISE(ABORT, 'write failed'); END;`);
};
const unfailWrites = (table: string): void => {
  engine.getDb().exec(`DROP TRIGGER temp.fail_${table}_insert; DROP TRIGGER temp.fail_${table}_update;`);
};

const OWNER: RequestPrincipal = { kind: 'owner' } as RequestPrincipal;
const del = (store: ApiStore, id: string): Promise<string> =>
  apiSetupTool.handler({ action: 'delete', id } as never, {
    principal: OWNER,
    sessionCounters: { httpRequests: 0 },
    secretStore: null,
    promptUser: () => Promise.resolve('allow'),
    getAvailableTools: () => [{ definition: { name: 'api_setup' } }],
    toolContext: { apiStore: store, secretReleases: null, mandateEnds: null, userConfig: {}, tools: [], allowedWildcards: [], hourlyRateLimit: Infinity, dailyRateLimit: Infinity },
  } as never) as Promise<string>;

describe('a removed connection does not come back from a profile file', () => {
  it('with apis/ refusing every write, a start after the last profile was removed brings no row back, and the file stays', () => {
    const dir = apisDir();
    put(dir, open('x'));
    seams.writeFile = (path) => { if (path.startsWith(dir)) throw eacces(path); };
    openDb();
    const first = start(dir);
    expect(rowIds()).toEqual(['x']);
    expect(recorded()).toBe('done');
    expect(first.remove('x', dir, { record: 'closing' })).toBe(true);
    expect(rowIds()).toEqual([]);

    start(dir);
    expect(rowIds()).toEqual([]);
    expect(existsSync(join(dir, 'x.json'))).toBe(true);
  });

  it('a pending marker planted in apis/ after the import was recorded done reopens nothing: the removed profile stays removed', () => {
    const dir = apisDir();
    put(dir, open('x'));
    openDb();
    const first = start(dir);
    expect(recorded()).toBe('done');
    expect(first.remove('x', dir, { record: 'closing' })).toBe(true);
    rmSync(join(dir, SENTINEL), { force: true });
    mark(dir, PENDING);

    start(dir);
    expect(rowIds()).toEqual([]);
    expect(recorded()).toBe('done');
    expect(existsSync(join(dir, 'x.json'))).toBe(true);
  });

  it('a removal whose removed id cannot be kept removes nothing; once removed, the file that becomes readable holding the id is not imported and stays on disk', () => {
    const dir = apisDir();
    // A file the import cannot read, holding the profile `x`.
    put(dir, open('x'), 'legacy.json');
    seams.readFile = (path) => { if (path === join(dir, 'legacy.json')) throw eacces(path); };
    openDb();
    const store = start(dir);
    expect(recorded()).toBe('open');
    expect(store.importWaitsOn().map((w) => w.file)).toEqual(['legacy.json']);
    expect(store.save(open('x'), dir).ok).toBe(true);
    expect(rowIds()).toEqual(['x']);

    // The removed id fails to be written: the row stays with it, in the same transaction.
    failWrites('api_removed_ids');
    expect(() => store.remove('x', dir, { record: 'closing' })).toThrow(/write failed/);
    expect(rowIds()).toEqual(['x']);
    expect(removedIds()).toEqual([]);
    unfailWrites('api_removed_ids');

    const again = start(dir);
    expect(again.remove('x', dir, { record: 'closing' })).toBe(true);
    expect(removedIds()).toEqual(['x']);

    seams.readFile = null;
    start(dir);
    expect(rowIds()).toEqual([]);
    expect(recorded()).toBe('done');
    expect(existsSync(join(dir, 'legacy.json'))).toBe(true);
  });

  it('removing an existing row keeps its id in every state of the import and with none recorded, and no later start empties the kept ids', () => {
    const dir = apisDir();
    openDb();
    const states: Array<FlatImportState | null> = [null, 'open', 'done', 'lost'];
    for (const state of states) {
      engine.getDb().prepare('DELETE FROM api_flat_import').run();
      if (state !== null) cs.setFlatImportState(state, new Date());
      const store = new ApiStore();
      store.setConnectionStore(cs);
      const id = `x-${state ?? 'none'}`;
      expect(store.save(open(id), dir).ok).toBe(true);
      expect(store.remove(id, dir, { record: 'closing' })).toBe(true);
    }
    expect(removedIds()).toEqual(['x-done', 'x-lost', 'x-none', 'x-open']);

    // Later starts, an import that runs to done among them, leave every kept id in place.
    engine.getDb().prepare('DELETE FROM api_flat_import').run();
    put(dir, open('y'));
    start(dir);
    start(dir);
    expect(recorded()).toBe('done');
    expect(rowIds()).toEqual(['y']);
    expect(removedIds()).toEqual(['x-done', 'x-lost', 'x-none', 'x-open']);
  });
});

describe('the state is mapped once, from what the data directory holds', () => {
  it('a recreated engine.db with the import marked ran and files left maps lost, stays lost at a normal start, lists the files as not imported, imports none, and refuses no unrelated save', () => {
    const dir = apisDir();
    put(dir, open('a'));
    put(dir, open('b'));
    mark(dir, SENTINEL);
    writeFileSync(join(lynoxDir, 'engine.db'), 'this is not a database, it is corrupt');
    openDb();
    expect(engine.recreated).toBe(true);
    const store = start(dir);
    expect(recorded()).toBe('lost');
    expect(rowIds()).toEqual([]);
    expect(store.importNotImported()).toEqual([
      { file: 'a.json', reason: 'not_imported', deleteId: null },
      { file: 'b.json', reason: 'not_imported', deleteId: null },
    ]);
    expect(store.importWaitsOn()).toEqual([]);
    expect(store.unreadableHolds('Z_KEY')).toBe(false);
    expect(store.saveRefusal(bearer('z', 'Z_KEY'))).toBeNull();
    expect(store.save(bearer('z', 'Z_KEY'), dir).ok).toBe(true);
    expect(rowIds()).toEqual(['z']);

    closeDb();
    openDb();
    expect(engine.recreated).toBe(false);
    const next = start(dir);
    expect(recorded()).toBe('lost');
    expect(rowIds()).toEqual(['z']);
    expect(next.importNotImported().map((w) => w.file)).toEqual(['a.json', 'b.json']);
    expect(readdirSync(dir).sort()).toEqual([SENTINEL, 'a.json', 'b.json']);
  });

  it('a start in lost whose apis/ holds no profile file and no marker records done', () => {
    const dir = apisDir();
    openDb();
    cs.setFlatImportState('lost', new Date());
    mark(dir, SENTINEL);
    expect(mapState(dir)).toBe('lost');
    rmSync(join(dir, SENTINEL));
    expect(mapState(dir)).toBe('done');
    expect(recorded()).toBe('done');
  });

  it('a recreate whose migration then fails, followed by a fresh start, maps lost although the import was open; while the data directory cannot be listed, that start records nothing', () => {
    const dir = apisDir();
    put(dir, open('a'));
    mark(dir, PENDING);
    writeFileSync(join(lynoxDir, 'engine.db'), 'this is not a database, it is corrupt');
    const migrate = vi.spyOn(EngineDb.prototype as unknown as { _migrate: () => void }, '_migrate').mockImplementationOnce(() => { throw new Error('migration failed'); });
    expect(() => new EngineDb(join(lynoxDir, 'engine.db'), '', { onCorruption: 'recreate' })).toThrow(/migration failed/);
    expect(migrate).toHaveBeenCalledOnce();
    expect(readdirSync(lynoxDir).some((n) => /^engine\.db\.corrupt-\d+$/.test(n))).toBe(true);

    openDb();
    expect(engine.recreated).toBe(false);
    // The data directory cannot be listed: whether a copy was set aside is unknown, so nothing is
    // recorded and this start takes unknown.
    seams.readdir = (path) => { if (path === lynoxDir) throw eacces(path); };
    expect(mapState(dir)).toBe('unknown');
    expect(recorded()).toBeNull();
    seams.readdir = null;

    start(dir);
    expect(recorded()).toBe('lost');
    expect(rowIds()).toEqual([]);
  });

  it('engine.db deleted by hand, a first start stopped right after the open, and a fresh start: lost both times, nothing imported', () => {
    const dir = apisDir();
    put(dir, open('a'));
    mark(dir, SENTINEL);
    openDb();
    expect(mapState(dir)).toBe('lost');
    closeDb();

    openDb();
    start(dir);
    expect(recorded()).toBe('lost');
    expect(rowIds()).toEqual([]);
  });

  it('the marker of an import that ran, profile files, and no API row and no removal record maps lost; with a removal record it maps done', () => {
    const dir = apisDir();
    put(dir, open('a'));
    mark(dir, SENTINEL);
    openDb();
    expect(mapState(dir)).toBe('lost');
    expect(recorded()).toBe('lost');

    engine.getDb().prepare('DELETE FROM api_flat_import').run();
    const store = new ApiStore();
    store.setConnectionStore(cs);
    expect(store.save(open('gone'), dir).ok).toBe(true);
    expect(store.remove('gone', dir, { record: 'closing' })).toBe(true);
    expect(rowIds()).toEqual([]);
    expect(mapState(dir)).toBe('done');
  });

  it('only a pending marker and no profile file: the import is mapped open, runs with nothing to import, and records done', () => {
    const dir = apisDir();
    mark(dir, PENDING);
    openDb();
    expect(mapState(dir)).toBe('open');
    engine.getDb().prepare('DELETE FROM api_flat_import').run();
    start(dir);
    expect(recorded()).toBe('done');
    expect(rowIds()).toEqual([]);
  });

  it('a backup restored with a pending marker beside the sentinel, a waiting file and rows maps open, and the waiting file is imported', () => {
    const dir = apisDir();
    mark(dir, SENTINEL);
    mark(dir, PENDING);
    put(dir, open('w'));
    openDb();
    const seed = new ApiStore();
    seed.setConnectionStore(cs);
    expect(seed.save(open('r'), dir).ok).toBe(true);
    expect(mapState(dir)).toBe('open');
    start(dir);
    expect(rowIds()).toEqual(['r', 'w']);
    expect(recorded()).toBe('done');
  });

  it('a restore holding the data directory, and a restore lock that cannot be checked, write no state and take unknown for the start', () => {
    const dir = apisDir();
    put(dir, open('a'));
    openDb();
    expect(takeRestoreLock('restore', lynoxDir)).toBeNull();
    expect(mapState(dir)).toBe('unknown');
    expect(recorded()).toBeNull();
    _resetRestoreLockForTests();

    // A lock file that does not parse, fresh: its holder cannot be checked.
    writeFileSync(join(lynoxDir, RESTORE_LOCK_FILE), 'not a lock');
    expect(mapState(dir)).toBe('unknown');
    expect(recorded()).toBeNull();
    rmSync(join(lynoxDir, RESTORE_LOCK_FILE));

    // Control: free, the same directory maps open.
    expect(mapState(dir)).toBe('open');
  });

  it('apis/ that cannot be listed writes no state and lists no file for the start; the next start without the fault maps open', () => {
    const dir = apisDir();
    put(dir, open('a'));
    mark(dir, PENDING);
    openDb();
    const seed = new ApiStore();
    seed.setConnectionStore(cs);
    expect(seed.save(open('r'), dir).ok).toBe(true);
    seams.readdir = (path) => { if (path === dir) throw eacces(path); };
    const store = start(dir);
    expect(recorded()).toBeNull();
    expect(rowIds()).toEqual(['r']);
    expect(store.importNotImported()).toEqual([]);

    seams.readdir = null;
    expect(mapState(dir)).toBe('open');
    start(dir);
    expect(rowIds()).toEqual(['a', 'r']);
  });

  it('a state that cannot be recorded takes unknown for the start and records nothing', () => {
    const dir = apisDir();
    put(dir, open('a'));
    openDb();
    failWrites('api_flat_import');
    expect(mapState(dir)).toBe('unknown');
    unfailWrites('api_flat_import');
    expect(recorded()).toBeNull();
  });
});

describe('a set-aside engine.db beside a database that holds rows again', () => {
  const setAside = (): void => writeFileSync(join(lynoxDir, 'engine.db.corrupt-1700000000000'), 'the copy the boot set aside');
  const saved = (id: string, dir: string): ApiStore => {
    const store = new ApiStore();
    store.setConnectionStore(cs);
    expect(store.save(open(id), dir).ok).toBe(true);
    return store;
  };

  it('with an API row and no marker the import is lost: the file without a row is listed as not imported, the one with a row is not', () => {
    const dir = apisDir();
    put(dir, open('a'));
    put(dir, open('b'));
    setAside();
    openDb();
    saved('a', dir);
    const store = start(dir);
    expect(recorded()).toBe('lost');
    expect(store.importNotImported().map((w) => w.file)).toEqual(['b.json']);
    expect(rowIds()).toEqual(['a']);
  });

  it('with API rows and the marker of an import that waited, the import is open and brings the waiting file in', () => {
    // As a migration import leaves it over an engine.db it could not read: the database that
    // arrived has rows and its import was still waiting.
    const dir = apisDir();
    put(dir, open('w'));
    mark(dir, PENDING);
    setAside();
    openDb();
    saved('r', dir);
    expect(mapState(dir)).toBe('open');
    start(dir);
    expect(rowIds()).toEqual(['r', 'w']);
    expect(recorded()).toBe('done');
  });

  it('with only a removal record and the marker of an import that ran, the import is lost, and the file of the removed connection is not listed', () => {
    const dir = apisDir();
    put(dir, open('a'));
    mark(dir, SENTINEL);
    setAside();
    openDb();
    expect(saved('a', dir).remove('a', dir, { record: 'closing' })).toBe(true);
    const store = start(dir);
    expect(recorded()).toBe('lost');
    expect(store.importNotImported()).toEqual([]);
  });

  it('without an API row or a removal record the import is lost', () => {
    const dir = apisDir();
    put(dir, open('a'));
    setAside();
    openDb();
    expect(mapState(dir)).toBe('lost');
  });
});

describe('a start that cannot tell where the import stands', () => {
  /** Each way a start can fail to look, with how it ends. `open` in engine.db for the last one. */
  const CAUSES: ReadonlyArray<[string, (dir: string) => () => void]> = [
    ['apis/ cannot be listed', (dir) => { seams.readdir = (p) => { if (p === dir) throw eacces(p); }; return () => { seams.readdir = null; }; }],
    ['the data directory cannot be listed', () => { seams.readdir = (p) => { if (p === lynoxDir) throw eacces(p); }; return () => { seams.readdir = null; }; }],
    ['a restore holds the data directory', () => { expect(takeRestoreLock('restore', lynoxDir)).toBeNull(); return () => { _resetRestoreLockForTests(); }; }],
    ['the restore lock cannot be checked', () => { writeFileSync(join(lynoxDir, RESTORE_LOCK_FILE), 'not a lock'); return () => { rmSync(join(lynoxDir, RESTORE_LOCK_FILE)); }; }],
    ['the state cannot be written', () => { failWrites('api_flat_import'); return () => { unfailWrites('api_flat_import'); }; }],
    ['the state cannot be read', () => { const read = vi.spyOn(ConnectionStore.prototype, 'flatImportState').mockImplementation(() => { throw new Error('read failed'); }); return () => { read.mockRestore(); }; }],
    ['the import is recorded open and apis/ cannot be listed', (dir) => { cs.setFlatImportState('open', new Date()); seams.readdir = (p) => { if (p === dir) throw eacces(p); }; return () => { seams.readdir = null; }; }],
  ];

  /** What the start log says for each cause above, in the same order. */
  const LOGGED = [
    'the API profile directory (apis/) could not be listed (EACCES)',
    'the data directory could not be listed (EACCES)',
    'a restore or a migration import is running on the data directory; restart lynox once it is done',
    `a restore or a migration import may hold the data directory and cannot be checked; if none is running, remove the file ${RESTORE_LOCK_FILE} in the data directory, then restart lynox`,
    'could not be read from engine.db or written to it (SQLITE_CONSTRAINT_TRIGGER); nothing is imported on this start: write failed',
    'could not be read from engine.db or written to it (unknown error); nothing is imported on this start: read failed',
    'Import waits — the API profile directory (apis/) could not be listed (EACCES), will retry next boot',
  ];
  it.each(CAUSES.map(([cause, fault], i) => [cause, fault, LOGGED[i]!] as const))('%s: the start log names that cause', (_cause, fault, logged) => {
    const dir = apisDir();
    put(dir, bearer('b', 'B_KEY'));
    openDb();
    const end = fault(dir);
    const written = vi.mocked(process.stderr.write).mock.calls;
    written.length = 0;
    start(dir);
    expect(written.map(([s]) => String(s)).join('')).toContain(logged);
    end();
  });

  it.each(CAUSES)('%s: the import waits, every vault name is held, and no file is listed; the next start that can look imports the file and holds nothing', (_cause, fault) => {
    const dir = apisDir();
    put(dir, bearer('b', 'B_KEY'));
    openDb();
    const end = fault(dir);
    const store = start(dir);
    expect(store.importWaitsOn()).toEqual([{ file: null, reason: 'undetermined', deleteId: null }]);
    expect(store.importWaitsOn().filter(isFileWait)).toEqual([]);
    expect(store.importNotImported()).toEqual([]);
    expect(store.unreadableHolds('ANY_NAME_AT_ALL')).toBe(true);
    expect(rowIds()).toEqual([]);

    end();
    const next = start(dir);
    expect(rowIds()).toEqual(['b']);
    expect(next.importWaitsOn()).toEqual([]);
    expect(next.unreadableHolds('ANY_NAME_AT_ALL')).toBe(false);
  });

  it('a restore lock that cannot be checked over an apis/ without files of the import holds no name and is not recorded: stored connections load and the one-time binding of vault names runs', () => {
    const dir = apisDir();
    openDb();
    const seed = new ApiStore();
    seed.setConnectionStore(cs);
    expect(seed.save(bearer('keyed', 'K_KEY'), dir).ok).toBe(true);
    writeFileSync(join(lynoxDir, RESTORE_LOCK_FILE), 'not a lock');
    const store = start(dir);
    expect(recorded()).toBeNull();
    expect(store.importWaitsOn()).toEqual([]);
    expect(store.importNotImported()).toEqual([]);
    expect(store.unreadableHolds('ANY_NAME_AT_ALL')).toBe(false);
    expect(resolveGuardAllows({ profilesKnown: true, apiStore: store, ends: null, fromEnvironment: () => false }, 'OWNER_OWN_KEY')).toBe(true);
    expect(store.get('keyed')).toBeDefined();
    expect(store.save({ ...bearer('keyed', 'K_KEY'), description: 'changed' }, dir).ok).toBe(true);
    const bindings = new VaultNameBindings(engine.getDb());
    migrateVaultNameBindings(bindings, store, () => {});
    expect(bindings.migrated()).toBe(true);
  });

  it('beside a restore lock that cannot be checked no new profile is saved, so files an import brings afterwards are imported at the next start; without the lock file it is saved', () => {
    const dir = apisDir();
    openDb();
    writeFileSync(join(lynoxDir, RESTORE_LOCK_FILE), 'not a lock');
    const store = start(dir);
    const saved = store.save(open('fresh'), dir);
    const refusal = saved.ok ? '' : saved.reason;
    expect(refusal).toContain('Profile "fresh" was not saved.');
    expect(rowIds()).toEqual([]);

    // The import goes on: engine.db was in place already, the profile files land after it.
    put(dir, open('brought'));
    rmSync(join(lynoxDir, RESTORE_LOCK_FILE));
    const next = start(dir);
    expect(rowIds()).toEqual(['brought']);
    expect(next.save(open('fresh'), dir).ok).toBe(true);
  });

  it.each([
    ['self-hosted', '', 'Tell the user: if none is running, the operator of this instance can remove the file .restore-lock in the data directory and then restart lynox. Do not remove the file yourself.'],
    ['managed', 'managed', 'Tell the user to write to support@lynox.ai.'],
  ])('the refusal of a new profile beside a restore lock that cannot be checked, on a %s instance, through the store and through api_setup create', async (_what, tier, wayOut) => {
    vi.stubEnv('LYNOX_MANAGED_MODE', '');
    vi.stubEnv('LYNOX_BILLING_TIER', tier);
    const dir = apisDir();
    openDb();
    writeFileSync(join(lynoxDir, RESTORE_LOCK_FILE), 'not a lock');
    const store = start(dir);
    const text = `Profile "fresh" was not saved. At its start lynox could not check whether a restore or an import is still running, and it may bring API connections of its own. Another id does not change that. ${wayOut}`;
    expect(store.save(open('fresh'), dir)).toEqual({ ok: false, reason: text });
    const complete = { ...open('fresh'), endpoints: [{ method: 'GET', path: '/items', description: 'items' }], guidelines: ['Use GET.'], avoid: ['No writes.'] };
    const answer = await (apiSetupTool.handler({ action: 'create', profile: complete } as never, {
      principal: OWNER,
      sessionCounters: { httpRequests: 0 },
      secretStore: null,
      promptUser: () => Promise.resolve('allow'),
      getAvailableTools: () => [{ definition: { name: 'api_setup' } }],
      toolContext: { apiStore: store, secretReleases: null, mandateEnds: null, userConfig: {}, tools: [], allowedWildcards: [], hourlyRateLimit: Infinity, dailyRateLimit: Infinity },
    } as never) as Promise<string>);
    expect(answer).toBe(`Error: ${text}`);
  });

  it.each([
    ['one *.json', (dir: string): void => { put(dir, open('a')); }],
    ['the marker of an import that waited', (dir: string): void => { mark(dir, PENDING); }],
    ['the marker of an import that ran', (dir: string): void => { mark(dir, SENTINEL); }],
  ])('a restore lock that cannot be checked over an apis/ with %s holds every vault name and records nothing', (_what, fill) => {
    const dir = apisDir();
    fill(dir);
    openDb();
    writeFileSync(join(lynoxDir, RESTORE_LOCK_FILE), 'not a lock');
    const store = start(dir);
    expect(store.importWaitsOn()).toEqual([{ file: null, reason: 'undetermined', deleteId: null }]);
    expect(store.unreadableHolds('ANY_NAME_AT_ALL')).toBe(true);
    expect(store.save(open('fresh'), dir).ok).toBe(false);
    expect(recorded()).toBeNull();
  });

  it('a restore that holds the data directory over an empty apis/ holds every vault name and records nothing', () => {
    const dir = apisDir();
    openDb();
    expect(takeRestoreLock('restore', lynoxDir)).toBeNull();
    const store = start(dir);
    expect(store.importWaitsOn()).toEqual([{ file: null, reason: 'undetermined', deleteId: null }]);
    expect(store.unreadableHolds('ANY_NAME_AT_ALL')).toBe(true);
    expect(store.save(open('fresh'), dir).ok).toBe(false);
    expect(recorded()).toBeNull();
  });

  it('the resolve guard withholds a vault name no known profile names', () => {
    const dir = apisDir();
    openDb();
    seams.readdir = (path) => { if (path === dir) throw eacces(path); };
    const store = start(dir);
    const allows = (s: ApiStore, name: string): boolean => resolveGuardAllows({ profilesKnown: true, apiStore: s, ends: null, fromEnvironment: () => false }, name);
    expect(allows(store, 'CRM_REFRESH_TOKEN')).toBe(false);
    expect(allows(store, 'ANTHROPIC_API_KEY')).toBe(true);
    seams.readdir = null;
    expect(allows(start(dir), 'CRM_REFRESH_TOKEN')).toBe(true);
  });

  it('the purge of a removed connection leaves its token in the vault and names it as held', () => {
    const dir = apisDir();
    openDb();
    seams.readdir = (path) => { if (path === dir) throw eacces(path); };
    const store = start(dir);
    const vault = new Map([['X_ACCESS_TOKEN', 'token-1']]);
    const secrets = { resolve: (k: string) => vault.get(k) ?? null, explainUnresolved: () => undefined, deleteSecret: (k: string) => vault.delete(k) };
    const gone = { ...open('x'), oauth_grant: { written: [{ name: 'X_ACCESS_TOKEN', fp: tokenFingerprint('token-1') }] } } as ApiProfile;
    expect(purgeRecordedTokens(store, gone, secrets as never).heldByUnreadable).toEqual(['X_ACCESS_TOKEN']);
    expect(vault.has('X_ACCESS_TOKEN')).toBe(true);
    seams.readdir = null;
    expect(purgeRecordedTokens(start(dir), gone, secrets as never).removed).toEqual(['X_ACCESS_TOKEN']);
  });

  it('the one-time binding of vault names is put off and not recorded; the next start runs it over the row and the file together', () => {
    const dir = apisDir();
    openDb();
    const seed = new ApiStore();
    seed.setConnectionStore(cs);
    expect(seed.save(bearer('row', 'SHARED_KEY'), dir).ok).toBe(true);
    expect(seed.save(bearer('alone', 'ALONE_KEY'), dir).ok).toBe(true);
    put(dir, bearer('file', 'SHARED_KEY'));
    mark(dir, PENDING);
    const bindings = new VaultNameBindings(engine.getDb());
    const log: string[] = [];

    seams.readdir = (path) => { if (path === dir) throw eacces(path); };
    migrateVaultNameBindings(bindings, start(dir), (line) => { log.push(line); });
    expect(bindings.migrated()).toBe(false);
    expect(log).toEqual([expect.stringContaining('put off to the next start')]);

    seams.readdir = null;
    migrateVaultNameBindings(bindings, start(dir), () => {});
    expect(bindings.migrated()).toBe(true);
    expect(bindings.boundOf('ALONE_KEY')).toEqual(['https://alone.example']);
    // The row and the file send it to two hosts: contested, so it stays unbound.
    expect(bindings.boundOf('SHARED_KEY')).toEqual([]);
  });

  it('a new profile is not saved, so the files are still imported at the next start; the refusal says why and offers no delete', () => {
    const dir = apisDir();
    put(dir, open('b'));
    openDb();
    seams.readdir = (path) => { if (path === dir) throw eacces(path); };
    const store = start(dir);
    const saved = store.save(open('plain'), dir);
    const refusal = saved.ok ? '' : saved.reason;
    expect(refusal).toBe('Profile "plain" was not saved. At its start lynox could not check whether the API connections folder still holds files to take over, so a profile with this id may already be stored there. Another id does not change that. lynox checks again at its next start. The API connections page tells the owner of this instance what to do.');

    seams.readdir = null;
    start(dir);
    expect(rowIds()).toEqual(['b']);
  });

  it('a stored profile that names no vault name can still be changed; one that names one is refused, and so is the delete of one whose token is in the vault', () => {
    const dir = apisDir();
    openDb();
    const seed = new ApiStore();
    seed.setConnectionStore(cs);
    expect(seed.save(open('plain'), dir).ok).toBe(true);
    expect(seed.save(bearer('keyed', 'K_KEY'), dir).ok).toBe(true);
    seams.readdir = (path) => { if (path === dir) throw eacces(path); };
    const store = start(dir);
    expect(store.save({ ...open('plain'), description: 'changed' }, dir).ok).toBe(true);
    expect(store.get('keyed')).toBeUndefined();
    expect(store.saveRefusal(bearer('keyed', 'K_KEY'))).toMatch(/uses the vault name K_KEY.*Nothing was saved\. lynox checks again at its next start\. The API connections page tells the owner of this instance what to do\.$/);
    const written = (...names: string[]): ApiProfile => ({ ...open('plain'), oauth_grant: { written: names.map((name) => ({ name, fp: tokenFingerprint('token-1') })) } }) as ApiProfile;
    const secrets = { resolve: () => 'token-1' } as never;
    for (const asker of ['owner', 'other'] as const) {
      expect(store.deleteRefusal(written('X_ACCESS_TOKEN'), secrets, asker)).toBe('API profile "plain" was not deleted. Its sign-in stored X_ACCESS_TOKEN, and deleting "plain" would remove it too. At its start lynox could not check whether the API connections folder still holds files to take over, so another connection stored there may use it. Nothing was changed. lynox checks again at its next start, and "plain" can be deleted once that works. The API connections page tells the owner of this instance what to do.');
      expect(store.deleteRefusal(written('X_ACCESS_TOKEN', 'X_REFRESH_TOKEN'), secrets, asker)).toBe('API profile "plain" was not deleted. Its sign-in stored X_ACCESS_TOKEN, X_REFRESH_TOKEN, and deleting "plain" would remove them too. At its start lynox could not check whether the API connections folder still holds files to take over, so another connection stored there may use them. Nothing was changed. lynox checks again at its next start, and "plain" can be deleted once that works. The API connections page tells the owner of this instance what to do.');
    }
  });

  it('with the engine\'s guard withholding the token, the delete of its connection is still refused, and a purge names the token as held; a token replaced since stands in no way', () => {
    const dir = apisDir();
    openDb();
    seams.readdir = (path) => { if (path === dir) throw eacces(path); };
    const store = start(dir);
    const secrets = new SecretStore(undefined, { getAll: () => new Map([['X_ACCESS_TOKEN', { value: 'token-value-1', scope: 'any', ttlMs: 0 }]]) } as unknown as import('./secret-vault.js').SecretVault);
    expect(secrets.resolve('X_ACCESS_TOKEN'), 'fixture: stored and usable').toBe('token-value-1');
    secrets.setResolveGuard((name) => resolveGuardAllows({ profilesKnown: true, apiStore: store, ends: null, fromEnvironment: () => false }, name));
    expect(secrets.resolve('X_ACCESS_TOKEN'), 'fixture: withheld').toBeNull();
    const written = (value: string): ApiProfile => ({ ...open('x'), oauth_grant: { written: [{ name: 'X_ACCESS_TOKEN', fp: tokenFingerprint(value) }] } }) as ApiProfile;
    expect(store.deleteRefusal(written('token-value-1'), secrets, 'owner')).toContain('"x" can be deleted once that works');
    expect(purgeRecordedTokens(store, written('token-value-1'), secrets).heldByUnreadable).toEqual(['X_ACCESS_TOKEN']);
    expect(store.deleteRefusal(written('token-value-0'), secrets, 'owner')).toBeNull();
  });

  const list = (store: ApiStore): Promise<string> =>
    apiSetupTool.handler({ action: 'list' } as never, { principal: OWNER, toolContext: { apiStore: store } } as never) as Promise<string>;
  const HELD_BACK = 'Any API connection with credentials is held back and not listed here: at its start lynox could not check whether the API connections folder still holds files to take over. Do not tell the user that no connection is set up, and do not create one now, because it cannot be saved. Nothing was deleted. lynox checks again at its next start. The API connections page tells the owner of this instance what to do.';

  it('api_setup list says that connections are held back instead of that none is set up; a start that can look says none is', async () => {
    const dir = apisDir();
    openDb();
    seams.readdir = (path) => { if (path === dir) throw eacces(path); };
    expect(await list(start(dir))).toBe(HELD_BACK);
    seams.readdir = null;
    expect(await list(start(dir))).toBe('No API profiles registered. Use action "bootstrap" with an OpenAPI URL, or "create" with a profile object.');
  });

  it('api_setup list says it above the connections it does list; a start that can look lists them without it', async () => {
    const dir = apisDir();
    openDb();
    const seed = new ApiStore();
    seed.setConnectionStore(cs);
    expect(seed.save(open('plain'), dir).ok).toBe(true);
    expect(seed.save(bearer('keyed', 'K_KEY'), dir).ok).toBe(true);
    seams.readdir = (path) => { if (path === dir) throw eacces(path); };
    const held = await list(start(dir));
    seams.readdir = null;
    const all = await list(start(dir));
    expect(held.startsWith(`${HELD_BACK}\nRegistered APIs (1):\n`), held).toBe(true);
    expect(held).toContain('- plain: plain');
    expect(held).not.toContain('keyed');
    expect(all.startsWith('Registered APIs (2):\n'), all).toBe(true);
    expect(all).not.toContain('held back');
  });

  /** A vault holding `values`, and the engine's guard over `store`. */
  const guarded = (store: ApiStore, values: Record<string, string>): SecretStore => {
    const secrets = new SecretStore(undefined, { getAll: () => new Map(Object.entries(values).map(([n, value]) => [n, { value, scope: 'any', ttlMs: 0 }])), delete: () => true } as unknown as import('./secret-vault.js').SecretVault);
    secrets.setResolveGuard((name) => resolveGuardAllows({ profilesKnown: true, apiStore: store, ends: null, fromEnvironment: () => false }, name));
    return secrets;
  };
  const wrote = (id: string, name: string, value: string, mandate?: string): ApiProfile => ({
    ...open(id), ...(mandate === undefined ? {} : { created_by: 'mandate:m1' }),
    oauth_grant: { written: [{ name, fp: tokenFingerprint(value) }], ...(mandate === undefined ? {} : { connected_by: 'mandate:m1', connected_mandate_id: mandate }) },
  }) as ApiProfile;

  it('a view of the vault without fingerprints, or whose fingerprint throws, takes a withheld token as there: the delete is refused and a purge names it; one that can compare does not', () => {
    const dir = apisDir();
    openDb();
    seams.readdir = (path) => { if (path === dir) throw eacces(path); };
    const store = start(dir);
    const vault = guarded(store, { X_ACCESS_TOKEN: 'replaced-since' });
    const views = {
      scoped: scopeSecretStore(vault, ['X_ACCESS_TOKEN']),
      'out of scope': scopeSecretStore(vault, []),
      throwing: { ...scopeSecretStore(vault, ['X_ACCESS_TOKEN']), fingerprint: () => { throw new Error('locked'); } },
    };
    for (const [name, view] of Object.entries(views)) {
      expect(store.deleteRefusal(wrote('x', 'X_ACCESS_TOKEN', 'token-value-1'), view, 'owner'), name).toContain('Its sign-in stored X_ACCESS_TOKEN');
      const purge = purgeRecordedTokens(store, wrote('x', 'X_ACCESS_TOKEN', 'token-value-1'), view);
      expect(name === 'out of scope' ? purge.notVisible : purge.heldByUnreadable, name).toEqual(['X_ACCESS_TOKEN']);
      expect(purge.removed, name).toEqual([]);
    }
    expect(store.deleteRefusal(wrote('x', 'X_ACCESS_TOKEN', 'token-value-1'), vault, 'owner')).toBeNull();
    // A sub-agent's view of a vault that withholds nothing answers as before.
    seams.readdir = null;
    const looked = start(dir);
    expect(looked.deleteRefusal(wrote('x', 'X_ACCESS_TOKEN', 'token-value-1'), scopeSecretStore(guarded(looked, {}), ['X_ACCESS_TOKEN']), 'owner')).toBeNull();
  });

  it('a purge from a view that cannot compare leaves a withheld value under a name a mandate\'s sign-in wrote, and names it', () => {
    const dir = apisDir();
    openDb();
    seams.readdir = (path) => { if (path === dir) throw eacces(path); };
    const store = start(dir);
    const vault = guarded(store, { X_ACCESS_TOKEN: 'the-owners-own-value' });
    const purge = purgeRecordedTokens(store, wrote('x', 'X_ACCESS_TOKEN', 'token-value-1', 'm1'), scopeSecretStore(vault, ['X_ACCESS_TOKEN']));
    expect(purge).toMatchObject({ removed: [], notVisible: ['X_ACCESS_TOKEN'] });
    expect(vault.listNames()).toEqual(['X_ACCESS_TOKEN']);
  });

  it('a purge names a key the profile configures whose value is withheld, and not one without a value', () => {
    const dir = apisDir();
    openDb();
    seams.readdir = (path) => { if (path === dir) throw eacces(path); };
    const store = start(dir);
    const vault = guarded(store, { K_KEY: 'key-value-1' });
    expect(purgeRecordedTokens(store, bearer('keyed', 'K_KEY'), vault).kept).toEqual(['K_KEY']);
    expect(purgeRecordedTokens(store, bearer('other', 'NOT_STORED'), vault).kept).toEqual([]);
  });

  it('a save that would empty token slots is refused, and the slots keep their values; the next start that can look empties them', async () => {
    const dir = apisDir();
    openDb();
    const seed = new ApiStore();
    seed.setConnectionStore(cs);
    const oauth = { ...open('x'), auth: { type: 'oauth2', oauth: { grant_type: 'refresh_token', token_url: 'https://x.example/token', client_id_key: 'X_ID', client_secret_key: 'X_SECRET' } } } as unknown as ApiProfile;
    expect(seed.save(oauth, dir).ok).toBe(true);
    const values = { X_ACCESS_TOKEN: 'token-1', X_REFRESH_TOKEN: 'token-2' };
    const save = (store: ApiStore, vault: SecretStore): Promise<string> => apiSetupTool.handler({ action: 'update', profile: {
      ...open('x'), endpoints: [{ method: 'GET', path: '/a', description: 'a' }], guidelines: ['g'], avoid: ['v'],
    } } as never, {
      principal: OWNER, sessionCounters: { httpRequests: 0 }, secretStore: vault, promptUser: () => Promise.resolve('allow'),
      getAvailableTools: () => [{ definition: { name: 'api_setup' } }],
      toolContext: { apiStore: store, secretReleases: null, mandateEnds: null, userConfig: {}, tools: [], allowedWildcards: [], hourlyRateLimit: Infinity, dailyRateLimit: Infinity },
    } as never) as Promise<string>;

    seams.readdir = (path) => { if (path === dir) throw eacces(path); };
    const blind = start(dir);
    const kept = guarded(blind, values);
    expect(await save(blind, kept)).toBe('Error: profile "x" uses the vault name X_ACCESS_TOKEN, which a stored API profile that could not be read (lynox could not check at this start whether the API profile directory (apis/) still holds files to import) may hold; whose it is cannot be told. Nothing was saved. lynox checks again at its next start. The API connections page tells the owner of this instance what to do. No token slot was emptied: X_ACCESS_TOKEN, X_REFRESH_TOKEN are left as they were.');
    expect(kept.listNames().sort()).toEqual(['X_ACCESS_TOKEN', 'X_REFRESH_TOKEN']);
    seams.readdir = null;
    const looked = start(dir);
    const emptied = guarded(looked, values);
    expect(await save(looked, emptied)).toContain('Updated API profile');
    expect(emptied.listNames()).toEqual([]);
  });

  it('a recorded lost stays lost on a start that cannot look: nothing is held, its files are listed once apis/ can be read, and the log says why they are not', () => {
    const dir = apisDir();
    put(dir, open('a'));
    openDb();
    cs.setFlatImportState('lost', new Date());
    writeFileSync(join(lynoxDir, RESTORE_LOCK_FILE), 'not a lock');
    const locked = start(dir);
    expect(locked.importWaitsOn()).toEqual([]);
    expect(locked.unreadableHolds('ANY_NAME_AT_ALL')).toBe(false);
    expect(locked.importNotImported().map((w) => w.file)).toEqual(['a.json']);
    rmSync(join(lynoxDir, RESTORE_LOCK_FILE));
    seams.readdir = (path) => { if (path === dir) throw eacces(path); };
    const written = vi.mocked(process.stderr.write).mock.calls;
    written.length = 0;
    expect(start(dir).importNotImported()).toEqual([]);
    expect(written.map(([s]) => String(s))).toEqual(['[lynox:api-store] The API profile files that were not imported are not listed on this start: the API profile directory (apis/) could not be listed (EACCES)\n']);
    seams.readdir = null;
    expect(recorded()).toBe('lost');
  });

  it('a recorded lost whose change to done cannot be written stays lost for the start', () => {
    const dir = apisDir();
    openDb();
    cs.setFlatImportState('lost', new Date());
    failWrites('api_flat_import');
    expect(mapState(dir)).toBe('lost');
    unfailWrites('api_flat_import');
    expect(mapState(dir)).toBe('done');
  });
});

describe('the files of a lost import that are listed', () => {
  it('a file named after a stored connection or a removed id is left out, a connection set up since included; nothing is read from the files', () => {
    const dir = apisDir();
    for (const id of ['live', 'removed', 'missing', 'later']) writeFileSync(join(dir, `${id}.json`), '{');
    openDb();
    const seed = new ApiStore();
    seed.setConnectionStore(cs);
    for (const id of ['live', 'removed']) expect(seed.save(open(id), dir).ok).toBe(true);
    expect(seed.remove('removed', dir, { record: 'closing' })).toBe(true);
    cs.setFlatImportState('lost', new Date());
    const read: string[] = [];
    seams.readFile = (path) => { if (path.startsWith(dir)) read.push(path); };
    const store = start(dir);
    expect(store.importNotImported().map((w) => w.file)).toEqual(['later.json', 'missing.json']);
    expect(store.save(open('later'), dir).ok).toBe(true);
    expect(store.importNotImported().map((w) => w.file)).toEqual(['missing.json']);
    expect(read).toEqual([]);
  });
});

describe('after a full data erasure', () => {
  it('a profile file left in apis/ is not imported at the next start, that of a connection removed earlier included', () => {
    const dir = apisDir();
    put(dir, open('a'));
    put(dir, open('b'));
    openDb();
    expect(start(dir).remove('b', dir, { record: 'closing' })).toBe(true);
    engine.deleteAllData();
    expect(rowIds()).toEqual([]);
    expect(removedIds()).toEqual([]);
    closeDb();

    openDb();
    const next = start(dir);
    expect(recorded()).toBe('done');
    expect(rowIds()).toEqual([]);
    expect(next.importNotImported()).toEqual([]);
    expect(next.importWaitsOn()).toEqual([]);
    expect(next.save(open('fresh'), dir).ok).toBe(true);
  });

  it('an engine.db that replaces the wiped one brings its own state: without one the files that came with it are imported, with one it stands', () => {
    const dir = apisDir();
    openDb();
    engine.deleteAllData();
    closeDb();
    // A restore or a migration import swaps the file in; this one was never mapped.
    rmSync(join(lynoxDir, 'engine.db'), { force: true });
    openDb();
    put(dir, open('restored'));
    start(dir);
    expect(rowIds()).toEqual(['restored']);

    engine.deleteAllData();
    closeDb();
    rmSync(join(lynoxDir, 'engine.db'), { force: true });
    openDb();
    cs.setFlatImportState('open', new Date());
    put(dir, open('waiting'));
    start(dir);
    expect(rowIds()).toEqual(['restored', 'waiting']);
  });
});

describe('the profile files a migration import brought', () => {
  /** An instance whose import is recorded `state`, with `left.json` in apis/ from before. */
  const instance = (state: FlatImportState): string => {
    const dir = apisDir();
    put(dir, open('left'));
    openDb();
    cs.setFlatImportState(state, new Date());
    return dir;
  };

  it.each(['done', 'lost'] as const)('recorded %s: only they are imported, the state stays, and the start after reads none of them again', (state) => {
    const dir = instance(state);
    put(dir, open('brought'));
    cs.recordBroughtFlatFiles([{ file: 'brought.json', id: 'brought' }]);
    const read: string[] = [];
    seams.readFile = (path) => { if (path.startsWith(dir)) read.push(path.slice(dir.length + 1)); };
    const store = start(dir);
    expect(rowIds()).toEqual(['brought']);
    expect(recorded()).toBe(state);
    expect(store.importNotImported().map((w) => w.file)).toEqual(state === 'lost' ? ['left.json'] : []);
    start(dir);
    expect(read).toEqual(['brought.json']);
  });

  it('recorded lost: one that is named after no id is not listed as not imported on the start that imports it', () => {
    const dir = instance('lost');
    put(dir, open('brought'), 'other-name.json');
    cs.recordBroughtFlatFiles([{ file: 'other-name.json', id: 'brought' }]);
    const store = start(dir);
    expect(rowIds()).toEqual(['brought']);
    expect(store.importNotImported().map((w) => w.file)).toEqual(['left.json']);
  });

  it('recorded open: they are imported with the files that were waiting, and the import is done', () => {
    const dir = instance('open');
    put(dir, open('brought'));
    cs.recordBroughtFlatFiles([{ file: 'brought.json', id: 'brought' }]);
    start(dir);
    expect(rowIds()).toEqual(['brought', 'left']);
    expect(recorded()).toBe('done');
    expect(cs.broughtFlatFiles().size).toBe(0);
  });

  it('one that does not parse keeps them waiting and is listed; once repaired they are imported', () => {
    const dir = instance('done');
    put(dir, open('good'));
    writeFileSync(join(dir, 'bad.json'), '{');
    cs.recordBroughtFlatFiles([{ file: 'good.json', id: 'good' }, { file: 'bad.json', id: null }]);
    expect(start(dir).importWaitsOn()).toEqual([{ file: 'bad.json', reason: 'malformed', deleteId: 'bad' }]);
    expect(rowIds()).toEqual([]);
    put(dir, open('bad'));
    start(dir);
    expect(rowIds()).toEqual(['bad', 'good']);
  });

  it('a connection removed before comes back with its file; one removed after the import does not', () => {
    const dir = instance('done');
    const seed = new ApiStore();
    seed.setConnectionStore(cs);
    expect(seed.save(open('again'), dir).ok).toBe(true);
    expect(seed.remove('again', dir, { record: 'closing' })).toBe(true);
    put(dir, open('again'));
    cs.recordBroughtFlatFiles([{ file: 'again.json', id: 'again' }]);
    const store = start(dir);
    expect(rowIds()).toEqual(['again']);
    expect(store.remove('again', dir, { record: 'closing' })).toBe(true);
    put(dir, open('again'));
    start(dir);
    expect(rowIds()).toEqual([]);
  });

  it('a full erasure before the next start drops them too', () => {
    const dir = instance('done');
    put(dir, open('brought'));
    cs.recordBroughtFlatFiles([{ file: 'brought.json', id: 'brought' }]);
    engine.deleteAllData();
    start(dir);
    expect(rowIds()).toEqual([]);
  });

  it('while apis/ cannot be listed the import waits on them as an open one does', () => {
    const dir = instance('done');
    cs.recordBroughtFlatFiles([{ file: 'brought.json', id: 'brought' }]);
    seams.readdir = (path) => { if (path === dir) throw eacces(path); };
    expect(start(dir).importWaitsOn()).toEqual([{ file: null, reason: 'undetermined', deleteId: null }]);
  });
});

describe('the log line for a file passed over because its connection was removed', () => {
  it('prints a line break in the file name escaped', () => {
    const dir = apisDir();
    put(dir, open('x'), 'x\n[lynox] forged.json');
    openDb();
    const seed = new ApiStore();
    seed.setConnectionStore(cs);
    expect(seed.save(open('x'), dir).ok).toBe(true);
    expect(seed.remove('x', dir, { record: 'closing' })).toBe(true);
    cs.setFlatImportState('open', new Date());
    const written = vi.mocked(process.stderr.write).mock.calls;
    written.length = 0;
    start(dir);
    const line = written.map(([s]) => String(s)).find((s) => s.includes('the connection with its id was removed'));
    expect(line).toContain('"x\\n[lynox] forged.json"');
    expect(line).not.toContain('\n[lynox]');
  });
});

describe('the import writes its rows and done together', () => {
  it('when recording done fails after the rows were written, neither the rows nor done remain, and the import stays open', () => {
    const dir = apisDir();
    put(dir, open('a'));
    put(dir, open('b'));
    openDb();
    expect(mapState(dir)).toBe('open');
    failWrites('api_flat_import');
    const store = new ApiStore();
    expect(store.importFromDirectoryIfNeeded(dir, cs, 'open')).toBe(0);
    unfailWrites('api_flat_import');
    expect(rowIds()).toEqual([]);
    expect(recorded()).toBe('open');
  });
});

describe('a delete without a row keeps no removed id, and leaves every other file where it is', () => {
  it('api_setup delete of an id whose only file does not parse removes that file by name, keeps no removed id, and the readable file holding the id is imported at the next start', async () => {
    const dir = apisDir();
    writeFileSync(join(dir, 'billing.json'), '{"id": "billing", "na');
    put(dir, open('billing'), 'billing-old.json');
    openDb();
    const store = start(dir);
    expect(recorded()).toBe('open');
    expect(store.importWaitsOn()).toEqual([{ file: 'billing.json', reason: 'malformed', deleteId: 'billing' }]);
    expect(rowIds()).toEqual([]);

    expect(await del(store, 'billing')).toBe('Deleted API profile "billing".');
    expect(removedIds()).toEqual([]);
    expect(existsSync(join(dir, 'billing.json'))).toBe(false);
    expect(existsSync(join(dir, 'billing-old.json'))).toBe(true);

    start(dir);
    expect(rowIds()).toEqual(['billing']);
    expect(recorded()).toBe('done');
  });

  it('removing an id with neither a row nor a file returns false, keeps no removed id, and leaves apis/ as it was', async () => {
    const dir = apisDir();
    put(dir, open('kept'), 'kept-old.json');
    writeFileSync(join(dir, 'broken.json'), '{');
    openDb();
    const store = start(dir);
    const before = readdirSync(dir).sort();
    expect(store.remove('nothing', dir, { record: 'closing' })).toBe(false);
    expect(await del(store, 'nothing')).toBe('API profile "nothing" not found.');
    expect(removedIds()).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(before);
  });
});

describe('the removed ids are seeded from the removal records of the API connections whose row is gone', () => {
  type Rec = { kind: 'erasure' | 'closing'; id: string; cause: string; connectionKind: string; at: string; grant?: string };
  /** engine.db as the version before brought it: without the two tables, with these records and live rows. */
  const before = (records: readonly Rec[], live: readonly string[]): void => {
    openDb();
    const db = engine.getDb();
    db.exec('DROP TABLE api_flat_import; DROP TABLE api_removed_ids; DELETE FROM schema_version WHERE version >= 108;');
    for (const id of live) {
      cs.upsert({ id, kind: 'api', name: id, subjectId: null, direction: 'outbound', configJson: JSON.stringify({ base_url: `https://${id}.example`, description: id, auth: { type: 'none' } }), vaultKeys: [], status: 'active' });
    }
    const insert = db.prepare(`INSERT INTO connection_records (kind, connection_id, history_state, created_at, deadline, cause, connection_kind, revoked_grant)
      VALUES (?, ?, 'not reached', ?, ?, ?, ?, ?)`);
    for (const r of records) insert.run(r.kind, r.id, r.at, r.at, r.cause, r.connectionKind, r.grant ?? null);
    closeDb();
    openDb();
  };

  it('only the owner\'s erasure and closing records of API connections without a live row are seeded, each at its earliest record', () => {
    before([
      { kind: 'erasure', id: 'a', cause: 'owner_delete', connectionKind: 'api', at: '2026-03-02T00:00:00.000Z' },
      { kind: 'closing', id: 'a', cause: 'owner_delete', connectionKind: 'api', at: '2026-03-01T00:00:00.000Z' },
      { kind: 'closing', id: 'b', cause: 'owner_delete', connectionKind: 'api', at: '2026-03-03T00:00:00.000Z' },
      { kind: 'erasure', id: 'c', cause: 'provider_revoked', connectionKind: 'api', at: '2026-03-04T00:00:00.000Z', grant: 'g-c' },
      { kind: 'erasure', id: 'd', cause: 'provider_revoked', connectionKind: 'api', at: '2026-03-05T00:00:00.000Z', grant: 'g-d' },
      { kind: 'closing', id: 'google', cause: 'owner_delete', connectionKind: 'google', at: '2026-03-06T00:00:00.000Z' },
      { kind: 'closing', id: 'e', cause: 'owner_delete', connectionKind: 'api', at: '2026-03-07T00:00:00.000Z' },
    ], ['c', 'e']);
    expect(engine.getDb().prepare('SELECT id, removed_at FROM api_removed_ids ORDER BY id').all()).toEqual([
      { id: 'a', removed_at: '2026-03-01T00:00:00.000Z' },
      { id: 'b', removed_at: '2026-03-03T00:00:00.000Z' },
    ]);
    // The version also writes no state.
    expect(recorded()).toBeNull();
  });

  it('a connection a provider\'s record names is seeded once the owner\'s own removal record names it too', () => {
    before([
      { kind: 'erasure', id: 'd', cause: 'provider_revoked', connectionKind: 'api', at: '2026-03-05T00:00:00.000Z', grant: 'g-d' },
      { kind: 'closing', id: 'd', cause: 'owner_delete', connectionKind: 'api', at: '2026-03-08T00:00:00.000Z' },
    ], []);
    expect(removedIds()).toEqual(['d']);
  });
});
