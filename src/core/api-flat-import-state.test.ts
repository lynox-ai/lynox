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

import { ApiStore, mapFlatImportState, type ApiProfile } from './api-store.js';
import { ConnectionStore, type FlatImportState } from './connection-store.js';
import { EngineDb } from './engine-db.js';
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
const mapState = (dir: string): FlatImportState | null => mapFlatImportState(lynoxDir, dir, engine);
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
    // recorded and this start takes lost.
    seams.readdir = (path) => { if (path === lynoxDir) throw eacces(path); };
    expect(mapState(dir)).toBe('lost');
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

  it('a restore holding the data directory, and a restore lock that cannot be checked, write no state and take lost for the start', () => {
    const dir = apisDir();
    put(dir, open('a'));
    openDb();
    expect(takeRestoreLock('restore', lynoxDir)).toBeNull();
    expect(mapState(dir)).toBe('lost');
    expect(recorded()).toBeNull();
    _resetRestoreLockForTests();

    // A lock file that does not parse, fresh: its holder cannot be checked.
    writeFileSync(join(lynoxDir, RESTORE_LOCK_FILE), 'not a lock');
    expect(mapState(dir)).toBe('lost');
    expect(recorded()).toBeNull();
    rmSync(join(lynoxDir, RESTORE_LOCK_FILE));

    // Control: free, the same directory maps open.
    expect(mapState(dir)).toBe('open');
  });

  it('apis/ that cannot be listed writes no state and takes lost for the start; the next start without the fault maps open', () => {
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

  it('a state that cannot be recorded takes lost for the start and records nothing', () => {
    const dir = apisDir();
    put(dir, open('a'));
    openDb();
    failWrites('api_flat_import');
    expect(mapState(dir)).toBe('lost');
    unfailWrites('api_flat_import');
    expect(recorded()).toBeNull();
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
