import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// The import that waits on a file used to write `.import-pending` in apis/, and that marker was
// what told the next start that the rows saved meanwhile do not end the import; when it could not
// be written, every save was refused. The import's state now lives in engine.db: a save while the
// import waits writes nothing in apis/, is not refused for it, and does not end the import.
// Every start goes through the same calls as the engine's boot.

import { ApiStore, mapFlatImportState, type ApiProfile } from './api-store.js';
import { ConnectionStore } from './connection-store.js';
import { EngineDb } from './engine-db.js';

const dirs: string[] = [];
const engines: EngineDb[] = [];
let cs: ConnectionStore;
let engine: EngineDb;
let root = '';

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'lynox-import-marker-'));
  dirs.push(root);
  engine = new EngineDb(join(root, 'engine.db'), '');
  engines.push(engine);
  cs = new ConnectionStore(engine);
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const e of engines.splice(0)) e.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ackFor = (...hosts: string[]) => ({ accepted: true as const, hosts, accepted_at: '2026-10-18T00:00:00.000Z' });
const open = (id: string): ApiProfile => ({
  id, name: id, base_url: `https://${id}.example/v1`, description: id, auth: { type: 'none' }, custom_endpoint_ack: ackFor(`${id}.example`),
});

const apisDir = (): string => {
  const d = join(root, 'apis');
  mkdirSync(d, { recursive: true });
  return d;
};
const put = (dir: string, p: ApiProfile): void => writeFileSync(join(dir, `${p.id}.json`), JSON.stringify(p));
/** A file the import waits on: not valid JSON. */
const waitOn = (dir: string): void => writeFileSync(join(dir, 'broken.json'), '{');
/** A start on engine.db, in the engine's order: map the state, import, load from connections, then wire the store. */
const start = (dir: string): ApiStore => {
  const store = new ApiStore();
  store.importFromDirectoryIfNeeded(dir, cs, mapFlatImportState(root, dir, engine));
  store.loadFromConnections(cs);
  store.setConnectionStore(cs);
  return store;
};
const rowIds = (): string[] => cs.getByKind('api').map((r) => r.id).sort();

describe('a save while the import waits on a file', () => {
  it('goes through, writes nothing in apis/, leaves the import open, and the files are imported once the file is repaired', () => {
    const dir = apisDir();
    waitOn(dir);
    put(dir, open('good'));
    const store = start(dir);
    expect(cs.flatImportState()).toBe('open');
    expect(store.saveRefusal(open('rep'))).toBeNull();
    expect(store.save(open('rep'), dir).ok).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(['broken.json', 'good.json']);

    // The row saved meanwhile does not end the import.
    const waiting = start(dir);
    expect(cs.flatImportState()).toBe('open');
    expect(waiting.importWaitsOn().map((w) => w.file)).toEqual(['broken.json']);
    rmSync(join(dir, 'broken.json'));
    start(dir);
    expect(rowIds()).toEqual(['good', 'rep']);
    expect(cs.flatImportState()).toBe('done');
  });

  it('after the erasure forgets every profile, a save is not refused', () => {
    const dir = apisDir();
    waitOn(dir);
    const store = start(dir);
    rmSync(dir, { recursive: true, force: true });
    store.forgetAll();
    expect(store.save(open('rep')).ok).toBe(true);
  });
});
