import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync,
  symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import ts from 'typescript';
import { parseSource, printed } from '../../tests/helpers/source-calls.js';

// The cleanup pass over the API profile directory (apis/): a file is deleted only on the evidence of
// its own content (a copy of a stored or a removed connection, asked at that moment), exactly the
// inode and the bytes judged; everything else stays and is listed with why. Every case runs through
// the store as the engine does: a real engine.db, its connections, and the pass the store runs.

/** File-system seams for the cases that need a fault or a change at one exact point. */
const seams = vi.hoisted(() => ({
  readdir: null as ((path: string) => void) | null,
  /** Called with the path of every `openSync`, and with its fd once opened. */
  opened: null as ((path: string, fd: number) => void) | null,
  /** Called before every `readSync`, with its fd. */
  read: null as ((fd: number) => void) | null,
  /** Called before every `linkSync`, with its source and its new name. */
  link: null as ((from: string, to: string) => void) | null,
  /** Bytes read from files under `readRoot` (`readSync`). */
  readRoot: '',
  readBytes: 0,
}));

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const fdPaths = new Map<number, string>();
  const readdirSync = ((...args: Parameters<typeof real.readdirSync>) => {
    seams.readdir?.(String(args[0]));
    return real.readdirSync(...args);
  }) as typeof real.readdirSync;
  const openSync = ((...args: Parameters<typeof real.openSync>) => {
    const fd = real.openSync(...args);
    fdPaths.set(fd, String(args[0]));
    seams.opened?.(String(args[0]), fd);
    return fd;
  }) as typeof real.openSync;
  const readSync = ((...args: Parameters<typeof real.readSync>) => {
    seams.read?.(args[0]);
    const n = (real.readSync as (...a: unknown[]) => number)(...args);
    const path = fdPaths.get(args[0]);
    if (seams.readRoot !== '' && path !== undefined && path.startsWith(seams.readRoot)) seams.readBytes += n;
    return n;
  }) as typeof real.readSync;
  const linkSync = ((...args: Parameters<typeof real.linkSync>) => {
    seams.link?.(String(args[0]), String(args[1]));
    real.linkSync(...args);
  }) as typeof real.linkSync;
  return { ...real, default: { ...real, readdirSync, openSync, readSync, linkSync }, readdirSync, openSync, readSync, linkSync };
});

vi.mock('node:dns/promises', () => ({
  default: { lookup: vi.fn().mockResolvedValue([{ address: '1.2.3.4', family: 4 }]) },
}));

let lynoxDir = '';
vi.mock('./config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./config.js')>()),
  getLynoxDir: () => lynoxDir,
}));

import { ApiStore, mapFlatImportState, flatFilesLeftNotice, type ApiProfile, type FlatImportStart } from './api-store.js';
import { ConnectionStore, type FlatImportState } from './connection-store.js';
import { EngineDb } from './engine-db.js';
import { RESTORE_LOCK_FILE, _resetRestoreLockForTests, takeRestoreLock } from './restore-lock.js';
import { flatPassSeams, flatLeftRowStale, leftCodeOf } from './flat-file-cleanup.js';
import { apiSetupTool } from '../tools/builtin/api-setup.js';

const dirs: string[] = [];
const engines: EngineDb[] = [];
let engine: EngineDb;
let cs: ConnectionStore;

const openDb = (): EngineDb => {
  engine = new EngineDb(join(lynoxDir, 'engine.db'), '', { onCorruption: 'recreate' });
  engines.push(engine);
  cs = new ConnectionStore(engine);
  return engine;
};

