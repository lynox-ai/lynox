import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { PluginDoorAllowStore } from './plugin-door-allow.js';
import { outboundEffectOfWrite, pluginDoorAllowKey, releasePluginDoorAllowSource, setPluginDoorAllowSource } from './outbound-write.js';

const DOOR = { host: 'shop.example.com', door: 'rest', name: 'acme-pay/v1' } as const;

describe('PluginDoorAllowStore', () => {
  let dir: string;
  let edb: EngineDb;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-plugin-door-'));
    edb = new EngineDb(join(dir, 'engine.db'));
  });
  afterEach(() => {
    setPluginDoorAllowSource(null);
    edb.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('adds a door once, lists it, takes it back', () => {
    const store = new PluginDoorAllowStore(edb.getDb());
    expect(store.add(DOOR, 'owner')).toBe(true);
    expect(store.add(DOOR, 'owner')).toBe(false);
    expect(store.list()).toEqual([expect.objectContaining({ ...DOOR, createdBy: 'owner' })]);
    expect([...store.snapshot()]).toEqual([pluginDoorAllowKey(DOOR.host, DOOR.door, DOOR.name)]);
    expect(store.remove(DOOR)).toBe(true);
    expect(store.remove(DOOR)).toBe(false);
    expect(store.list()).toEqual([]);
  });

  it('keys a door by shop, kind and name, each exactly', () => {
    const store = new PluginDoorAllowStore(edb.getDb());
    store.add(DOOR, 'owner');
    expect(store.add({ ...DOOR, host: 'other.example.com' }, 'owner')).toBe(true);
    expect(store.add({ ...DOOR, name: 'acme-pay/v2' }, 'owner')).toBe(true);
    expect(store.add({ ...DOOR, door: 'wc_ajax', name: 'acme-pay/v1' }, 'owner')).toBe(true);
    expect(store.list()).toHaveLength(4);
  });

  it('refuses to store a payment provider\'s door, or a door with no name', () => {
    const store = new PluginDoorAllowStore(edb.getDb());
    expect(() => store.add({ ...DOOR, door: 'wc_ajax', name: 'ppc-create-order' }, 'owner')).toThrow();
    expect(() => store.add({ ...DOOR, name: '' }, 'owner')).toThrow();
    expect(store.list()).toEqual([]);
  });

  it('never changes a row: an update is refused by the table itself', () => {
    const store = new PluginDoorAllowStore(edb.getDb());
    store.add(DOOR, 'owner');
    expect(() => edb.getDb().prepare("UPDATE plugin_door_allow SET name = 'acme-pay/v2'").run()).toThrow(/only added or removed/);
    expect(store.list()[0]!.name).toBe('acme-pay/v1');
    // The table holds only the three kinds of door.
    expect(() => edb.getDb().prepare("INSERT INTO plugin_door_allow VALUES ('h', 'other', 'n', 'now', 'owner')").run()).toThrow();
  });

  it('is emptied with the rest of the data', () => {
    const store = new PluginDoorAllowStore(edb.getDb());
    store.add(DOOR, 'owner');
    edb.deleteAllData();
    expect(store.list()).toEqual([]);
  });

  it('is what a reading of a write takes once the engine set it as the source, and nothing after it is released', () => {
    const store = new PluginDoorAllowStore(edb.getDb());
    const source = (): ReadonlySet<string> => store.snapshot();
    setPluginDoorAllowSource(source);
    const url = `https://${DOOR.host}/wp-json/acme-pay/v1/orders`;
    const headers = { 'content-type': 'application/json' };
    expect(outboundEffectOfWrite(url, 'POST', '{}', headers)).not.toBeNull();
    store.add(DOOR, 'owner');
    expect(outboundEffectOfWrite(url, 'POST', '{}', headers)).toBeNull();
    // Another engine's source is not released by this one.
    releasePluginDoorAllowSource(() => new Set());
    expect(outboundEffectOfWrite(url, 'POST', '{}', headers)).toBeNull();
    releasePluginDoorAllowSource(source);
    expect(outboundEffectOfWrite(url, 'POST', '{}', headers)).not.toBeNull();
    // A closed database allows nothing.
    setPluginDoorAllowSource(source);
    edb.close();
    expect(outboundEffectOfWrite(url, 'POST', '{}', headers)).not.toBeNull();
    edb = new EngineDb(join(dir, 'engine.db'));
  });
});

// The agent never sets a door: no tool, no API setup and no write context knows the table or the
// store, and the only code that writes it is the store, used by the server's routes.
describe('who knows the plugin doors', () => {
  const SRC = join(__dirname, '..');
  const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return files(p);
    return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [p] : [];
  });
  const KNOWS = /plugin_door_allow|PluginDoorAllowStore|plugin-door-allow|getPluginDoorAllows|setPluginDoorAllowSource|releasePluginDoorAllowSource/;
  const knowing = (): string[] => files(SRC).filter((p) => KNOWS.test(readFileSync(p, 'utf8'))).map((p) => relative(SRC, p).split('\\').join('/')).sort();

  // The export names the table only to decide it is not carried (`export-tables.ts`).
  it('is known only to the store, its migration, the engine, the reading, the routes and the export decision', () => {
    expect(knowing()).toEqual(['core/engine-db.ts', 'core/engine.ts', 'core/export-tables.ts', 'core/outbound-write.ts', 'core/plugin-door-allow.ts', 'server/http-api.ts']);
  });

  it('is not known to any tool, API setup or write context', () => {
    const offLimits = knowing().filter((p) => p.startsWith('tools/') || p.startsWith('integrations/') || p.includes('api-setup') || p.includes('write-context') || p.includes('tool-context'));
    expect(offLimits).toEqual([]);
    // CONTROL: the scan reads those files, and would see a name there.
    expect(files(SRC).some((p) => p.endsWith('tools/builtin/api-setup.ts'))).toBe(true);
    expect(files(SRC).some((p) => p.endsWith('core/preset-write-context.ts'))).toBe(true);
    expect(KNOWS.test(readFileSync(join(SRC, 'server/http-api.ts'), 'utf8'))).toBe(true);
  });
});
