import { describe, it, expect, afterEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LynoxConfig } from '../types/index.js';

/**
 * The boot and the API profile files from before the move to engine.db, through a real Engine:
 * - the import's state is mapped directly after engine.db opened, so a start stopped before the
 *   API store came up leaves the next start nothing to take for new;
 * - a boot without engine.db reads none of those files: what they hold is no longer what the owner
 *   kept, and a profile removed since would come back. Nobody knows then which vault names hold a
 *   connection's token, so none that is not the platform's own goes out.
 */
const engineDbOpen = vi.hoisted(() => ({ fail: false }));

vi.mock('./engine-db.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./engine-db.js')>();
  class EngineDbThatMayNotOpen extends actual.EngineDb {
    constructor(...args: ConstructorParameters<typeof actual.EngineDb>) {
      if (engineDbOpen.fail) throw new Error('engine.db unavailable');
      super(...args);
    }
  }
  return { ...actual, EngineDb: EngineDbThatMayNotOpen };
});

const { Engine } = await import('./engine.js');
const { reloadConfig } = await import('./config.js');

type EngineT = InstanceType<typeof Engine>;

describe('the boot and the API profile files from before the move to engine.db', () => {
  const dirs: string[] = [];
  const engines: EngineT[] = [];
  const ENV_KEYS = ['LYNOX_DATA_DIR', 'LYNOX_MANAGED_INSTANCE_ID'] as const;
  const saved = new Map<string, string | undefined>();

  function setEnv(key: string, value: string | undefined): void {
    if (!saved.has(key)) saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }

  afterEach(async () => {
    engineDbOpen.fail = false;
    for (const e of engines) { try { await e.shutdown(); } catch { /* best effort */ } }
    engines.length = 0;
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    saved.clear();
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
    reloadConfig();
  });

  function dataDir(): { dir: string; apis: string } {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-flat-import-boot-'));
    dirs.push(dir);
    for (const k of ENV_KEYS) setEnv(k, undefined);
    setEnv('LYNOX_DATA_DIR', dir);
    reloadConfig();
    const apis = join(dir, 'apis');
    mkdirSync(apis);
    return { dir, apis };
  }

  const profile = (id: string, name: string) => ({
    id, name, base_url: `https://${id}.example/v1`, description: `${name} description`, auth: { type: 'none' },
    custom_endpoint_ack: { accepted: true, hosts: [`${id}.example`], accepted_at: '2026-10-18T00:00:00.000Z' },
  });

  async function quietly<T>(run: () => Promise<T>): Promise<T> {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try { return await run(); } finally { stderr.mockRestore(); }
  }

  it('a start stopped right after the persistence phase on a recreated engine.db leaves lost for the next start, which imports nothing', async () => {
    const { dir, apis } = dataDir();
    writeFileSync(join(apis, 'a.json'), JSON.stringify(profile('a', 'Leftover A')));
    writeFileSync(join(apis, '.import-pending'), '2026-01-01T00:00:00.000Z\n');
    writeFileSync(join(dir, 'engine.db'), 'this is not a database, it is corrupt');

    const first = new Engine({} as LynoxConfig);
    engines.push(first);
    await quietly(() => (first as unknown as { _initPersistence(): Promise<void> })._initPersistence());
    expect(first.getEngineDb()?.recreated).toBe(true);
    await quietly(() => first.shutdown());
    engines.splice(engines.indexOf(first), 1);
    // The set-aside copy is gone by the next start (removed by hand), so only what the first start
    // recorded can tell it that engine.db was replaced.
    for (const name of readdirSync(dir)) if (name.startsWith('engine.db.corrupt-')) rmSync(join(dir, name));

    const next = new Engine({} as LynoxConfig);
    engines.push(next);
    await quietly(() => next.init());
    const state = next.getEngineDb()?.getDb().prepare('SELECT state FROM api_flat_import').get() as { state: string } | undefined;
    expect(state?.state).toBe('lost');
    expect(next.getApiStore()?.get('a')).toBeUndefined();
    // The boot's cleanup lists the file with why it stays and removes the marker beside the state row.
    expect(next.getApiStore()?.flatFilesLeft()?.entries).toEqual([{ name: '"a.json"', reason: 'unknown_id' }]);
    expect(readdirSync(apis)).toEqual(['a.json']);
  });

  it('the boot imports a profile file and its cleanup deletes the file then, with no sweep in between; the empty apis/ goes too', async () => {
    const { dir, apis } = dataDir();
    writeFileSync(join(apis, 'a.json'), JSON.stringify(profile('a', 'Imported A')));
    const engine = new Engine({} as LynoxConfig);
    engines.push(engine);
    // No timer tick: the sweep's interval is far off.
    await quietly(() => engine.init());
    expect(engine.getApiStore()?.get('a')?.name).toBe('Imported A');
    expect(readdirSync(dir)).not.toContain('apis');
    const left = engine.getEngineDb()?.getDb().prepare('SELECT state, left_count, left_code FROM api_flat_import').get();
    expect(left).toEqual({ state: 'done', left_count: 0, left_code: null });
  });

  it('the owner\'s delete of a profile leaves no file holding its id once the call returns, with no boot and no timer tick in between', async () => {
    const { apis } = dataDir();
    const engine = new Engine({} as LynoxConfig);
    engines.push(engine);
    // The sweep's interval never fires here: only the sweep the delete starts can run.
    const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation((() => ({ unref: () => undefined })) as never);
    try {
      await quietly(() => engine.init());
    } finally { interval.mockRestore(); }
    const store = engine.getApiStore()!;
    expect(store.save(profile('x', 'Kept X') as never).ok).toBe(true);
    mkdirSync(apis, { recursive: true });
    writeFileSync(join(apis, 'x.json'), JSON.stringify(profile('x', 'Kept X')));
    const { apiSetupTool } = await import('../tools/builtin/api-setup.js');
    const toolContext = (engine as unknown as { _toolContext: object })._toolContext;
    const answer = await quietly(() => apiSetupTool.handler({ action: 'delete', id: 'x' } as never, {
      principal: { kind: 'owner' },
      sessionCounters: { httpRequests: 0 },
      secretStore: null,
      promptUser: () => Promise.resolve('allow'),
      getAvailableTools: () => [{ definition: { name: 'api_setup' } }],
      toolContext,
    } as never) as Promise<string>);
    expect(answer).not.toMatch(/^Error/);
    expect(store.get('x')).toBeUndefined();
    expect(existsSync(join(apis, 'x.json'))).toBe(false);
  });

  it('a boot without engine.db does not register a profile file left in apis/, and the briefing does not name it', async () => {
    const { apis } = dataDir();
    writeFileSync(join(apis, 'leftover.json'), JSON.stringify(profile('leftover', 'Leftover Zebra CRM')));
    engineDbOpen.fail = true;
    const engine = new Engine({} as LynoxConfig);
    engines.push(engine);
    await quietly(() => engine.init());
    expect(engine.getEngineDb()).toBeNull();
    const store = engine.getApiStore();
    expect(store).not.toBeNull();
    expect(store?.get('leftover')).toBeUndefined();
    expect(store?.getAll()).toEqual([]);
    const briefing = (engine as unknown as { briefing?: string }).briefing ?? '';
    expect(briefing).not.toContain('Leftover Zebra CRM');
    expect(briefing).not.toContain('leftover.example');
  });

  it('a boot without engine.db hands out the LLM key from the vault and no other name stored there, a connection\'s token among them; a boot with it hands out the owner\'s own', async () => {
    dataDir();
    setEnv('ANTHROPIC_API_KEY', undefined);
    const first = new Engine({} as LynoxConfig);
    engines.push(first);
    await quietly(() => first.init());
    const names = { CRM_REFRESH_TOKEN: 'refresh-value-1', OWNER_OWN_KEY: 'own-value-1', ANTHROPIC_API_KEY: 'sk-ant-test-value-1' };
    for (const [name, value] of Object.entries(names)) first.getSecretStore()!.set(name, value);
    expect(first.getSecretStore()!.canPersist(), 'fixture: stored in the vault, not in memory').toBe(true);
    expect(first.getSecretStore()!.resolve('OWNER_OWN_KEY')).toBe('own-value-1');
    await quietly(() => first.shutdown());
    engines.splice(engines.indexOf(first), 1);
    // The first start may have mirrored the key into the environment, which would let it out as the environment's.
    setEnv('ANTHROPIC_API_KEY', undefined);

    engineDbOpen.fail = true;
    const engine = new Engine({} as LynoxConfig);
    engines.push(engine);
    await quietly(() => engine.init());
    expect(engine.getEngineDb()).toBeNull();
    const secrets = engine.getSecretStore()!;
    expect(secrets.listNames()).toEqual(expect.arrayContaining(Object.keys(names)));
    expect(secrets.resolve('CRM_REFRESH_TOKEN')).toBeNull();
    expect(secrets.resolve('OWNER_OWN_KEY')).toBeNull();
    expect(secrets.resolve('ANTHROPIC_API_KEY')).toBe('sk-ant-test-value-1');
  });
});