beforeEach(() => {
  lynoxDir = mkdtempSync(join(tmpdir(), 'lynox-flat-cleanup-'));
  dirs.push(lynoxDir);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  seams.readdir = null;
  seams.opened = null;
  seams.read = null;
  seams.link = null;
  seams.readRoot = '';
  seams.readBytes = 0;
  flatPassSeams.beforeRename = undefined;
  flatPassSeams.afterUnlink = undefined;
  flatPassSeams.beforeRmdir = undefined;
  vi.restoreAllMocks();
  _resetRestoreLockForTests();
  for (const e of engines.splice(0)) { try { e.close(); } catch { /* closed by the test */ } }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ackFor = (...hosts: string[]) => ({ accepted: true as const, hosts, accepted_at: '2026-10-18T00:00:00.000Z' });
const open = (id: string): ApiProfile => ({
  id, name: id, base_url: `https://${id}.example/v1`, description: id, auth: { type: 'none' }, custom_endpoint_ack: ackFor(`${id}.example`),
});
const apisDir = (): string => {
  const d = join(lynoxDir, 'apis');
  mkdirSync(d, { recursive: true });
  return d;
};
/** A file holding a profile with the id `id`, as JSON text. */
const put = (dir: string, id: string, file = `${id}.json`): string => {
  const path = join(dir, file);
  writeFileSync(path, JSON.stringify({ ...open('p'), id }));
  return path;
};
const SENTINEL = '.imported-to-connections';
const PENDING = '.import-pending';
const mark = (dir: string, name: string): void => writeFileSync(join(dir, name), '2026-01-01T00:00:00.000Z\n');
const outside = (): string => mkdtempSync(join(lynoxDir, 'outside-'));

/** Rows: `live` stored, `removed` stored and removed (its id kept). */
const seed = (live: readonly string[], removed: readonly string[] = []): void => {
  const s = new ApiStore();
  s.setConnectionStore(cs);
  for (const id of [...live, ...removed]) expect(s.save(open(id)).ok).toBe(true);
  for (const id of removed) expect(s.remove(id, undefined, { record: 'closing' })).toBe(true);
};

/** A store wired as the boot wires it, with the pass configured for `startState`. No pass has run yet. */
const storeFor = (dir: string, startState: FlatImportStart | null, conn: ConnectionStore | null = cs): ApiStore => {
  const store = new ApiStore();
  if (conn !== null) {
    store.loadFromConnections(conn);
    store.setConnectionStore(conn);
  }
  store.configureFlatFilePass({ apisDir: dir, dataDir: lynoxDir, startState, engine: { path: engine.path, openedIno: engine.openedIno } });
  return store;
};
/** One pass with the import recorded `state` (and the start going by it). */
const passWith = (dir: string, state: FlatImportState = 'done'): ApiStore => {
  cs.setFlatImportState(state, new Date());
  const store = storeFor(dir, state);
  store.flatFilesPass();
  return store;
};
/** The entries the last pass left, each as `[name, reason]`. */
const left = (store: ApiStore): Array<[string, string]> => (store.flatFilesLeft()?.entries ?? []).map((e) => [JSON.parse(e.name) as string, e.reason]);
const names = (dir: string): string[] => readdirSync(dir).sort();
const rowIds = (): string[] => (engine.getDb().prepare("SELECT id FROM connections WHERE kind = 'api' ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);
const removedIds = (): string[] => (engine.getDb().prepare('SELECT id FROM api_removed_ids ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);
const recorded = (): string | null => cs.flatImportState();

/** A start as the engine's boot runs it: the state mapped, the import, the store wired, then the pass. */
const start = (dir: string): ApiStore => {
  const state = mapFlatImportState(lynoxDir, dir, engine);
  const store = new ApiStore();
  store.importFromDirectoryIfNeeded(dir, cs, state);
  store.loadFromConnections(cs);
  store.setConnectionStore(cs);
  store.configureFlatFilePass({ apisDir: dir, dataDir: lynoxDir, startState: state, engine: { path: engine.path, openedIno: engine.openedIno } });
  store.flatFilesPass();
  return store;
};
const deleteVia = (store: ApiStore, id: string, sweep: () => void = () => { store.flatFilesPass(); }): Promise<string> => apiSetupTool.handler({ action: 'delete', id } as never, {
  principal: { kind: 'owner' },
  sessionCounters: { httpRequests: 0 },
  secretStore: null,
  promptUser: () => Promise.resolve('allow'),
  getAvailableTools: () => [{ definition: { name: 'api_setup' } }],
  toolContext: { apiStore: store, secretReleases: null, mandateEnds: null, userConfig: {}, tools: [], allowedWildcards: [], hourlyRateLimit: Infinity, dailyRateLimit: Infinity, connectionErasureSweep: sweep },
} as never) as Promise<string>;

describe('what the pass deletes, and what it keeps', () => {
  it('a copy of a stored and of a removed connection goes; a file of an unknown id stays, listed with its reason, and the row records it', () => {
    const dir = apisDir();
    openDb();
    seed(['a'], ['b']);
    put(dir, 'a');
    put(dir, 'b');
    put(dir, 'z');
    const store = passWith(dir);
    expect(names(dir)).toEqual(['z.json']);
    expect(left(store)).toEqual([['z.json', 'unknown_id']]);
    expect(rowIds()).toEqual(['a']);
    expect(removedIds()).toEqual(['b']);
    expect(cs.flatLeft()).toEqual({ count: 1, code: 'unrecognised' });
  });

  it('a file the import cannot read stays and is listed unreadable', () => {
    const dir = apisDir();
    openDb();
    seed(['a']);
    const path = put(dir, 'a');
    seams.opened = (p) => { if (p === path) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };
    const store = passWith(dir, 'open');
    seams.opened = null;
    expect(existsSync(path)).toBe(true);
    expect(left(store)).toEqual([['a.json', 'unreadable']]);
  });

  it('with the import open, a broken file stays and keeps the import waiting whatever its name, while a valid copy of a removed id goes', async () => {
    const dir = apisDir();
    openDb();
    seed([], ['billing']);
    writeFileSync(join(dir, 'billing.json'), '{"id": "bill');
    put(dir, 'billing', 'billing-old.json');
    cs.setFlatImportState('open', new Date());
    const store = start(dir);
    expect(names(dir)).toEqual(['billing.json']);
    expect(left(store)).toEqual([['billing.json', 'not_json']]);
    expect(store.importWaitsOn().map((w) => w.file)).toEqual(['billing.json']);
    expect(rowIds()).toEqual([]);
    expect(await deleteVia(store, 'nothing-here')).toContain('not found');
  });

  it('a delete without a row writes no removed id and deletes the broken file by name; the next start imports the valid one, and its cleanup deletes that copy', async () => {
    const dir = apisDir();
    openDb();
    writeFileSync(join(dir, 'billing.json'), '{"id": "bill');
    put(dir, 'billing', 'billing-old.json');
    cs.setFlatImportState('open', new Date());
    const old = join(dir, 'billing-old.json');
    const store = start(dir);
    // All or nothing: the broken file holds the valid one back, and no row names it yet.
    expect(store.importWaitsOn().map((w) => w.file)).toEqual(['billing.json']);
    expect(left(store)).toEqual([['billing-old.json', 'unknown_id'], ['billing.json', 'not_json']]);
    await deleteVia(store, 'billing');
    expect(removedIds()).toEqual([]);
    expect(names(dir)).toEqual(['billing-old.json']);

    start(dir);
    expect(rowIds()).toEqual(['billing']);
    expect(existsSync(old)).toBe(false);
    expect(removedIds()).toEqual([]);
  });
});

describe('a start in lost', () => {
  it('the boot\'s pass deletes a copy of a stored and of a removed connection and lists the rest; a new profile is saved; the owner\'s discard of the rest ends lost', () => {
    const dir = apisDir();
    openDb();
    seed(['a'], ['r']);
    put(dir, 'a', 'copy.json');
    put(dir, 'r');
    put(dir, 'z');
    cs.setFlatImportState('lost', new Date());
    const store = start(dir);
    expect(names(dir)).toEqual(['z.json']);
    expect(left(store)).toEqual([['z.json', 'unknown_id']]);
    expect(store.saveRefusal(open('fresh'))).toBeNull();
    expect(store.save(open('fresh')).ok).toBe(true);
    expect(store.discardFlatFiles(1)).toEqual({ kind: 'done', removed: 1 });
    expect(existsSync(dir)).toBe(false);
    expect(recorded()).toBe('done');
    expect(store.flatFilesLeft()).toBeNull();
  });
});

describe('entries the pass does not read as files', () => {
  const hostile = (dir: string): { target: string } => {
    const big = join(dir, 'a.json');
    writeFileSync(big, '');
    truncateSync(big, 2 * 1024 * 1024 * 1024);
    execFileSync('mkfifo', [join(dir, 'b.json')]);
    const elsewhere = outside();
    const target = put(elsewhere, 'a', 'target.json');
    symlinkSync(target, join(dir, 'c.json'));
    mkdirSync(join(dir, 'd'));
    return { target };
  };

  it('with the import done: a huge file, a FIFO, a link to a profile outside and a directory are kept and listed, nothing hangs, and the link\'s target stays', () => {
    const dir = apisDir();
    openDb();
    seed(['a']);
    const { target } = hostile(dir);
    const before = readFileSync(target);
    seams.readRoot = lynoxDir;
    const store = passWith(dir);
    expect(seams.readBytes).toBe(0);
    expect(left(store)).toEqual([['a.json', 'too_large'], ['b.json', 'not_a_file'], ['c.json', 'not_a_file'], ['d', 'not_a_file']]);
    expect(names(dir)).toEqual(['a.json', 'b.json', 'c.json', 'd']);
    expect(readFileSync(target)).toEqual(before);
  }, 30_000);

  it('with the import open: the start reaches the pass, imports nothing from the link\'s target, and waits on the three files as unread', () => {
    const dir = apisDir();
    openDb();
    hostile(dir);
    cs.setFlatImportState('open', new Date());
    const store = start(dir);
    expect(rowIds()).toEqual([]);
    expect(store.importWaitsOn().map((w) => [w.file, w.reason])).toEqual([['a.json', 'unread'], ['b.json', 'unread'], ['c.json', 'unread']]);
    expect(left(store).map(([n]) => n)).toEqual(['a.json', 'b.json', 'c.json', 'd']);
  }, 30_000);
});

describe('exactly the file judged', () => {
  it('a file swapped for another between the judgement and the rename is not deleted: it is back, listed changed', () => {
    const dir = apisDir();
    openDb();
    seed(['x']);
    const path = put(dir, 'x');
    // A whole second, so that the swap below restores the mtime exactly (a Date carries no sub-ms part).
    utimesSync(path, 1_700_000_000, 1_700_000_000);
    flatPassSeams.beforeRename = (p) => {
      if (p !== path) return;
      // Same bytes and mtime, another inode.
      const st = statSync(p);
      const copy = join(dir, 'swap.tmp');
      writeFileSync(copy, readFileSync(p));
      utimesSync(copy, st.atime, st.mtime);
      renameSync(copy, p);
    };
    const store = passWith(dir);
    const kept = names(dir);
    expect(kept.length).toBe(1);
    expect(kept[0] === 'x.json' || kept[0]!.startsWith('.lynox-del-')).toBe(true);
    expect(left(store)).toEqual([['x.json', 'changed']]);
  });

  it('a file that grows while it is read is not deleted, listed changed', () => {
    const dir = apisDir();
    openDb();
    seed(['x']);
    const path = put(dir, 'x');
    let fdOf = -1;
    let grown = false;
    seams.opened = (p, fd) => { if (p === path) fdOf = fd; };
    seams.read = (fd) => { if (fd === fdOf && !grown) { grown = true; appendFileSync(path, ' '); } };
    const store = passWith(dir);
    expect(existsSync(path)).toBe(true);
    expect(left(store)).toEqual([['x.json', 'changed']]);
  });

  it('a file rewritten in place to another size between the judgement and the rename is put back, listed changed', () => {
    const dir = apisDir();
    openDb();
    seed(['x']);
    const path = put(dir, 'x');
    const ino = statSync(path).ino;
    flatPassSeams.beforeRename = (p) => { if (p === path) writeFileSync(p, JSON.stringify({ id: 'y' })); };
    const store = passWith(dir);
    expect(names(dir)).toEqual(['x.json']);
    expect(statSync(path).ino).toBe(ino);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ id: 'y' });
    expect(left(store)).toEqual([['x.json', 'changed']]);
  });

  it('a file rewritten in place to the same size with its old mtime is caught by the byte compare, listed changed', () => {
    const dir = apisDir();
    openDb();
    seed(['x']);
    const path = put(dir, 'x');
    // A whole second, so that the rewrite below restores the mtime exactly (a Date carries no sub-ms part).
    utimesSync(path, 1_700_000_000, 1_700_000_000);
    flatPassSeams.beforeRename = (p) => {
      if (p !== path) return;
      const st = statSync(p);
      expect(st.mtimeMs).toBe(1_700_000_000_000);
      const was = readFileSync(p, 'utf8');
      // Same length: the id `x` becomes `y`.
      writeFileSync(p, was.replace('"id":"x"', '"id":"y"'));
      utimesSync(p, st.atime, st.mtime);
    };
    const store = passWith(dir);
    expect(names(dir)).toEqual(['x.json']);
    expect(JSON.parse(readFileSync(path, 'utf8')).id).toBe('y');
    expect(left(store)).toEqual([['x.json', 'changed']]);
    // A real change in the file is a reason of its content: the pass records unrecognised.
    expect(store.flatFilesLeft()?.code).toBe('unrecognised');
  });

  it('a file with a second name outside apis/ is not deleted: listed hardlink, both names with the same bytes', () => {
    const dir = apisDir();
    openDb();
    seed(['x']);
    const path = put(dir, 'x');
    const twin = join(outside(), 'twin.json');
    linkSync(path, twin);
    const store = passWith(dir);
    expect(left(store)).toEqual([['x.json', 'hardlink']]);
    expect(readFileSync(twin)).toEqual(readFileSync(path));
  });

  it('an id is compared byte for byte: near-forms are invalid and kept; every copy holding the exact id goes, whatever its name', () => {
    const dir = apisDir();
    openDb();
    seed(['shop']);
    const near = ['Shop', ' shop', 'shop ', '\u0455hop', 'shop\u0000'];
    near.forEach((id, i) => { put(dir, id, `near-${String(i)}.json`); });
    put(dir, 'shop', 'one.json');
    put(dir, 'shop', 'two.json');
    put(dir, 'shop', 'X.json');
    put(dir, 'y', 'shop.json');
    const store = passWith(dir);
    expect(names(dir)).toEqual([...near.map((_, i) => `near-${String(i)}.json`), 'shop.json']);
    expect(left(store)).toEqual([...near.map((_, i) => [`near-${String(i)}.json`, 'invalid_id']), ['shop.json', 'unknown_id']]);
  });
});

describe('a pass that cannot look, or may not delete', () => {
  it('a listing that fails deletes nothing and records its code', () => {
    const dir = apisDir();
    openDb();
    seed(['a']);
    put(dir, 'a');
    seams.readdir = (p) => { if (p === dir) throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
    const store = passWith(dir);
    seams.readdir = null;
    expect(names(dir)).toEqual(['a.json']);
    expect(cs.flatLeft()).toEqual({ count: 0, code: 'EIO' });
    expect(store.flatFilesPass()).toMatchObject({ listed: true, entries: 0 });
  });

  it('markers that hold what the builds wrote go beside a state row; one holding something else or with a second name stays; without a state row both stay', () => {
    const dir = apisDir();
    openDb();
    writeFileSync(join(dir, PENDING), JSON.stringify(open('a')));
    mark(dir, SENTINEL);
    linkSync(join(dir, SENTINEL), join(outside(), 'twin'));
    put(dir, 'z');
    let store = passWith(dir);
    expect(left(store)).toEqual([[PENDING, 'marker_unexpected'], [SENTINEL, 'hardlink'], ['z.json', 'unknown_id']]);

    const bare = mkdtempSync(join(lynoxDir, 'bare-'));
    mark(bare, SENTINEL);
    engine.getDb().prepare('DELETE FROM api_flat_import').run();
    store = storeFor(bare, null);
    store.flatFilesPass();
    expect(names(bare)).toEqual([SENTINEL]);
    expect(left(store)).toEqual([[SENTINEL, 'marker_unexpected']]);
  });

  it('a directory holding only the two markers, beside a state row: both go, and so does the directory', () => {
    const dir = apisDir();
    openDb();
    mark(dir, SENTINEL);
    mark(dir, PENDING);
    const store = passWith(dir);
    expect(existsSync(dir)).toBe(false);
    expect(store.flatFilesLeft()).toBeNull();
  });

  it.each<[string, () => { conn: ConnectionStore | null; state: FlatImportStart | null; end?: () => void }, string]>([
    ['no store of connections', () => ({ conn: null, state: 'done' }), 'no_store'],
    ['a restore holds the lock', () => { expect(takeRestoreLock('restore', lynoxDir)).toBeNull(); return { conn: cs, state: 'done' }; }, 'restore_lock'],
    ['the lock cannot be checked', () => { writeFileSync(join(lynoxDir, RESTORE_LOCK_FILE), 'not a lock'); return { conn: cs, state: 'done' }; }, 'restore_lock'],
    ['the start could not tell where the import stands', () => ({ conn: cs, state: 'unknown' }), 'state_unknown'],
  ])('%s: nothing is deleted, and the gate is the code', (_what, setUp, code) => {
    const dir = apisDir();
    openDb();
    seed(['a']);
    put(dir, 'a');
    cs.setFlatImportState('done', new Date());
    const { conn, state } = setUp();
    const store = storeFor(dir, state, conn);
    expect(store.flatFilesPass()).toMatchObject({ code });
    expect(names(dir)).toEqual(['a.json']);
    if (conn !== null) expect(cs.flatLeft()).toEqual({ count: 1, code });
    if (code === 'restore_lock') expect(flatFilesLeftNotice(store.flatFilesLeft()!)).toContain(RESTORE_LOCK_FILE);
  });

  it('a lock taken after the first deletion stops the pass: the second copy stays', () => {
    const dir = apisDir();
    openDb();
    seed(['a', 'b']);
    put(dir, 'a');
    put(dir, 'b');
    flatPassSeams.afterUnlink = () => { expect(takeRestoreLock('restore', lynoxDir)).toBeNull(); };
    const store = passWith(dir);
    expect(names(dir)).toEqual(['b.json']);
    expect(left(store)).toEqual([['b.json', 'restore_lock']]);
    expect(cs.flatLeft()).toEqual({ count: 1, code: 'restore_lock' });
  });

  it('engine.db replaced after the first deletion stops the pass: the second copy stays', () => {
    const dir = apisDir();
    openDb();
    seed(['a', 'b']);
    put(dir, 'a');
    put(dir, 'b');
    const other = join(lynoxDir, 'other.db');
    new EngineDb(other, '', { onCorruption: 'recreate' }).close();
    flatPassSeams.afterUnlink = () => { renameSync(other, join(lynoxDir, 'engine.db')); };
    cs.setFlatImportState('done', new Date());
    const store = storeFor(dir, 'done');
    expect(store.flatFilesPass()).toMatchObject({ code: 'engine_replaced' });
    expect(names(dir)).toEqual(['b.json']);
  });

  it('in lost: a file written into the emptied directory before its removal stays with the directory and the state; without it the directory goes and lost ends', () => {
    const dir = apisDir();
    openDb();
    seed(['a']);
    put(dir, 'a');
    flatPassSeams.beforeRmdir = () => { put(dir, 'z', 'new.json'); };
    passWith(dir, 'lost');
    expect(names(dir)).toEqual(['new.json']);
    expect(recorded()).toBe('lost');

    flatPassSeams.beforeRmdir = undefined;
    rmSync(join(dir, 'new.json'));
    put(dir, 'a');
    passWith(dir, 'lost');
    expect(existsSync(dir)).toBe(false);
    expect(recorded()).toBe('done');
  });

  it('twenty files of 1 MiB: the pass reads at most 16 MiB, deletes nothing, and records too_many', () => {
    const dir = apisDir();
    openDb();
    for (let i = 0; i < 20; i++) {
      const id = `u${String(i)}`;
      const head = JSON.stringify({ id, pad: '' }).length;
      writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, pad: 'x'.repeat(1024 * 1024 - head) }));
    }
    seams.readRoot = dir;
    const store = passWith(dir);
    expect(seams.readBytes).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(names(dir).length).toBe(20);
    expect(cs.flatLeft()?.code).toBe('too_many');
    expect(store.flatFilesLeft()?.code).toBe('too_many');
  });

  it('in lost with a stale lock file: nothing is deleted, and both entries are listed with their reasons; without a store both are listed and the code is no_store', () => {
    const dir = apisDir();
    openDb();
    seed(['a']);
    put(dir, 'a');
    put(dir, 'z');
    writeFileSync(join(lynoxDir, RESTORE_LOCK_FILE), 'not a lock');
    const store = passWith(dir, 'lost');
    expect(names(dir)).toEqual(['a.json', 'z.json']);
    expect(left(store)).toEqual([['a.json', 'restore_lock'], ['z.json', 'unknown_id']]);
    expect(cs.flatLeft()?.code).toBe('restore_lock');

    rmSync(join(lynoxDir, RESTORE_LOCK_FILE));
    const bare = storeFor(dir, 'lost', null);
    bare.flatFilesPass();
    expect(left(bare)).toEqual([['a.json', 'unknown_id'], ['z.json', 'unknown_id']]);
    expect(bare.flatFilesLeft()?.code).toBe('no_store');
  });
});

describe('quarantine names', () => {
  const Q = (hex: string): string => `.lynox-del-${hex.padEnd(24, '0')}`;

  it('a quarantine name on the same inode as a copy: both stand, both hardlink; two quarantine names on one inode likewise; the owner\'s discard removes them', () => {
    const dir = apisDir();
    openDb();
    seed(['x']);
    const path = put(dir, 'x');
    linkSync(path, join(dir, Q('a')));
    let store = passWith(dir);
    expect(left(store)).toEqual([[Q('a'), 'hardlink'], ['x.json', 'hardlink']]);
    expect(readFileSync(join(dir, Q('a')))).toEqual(readFileSync(path));

    rmSync(path);
    linkSync(join(dir, Q('a')), join(dir, Q('b')));
    store = passWith(dir);
    expect(left(store)).toEqual([[Q('a'), 'hardlink'], [Q('b'), 'hardlink']]);
    expect(store.discardFlatFiles(2)).toEqual({ kind: 'done', removed: 2 });
    expect(existsSync(dir)).toBe(false);
  });

  it('a quarantine name holding the marker form goes beside a state row, and stays without one', () => {
    const dir = apisDir();
    openDb();
    mark(dir, Q('c'));
    passWith(dir);
    expect(existsSync(dir)).toBe(false);

    const again = apisDir();
    mark(again, Q('c'));
    engine.getDb().prepare('DELETE FROM api_flat_import').run();
    const store = storeFor(again, null);
    store.flatFilesPass();
    expect(names(again)).toEqual([Q('c')]);
  });

  it('with the import open, a quarantine name holding a valid profile is a wait, and nothing is imported', () => {
    const dir = apisDir();
    openDb();
    put(dir, 'q', Q('d'));
    cs.setFlatImportState('open', new Date());
    const store = start(dir);
    expect(rowIds()).toEqual([]);
    expect(store.importWaitsOn().map((w) => [w.file, w.reason])).toEqual([[Q('d'), 'unread']]);
  });
});

describe('apis/ that is no directory', () => {
  it('a link to a directory outside: nothing read or deleted, not_a_file, and the discard is refused; the target is intact', () => {
    openDb();
    seed(['a']);
    const target = outside();
    put(target, 'a');
    mkdirSync(join(target, 'sub'));
    writeFileSync(join(target, 'sub', 'f'), 'kept');
    const dir = join(lynoxDir, 'apis');
    symlinkSync(target, dir);
    const store = passWith(dir);
    expect(cs.flatLeft()?.code).toBe('not_a_file');
    // Its own notice: no entry count and no discard, which refuses it.
    const notice = flatFilesLeftNotice(store.flatFilesLeft()!);
    expect(notice).toContain('is itself no directory');
    expect(notice).not.toMatch(/discard|holds one entry/);
    expect(store.discardFlatFiles(2)).toEqual({ kind: 'not_a_file' });
    expect(names(target)).toEqual(['a.json', 'sub']);
    expect(readFileSync(join(target, 'sub', 'f'), 'utf8')).toBe('kept');
  });
});

describe('the notice for entries kept for the lock', () => {
  it('names the lock whenever an entry is kept for it, also when another code won', () => {
    const left = (code: string, reason: 'restore_lock' | 'unknown_id') => flatFilesLeftNotice({ count: 1, code, entries: [{ name: '"a.json"', reason }], importOpen: false });
    expect(left('restore_lock', 'restore_lock')).toContain(RESTORE_LOCK_FILE);
    expect(left('EIO', 'restore_lock')).toContain(RESTORE_LOCK_FILE);
    expect(left('unrecognised', 'unknown_id')).not.toContain(RESTORE_LOCK_FILE);
  });
  it('states the rule under the lock and claims nothing about what an earlier part of the pass removed', () => {
    // The pass checks the lock before each delete, so copies handled before the lock came may be gone.
    const notice = flatFilesLeftNotice({ count: 1, code: 'restore_lock', entries: [{ name: '"a.json"', reason: 'restore_lock' }], importOpen: false });
    expect(notice).toContain(` A restore or a migration import may hold the data directory. While it is held, lynox removes nothing in the API profile directory on its own. If none is running, the file ${RESTORE_LOCK_FILE} in the data directory is left from one that stopped.`);
    expect(notice).not.toContain('removed nothing there');
  });
  it('keeps the byte-limit sentence when the pass also kept an entry for the lock', () => {
    const notice = flatFilesLeftNotice({ count: 1, code: 'too_many', entries: [{ name: '"a.json"', reason: 'restore_lock' }], importOpen: false });
    expect(notice).toContain(RESTORE_LOCK_FILE);
    expect(notice).toContain('more than lynox reads at a time');
  });
});

describe('every pass judges afresh', () => {
  it('a copy kept under a lock goes once the lock is freed; one kept as hardlink goes once the second name is gone; an unknown id rewritten to a removed id goes', () => {
    const dir = apisDir();
    openDb();
    seed(['a', 'b'], ['r']);
    put(dir, 'a');
    cs.setFlatImportState('done', new Date());
    const store = storeFor(dir, 'done');
    expect(takeRestoreLock('restore', lynoxDir)).toBeNull();
    store.flatFilesPass();
    expect(left(store)).toEqual([['a.json', 'restore_lock']]);
    _resetRestoreLockForTests();
    store.flatFilesPass();
    expect(existsSync(join(dir, 'a.json'))).toBe(false);

    // The directory went with its last entry.
    const b = put(apisDir(), 'b');
    const twin = join(outside(), 'twin');
    linkSync(b, twin);
    store.flatFilesPass();
    expect(left(store)).toEqual([['b.json', 'hardlink']]);
    unlinkSync(twin);
    store.flatFilesPass();
    expect(existsSync(b)).toBe(false);

    const z = join(apisDir(), 'z.json');
    writeFileSync(z, JSON.stringify({ id: 'z' }));
    store.flatFilesPass();
    expect(left(store)).toEqual([['z.json', 'unknown_id']]);
    const st = statSync(z);
    writeFileSync(z, JSON.stringify({ id: 'r' }));
    utimesSync(z, st.atime, st.mtime);
    store.flatFilesPass();
    expect(existsSync(z)).toBe(false);
  });
});

describe('the code an error is recorded with', () => {
  it('a file-system code is kept; a code of another form, or none, is error', () => {
    expect(leftCodeOf(Object.assign(new Error('x'), { code: 'EACCES' }))).toBe('EACCES');
    expect(leftCodeOf(Object.assign(new Error('x'), { code: 'ERR_INVALID_ARG_TYPE' }))).toBe('error');
    expect(leftCodeOf(new Error('no code'))).toBe('error');
    expect(leftCodeOf('a string')).toBe('error');
  });
});

describe('the one deletion of the cleanup module', () => {
  const SRC = join(import.meta.dirname, '..');
  const source = (rel: string): ts.SourceFile => parseSource(readFileSync(join(SRC, rel), 'utf8'), join(SRC, rel));
  /** Every call of `callee` in `file`, with the name of the function it sits in. */
  const calls = (file: ts.SourceFile, callee: string): Array<{ fn: string; call: ts.CallExpression }> => {
    const out: Array<{ fn: string; call: ts.CallExpression }> = [];
    const visit = (node: ts.Node, fn: string): void => {
      let inFn = fn;
      if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name !== undefined && ts.isIdentifier(node.name)) inFn = node.name.text;
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === callee) out.push({ fn: inFn, call: node });
      ts.forEachChild(node, (c) => { visit(c, inFn); });
    };
    visit(file, '');
    return out;
  };

  it('every unlinkSync there takes the quarantine and follows the check in the same function; no rmSync; rmdirSync without options', () => {
    const file = source('core/flat-file-cleanup.ts');
    const unlinks = calls(file, 'unlinkSync');
    expect(unlinks.length).toBeGreaterThan(0);
    for (const { fn, call } of unlinks) {
      expect(fn).toBe('deleteJudged');
      expect(call.arguments.map((a) => printed(a, file))).toEqual(['quarantine']);
    }
    const judged = printed(file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === 'deleteJudged')!, file);
    const check = judged.indexOf('quarantineHolds(quarantine, st, bytes)');
    expect(check).toBeGreaterThan(0);
    for (const at of [...judged.matchAll(/unlinkSync\(/g)].map((m) => m.index)) expect(at).toBeGreaterThan(check);
    expect(calls(file, 'rmSync')).toEqual([]);
    expect(calls(file, 'rmdirSync').map(({ call }) => call.arguments.length)).toEqual([1]);
  });

  it('the control plane\'s read takes every count and day from one transaction', () => {
    const file = source('core/containment-erasure.ts');
    const fn = file.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === 'storeErasureFilesStatus');
    expect(fn?.body).toBeDefined();
    const stmts = fn!.body!.statements;
    // One statement: `return db.transaction(() => { … })();`
    expect(stmts.length).toBe(1);
    const ret = stmts[0]!;
    expect(ts.isReturnStatement(ret)).toBe(true);
    const outer = (ret as ts.ReturnStatement).expression;
    expect(outer !== undefined && ts.isCallExpression(outer) && ts.isCallExpression(outer.expression)).toBe(true);
    const tx = (outer as ts.CallExpression).expression as ts.CallExpression;
    expect(tx.expression.getText(file)).toBe('db.transaction');
    const body = tx.arguments[0]!;
    expect(ts.isArrowFunction(body) || ts.isFunctionExpression(body)).toBe(true);
    // Every read, and every field of the answer, is inside that callback.
    const inside = body.getText(file);
    expect(fn!.getText(file).split('.prepare(').length).toBe(inside.split('.prepare(').length);
    expect(inside.split('.prepare(').length - 1).toBe(5);
    for (const key of ['held:', 'since:', 'runs:', 'open_runs:', 'open_since:', 'open_set:', 'left_count:', 'left_code:', 'done,']) expect(inside, key).toContain(key);
  });

  it('the erasure sweep runs the cleanup and the resume of runs held at files before it resumes the open runs', () => {
    const file = source('core/engine.ts');
    let sweep = '';
    const visit = (node: ts.Node): void => {
      if (ts.isMethodDeclaration(node) && node.name.getText(file) === 'sweepConnectionErasures') sweep = printed(node, file);
      else ts.forEachChild(node, visit);
    };
    visit(file);
    const cleanup = sweep.indexOf('sweepFlatFiles(');
    expect(cleanup).toBeGreaterThan(0);
    expect(cleanup).toBeLessThan(sweep.indexOf('resumeOpen('));
    const erasure = source('core/containment-erasure.ts');
    const helper = printed(erasure.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === 'sweepFlatFiles')!, erasure);
    expect(helper).toMatch(/flatFilesPass\(\)/);
    expect(helper).toMatch(/resumeHeldAtFiles\(\)/);
  });

  it('outside it, the unlink and rm sites of the profile store are exactly the by-id unlink of the file fallback, the owner\'s by-name delete, and the owner\'s discard', () => {
    const file = source('core/api-store.ts');
    const sites = [...calls(file, 'unlinkSync'), ...calls(file, 'rmSync'), ...calls(file, 'rmdirSync')].map((c) => c.fn).sort();
    expect(sites).toEqual(['_unlinkProfileFile', 'discardFlatFiles', 'discardFlatFiles', 'unregister']);
    // The full data erasure removes the data directory's entries through its own scan.
    expect(readFileSync(join(SRC, 'server/http-api.ts'), 'utf8')).toMatch(/const files = removeOwedEntries\(scan,/);
  });
});

describe('who sees what the pass kept, and what the pass records when it cannot tell', () => {
  const listAs = (store: ApiStore, principal: unknown): Promise<string> =>
    apiSetupTool.handler({ action: 'list' } as never, { principal, toolContext: { apiStore: store } } as never) as Promise<string>;

  it('api_setup list names the kept entries to the owner only; a person with access gets the count without the names', async () => {
    const dir = apisDir();
    openDb();
    put(dir, 'stranger', 'kept-entry-name.json');
    const store = passWith(dir);
    expect(left(store)).toEqual([['kept-entry-name.json', 'unknown_id']]);
    const owner = await listAs(store, { kind: 'owner' });
    expect(owner).toContain('kept-entry-name.json');
    expect(owner).toContain('holds one entry');
    const mandate = await listAs(store, { kind: 'mandate', email: 'setup@example.org', mandateId: 'M-1' });
    expect(mandate).toContain('holds one entry');
    expect(mandate).not.toContain('kept-entry-name');
  });

  it('a store never told its directory does not answer the directory is empty', () => {
    openDb();
    const store = new ApiStore();
    store.setConnectionStore(cs);
    expect(store.flatFilesPass()).toEqual({ listed: false, gated: 'no_store', entries: 0, code: 'no_store' });
  });

  it('a read that fails for a reason of the process (EMFILE) records that code, not unrecognised', () => {
    const dir = apisDir();
    openDb();
    seed(['a']);
    const path = put(dir, 'a');
    put(dir, 'stranger', 'z.json');
    seams.opened = (p) => { if (p === path) throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' }); };
    const store = passWith(dir);
    expect(names(dir)).toEqual(['a.json', 'z.json']);
    expect(left(store)).toEqual([['a.json', 'unreadable'], ['z.json', 'unknown_id']]);
    expect(store.flatFilesLeft()?.code).toBe('EMFILE');
    expect(cs.flatLeft()).toMatchObject({ count: 2, code: 'EMFILE' });
  });

  it('a read refused for the entry itself (EACCES) stays a reason of the entry: unrecognised', () => {
    const dir = apisDir();
    openDb();
    const path = put(dir, 'stranger', 'z.json');
    seams.opened = (p) => { if (p === path) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); };
    const store = passWith(dir);
    expect(store.flatFilesLeft()?.code).toBe('unrecognised');
  });

  it('a pass whose result could not be recorded marks the row stale until a later pass records again', () => {
    const dir = apisDir();
    openDb();
    put(dir, 'stranger', 'z.json');
    passWith(dir);
    expect(flatLeftRowStale()).toBe(false);
    const write = vi.spyOn(ConnectionStore.prototype, 'setFlatLeft').mockImplementation(() => { throw new Error('SQLITE_BUSY'); });
    passWith(dir);
    expect(flatLeftRowStale()).toBe(true);
    write.mockRestore();
    passWith(dir);
    expect(flatLeftRowStale()).toBe(false);
  });
});

describe('a check the process could not finish is no change in the file', () => {
  const quarantined = (p: string): boolean => basename(p).startsWith('.lynox-del-');
  const fault = (code: string): Error => Object.assign(new Error(code), { code });

  it('the re-read of the quarantine failing with EIO: the entry is back under its name, the pass records EIO', () => {
    const dir = apisDir();
    openDb();
    seed(['x']);
    const path = put(dir, 'x');
    const bytes = readFileSync(path);
    let qfd = -1;
    seams.opened = (p, fd) => { if (quarantined(p)) qfd = fd; };
    seams.read = (fd) => { if (fd === qfd) throw fault('EIO'); };
    const store = passWith(dir);
    expect(qfd).toBeGreaterThan(-1);
    expect(names(dir)).toEqual(['x.json']);
    expect(readFileSync(path).equals(bytes)).toBe(true);
    expect(left(store)).toEqual([['x.json', 'delete_failed']]);
    expect(store.flatFilesLeft()?.code).toBe('EIO');
    expect(cs.flatLeft()).toMatchObject({ code: 'EIO' });
  });

  it('the link back of a changed entry failing with EMFILE: it stays under the quarantine name, the pass records EMFILE', () => {
    const dir = apisDir();
    openDb();
    seed(['x']);
    const path = put(dir, 'x');
    flatPassSeams.beforeRename = (p) => { if (p === path) writeFileSync(p, JSON.stringify({ id: 'y' })); };
    seams.link = (from) => { if (quarantined(from)) throw fault('EMFILE'); };
    const store = passWith(dir);
    const kept = names(dir);
    expect(kept.length).toBe(1);
    expect(quarantined(kept[0]!)).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, kept[0]!), 'utf8'))).toEqual({ id: 'y' });
    expect(left(store)).toEqual([['x.json', 'delete_failed']]);
    expect(store.flatFilesLeft()?.code).toBe('EMFILE');
  });

  it('a read that throws an error without a code records error, not unrecognised', () => {
    const dir = apisDir();
    openDb();
    const path = put(dir, 'stranger', 'z.json');
    let fdOf = -1;
    seams.opened = (p, fd) => { if (p === path) fdOf = fd; };
    seams.read = (fd) => { if (fd === fdOf) throw new RangeError('no code'); };
    const store = passWith(dir);
    expect(left(store)).toEqual([['z.json', 'unreadable']]);
    expect(store.flatFilesLeft()?.code).toBe('error');
  });

  it('a read of the entry failing with EIO records EIO, in memory and on the row', () => {
    const dir = apisDir();
    openDb();
    const path = put(dir, 'stranger', 'z.json');
    let fdOf = -1;
    seams.opened = (p, fd) => { if (p === path) fdOf = fd; };
    seams.read = (fd) => { if (fd === fdOf) throw fault('EIO'); };
    const store = passWith(dir);
    expect(existsSync(path)).toBe(true);
    expect(store.flatFilesLeft()?.code).toBe('EIO');
    expect(cs.flatLeft()).toMatchObject({ code: 'EIO' });
  });
});
