import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { LynoxHTTPApi } from './http-api.js';
import { reloadConfig } from '../core/config.js';
import { ApiStore, type ApiProfile } from '../core/api-store.js';
import { ConnectionStore } from '../core/connection-store.js';
import { EngineDb } from '../core/engine-db.js';
import type { SecretStore } from '../core/secret-store.js';
import { MigrationExporter } from '../core/migration-export.js';
import { MigrationImporter } from '../core/migration-import.js';
import { deriveTransferKey, deserializePublicKey, generateEphemeralKeypair, serializePublicKey } from '../core/migration-crypto.js';
import { tokenFingerprint } from '../core/oauth-refresh-failure.js';
import { RESTORE_LOCK_FILE, _resetRestoreLockForTests } from '../core/restore-lock.js';
import { scopeSecretStore } from '../core/secret-scope.js';
import { apiSetupTool } from '../tools/builtin/api-setup.js';

/** Which project id each Vertex client was built for. The real client reads Google credentials from the machine, so an Anthropic one stands in. */
const vertexProjects = vi.hoisted(() => new Map<unknown, string | undefined>());
vi.mock('../core/llm-client.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../core/llm-client.js')>();
  return {
    ...real,
    initLLMProvider: (provider: Parameters<typeof real.initLLMProvider>[0]) => real.initLLMProvider(provider === 'vertex' ? 'anthropic' : provider),
    createLLMClient: (opts: Parameters<typeof real.createLLMClient>[0] = {}) => {
      if (opts.provider !== 'vertex') return real.createLLMClient(opts);
      const client = real.createLLMClient({ provider: 'anthropic', apiKey: 'test-key' });
      vertexProjects.set(client, opts.gcpProjectId);
      return client;
    },
  };
});

/**
 * The API connections after a start, a migration import and a full data erasure, over a data
 * directory whose engine.db is there, is gone, is corrupt or cannot be opened. Real engine starts,
 * the real export and import, the real erasure route; what the owner sees is read through the
 * route the API connections page reads, and from the start log.
 */

// Built at run time: a key-shaped literal in a fixture is what the commit-time secret scan looks for.
const SECRET = `t-${randomBytes(12).toString('hex')}`;
const SOURCE_KEY = `s-${randomBytes(12).toString('hex')}`;
const ENV = ['LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'GCP_PROJECT_ID', 'ANTHROPIC_VERTEX_PROJECT_ID'] as const;

interface Page { ids: string[]; undetermined: boolean; files: Array<[string, string]> }
interface EngineView {
  getApiStore: () => ApiStore | null;
  getEngineDb: () => EngineDb | null;
  getSecretStore: () => SecretStore | null;
}

let dir = '';
let api: LynoxHTTPApi | null = null;
const dirs: string[] = [];
const saved = new Map<string, string | undefined>();

const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'lynox-import-starts-')); dirs.push(d); return d; };
const profile = (id: string, over: Partial<ApiProfile> = {}): ApiProfile => ({
  id, name: id, base_url: `https://${id}.example/v1`, description: id, auth: { type: 'none' },
  custom_endpoint_ack: { accepted: true, hosts: [`${id}.example`], accepted_at: '2026-10-18T00:00:00.000Z' }, ...over,
});
const putFile = (root: string, p: ApiProfile): void => {
  mkdirSync(join(root, 'apis'), { recursive: true });
  writeFileSync(join(root, 'apis', `${p.id}.json`), JSON.stringify(p));
};
const engineOf = (): EngineView => (api as unknown as { engine: EngineView }).engine;

/** One start on the data directory; what it wrote to the log. */
async function start(): Promise<string> {
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    return stderr.mock.calls.map(([s]) => String(s)).join('');
  } finally {
    stderr.mockRestore();
  }
}
async function stop(): Promise<void> {
  const running = api;
  api = null;
  if (running === null) return;
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try { await running.shutdown().catch(() => undefined); } finally { stderr.mockRestore(); }
}
function url(path: string): string {
  const addr = (api as unknown as { server: Server | null }).server?.address();
  if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('no port');
  return `http://127.0.0.1:${String(addr.port)}${path}`;
}
/** What the API connections page is given for the owner. */
async function page(): Promise<Page> {
  const res = await fetch(url('/api/api-profiles'), { headers: { Authorization: `Bearer ${SECRET}` } });
  const body = await res.json() as { profiles: Array<{ id: string }>; importUndetermined?: boolean; importWaiting: Array<{ file: string; reason: string }> };
  return { ids: body.profiles.map((p) => p.id).sort(), undetermined: body.importUndetermined === true, files: body.importWaiting.map((w) => [w.file, w.reason]) };
}
/** The full erasure through its route; the stores it says it could not empty. */
async function erase(): Promise<{ status: number; failed: string[] }> {
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    const res = await fetch(url('/api/data'), {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: 'DELETE_ALL_DATA' }),
    });
    return { status: res.status, failed: ((await res.json()) as { failed?: string[] }).failed ?? [] };
  } finally {
    stderr.mockRestore();
  }
}
/** A migration import into the stopped data directory, from a source that has profile files and no engine.db. */
function migrate(...profiles: ApiProfile[]): void {
  const src = tmp();
  for (const p of profiles) putFile(src, p);
  migrateFrom(src);
}
function migrateFrom(src: string): void {
  const importer = new MigrationImporter({ lynoxDir: dir, vaultKey: process.env['LYNOX_VAULT_KEY']! });
  const sh = importer.startHandshake('e'.repeat(64));
  const kp = generateEphemeralKeypair();
  const key = deriveTransferKey(kp.privateKey, deserializePublicKey(sh.serverPubKey), Buffer.from(sh.challengeNonce, 'hex'));
  importer.completeHandshake(serializePublicKey(kp.publicKey));
  const { manifest, chunks } = new MigrationExporter({ lynoxDir: src, vaultKey: SOURCE_KEY }).export(key);
  importer.setManifest(manifest);
  for (const c of chunks) importer.receiveChunk(c);
  try {
    importer.restore();
  } finally {
    importer.cleanup();
    // The process ends right after an import, and its hold on the data directory with it.
    _resetRestoreLockForTests();
    rmSync(join(dir, RESTORE_LOCK_FILE), { force: true });
  }
}
/** Which of `names` the vault hands out now. */
const handedOut = (...names: string[]): string[] => names.filter((n) => engineOf().getSecretStore()?.resolve(n) !== null);

beforeEach(() => {
  for (const k of ENV) { saved.set(k, process.env[k]); delete process.env[k]; }
  dir = tmp();
  process.env['LYNOX_DATA_DIR'] = dir;
  process.env['LYNOX_HTTP_SECRET'] = SECRET;
  process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
  process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
});
afterEach(async () => {
  await stop();
  _resetRestoreLockForTests();
  for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  saved.clear();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  reloadConfig();
}, 60_000);

/** engine.db cannot be opened: not corrupt, so the start does not set it aside, and runs without it. */
const blockEngineDb = (): void => {
  for (const f of ['engine.db', 'engine.db-wal', 'engine.db-shm']) rmSync(join(dir, f), { force: true });
  mkdirSync(join(dir, 'engine.db'));
};
/** The restore lock cannot be checked, and a profile file lies in apis/: whether it waits is not known. */
const uncheckable = (): void => {
  putFile(dir, profile('waiting'));
  writeFileSync(join(dir, RESTORE_LOCK_FILE), 'not a lock');
};

describe('a migration import that brings profile files and no engine.db', () => {
  it('after a full erasure, the files it brings are imported at the next start', async () => {
    await start();
    expect(engineOf().getApiStore()!.save(profile('own')).ok).toBe(true);
    expect(await erase()).toEqual({ status: 200, failed: [] });
    await stop();
    migrate(profile('brought'));
    await start();
    expect((await page()).ids).toEqual(['brought']);
  }, 120_000);
});

describe('a connection removed before a migration import brings its profile file', () => {
  it('is there after the next start', async () => {
    await start();
    expect(engineOf().getApiStore()!.save(profile('back')).ok).toBe(true);
    expect(engineOf().getApiStore()!.remove('back', join(dir, 'apis'), { record: 'closing' })).toBe(true);
    await stop();
    migrate(profile('back'));
    await start();
    expect((await page()).ids).toEqual(['back']);
  }, 120_000);
});

describe('the profile files left in apis/ beside those a migration import brings', () => {
  it('a file of an erased connection the erasure could not remove is not imported with them, and the one under the same name is replaced', async () => {
    await start();
    expect(engineOf().getApiStore()!.save(profile('own')).ok).toBe(true);
    expect(await erase()).toEqual({ status: 200, failed: [] });
    await stop();
    putFile(dir, profile('erased'));
    putFile(dir, profile('same', { name: 'erased one' }));
    migrate(profile('same', { name: 'brought one' }));
    await start();
    expect((await page()).ids).toEqual(['same']);
    expect(engineOf().getApiStore()!.get('same')?.name).toBe('brought one');
  }, 120_000);
});

describe('a migration import that brings an engine.db with its profile files', () => {
  it('leaves the state of that engine.db standing: a file its own import passed over is not imported', async () => {
    await start();
    await stop();
    const src = tmp();
    const source = new EngineDb(join(src, 'engine.db'), SOURCE_KEY);
    try {
      const connections = new ConnectionStore(source);
      const store = new ApiStore();
      store.setConnectionStore(connections);
      expect(store.save(profile('kept')).ok).toBe(true);
      connections.setFlatImportState('done', new Date());
    } finally {
      source.close();
    }
    putFile(src, profile('removed-there'));
    migrateFrom(src);
    await start();
    expect((await page()).ids).toEqual(['kept']);
  }, 120_000);
});

describe('a Vertex project id kept in the vault', () => {
  const PROJECT = 'project-123';
  const seed = async (): Promise<void> => {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ provider: 'vertex', gcp_region: 'europe-west1' }));
    await start();
    engineOf().getSecretStore()!.set('GCP_PROJECT_ID', PROJECT);
    engineOf().getSecretStore()!.set('OWNER_KEY', 'owner-value-1');
    await stop();
  };

  it('goes out on a start without engine.db, and the LLM client uses it', async () => {
    await seed();
    blockEngineDb();
    await start();
    expect(engineOf().getEngineDb(), 'fixture: no engine.db').toBeNull();
    expect(handedOut('GCP_PROJECT_ID')).toEqual(['GCP_PROJECT_ID']);
    expect(vertexProjects.get((engineOf() as unknown as { client: unknown }).client)).toBe(PROJECT);
  }, 120_000);

  it('goes out on a start that cannot check for waiting profile files, and the LLM client uses it', async () => {
    await seed();
    uncheckable();
    await start();
    expect(handedOut('GCP_PROJECT_ID')).toEqual(['GCP_PROJECT_ID']);
    expect(vertexProjects.get((engineOf() as unknown as { client: unknown }).client)).toBe(PROJECT);
  }, 120_000);
});

describe('a delete from an agent whose view of the vault cannot compare values', () => {
  it('leaves no token behind without a word: the connection stays, or its token is gone, or the answer names it', async () => {
    await start();
    const token = 'token-value-1';
    engineOf().getSecretStore()!.set('X_ACCESS_TOKEN', token);
    const written = { written: [{ name: 'X_ACCESS_TOKEN', fp: tokenFingerprint(token) }] };
    expect(engineOf().getApiStore()!.save(profile('x', { oauth_grant: written } as Partial<ApiProfile>)).ok).toBe(true);
    await stop();
    uncheckable();
    await start();
    const store = engineOf().getApiStore()!;
    expect(store.storedProfile('x'), 'fixture: stored').toBeDefined();
    const vault = engineOf().getSecretStore()!;
    const answer = await (apiSetupTool.handler({ action: 'delete', id: 'x' } as never, {
      principal: { kind: 'owner' },
      sessionCounters: { httpRequests: 0 },
      secretStore: scopeSecretStore(vault, ['X_ACCESS_TOKEN']),
      promptUser: () => Promise.resolve('allow'),
      getAvailableTools: () => [{ definition: { name: 'api_setup' } }],
      toolContext: { apiStore: store, secretReleases: null, mandateEnds: null, userConfig: {}, tools: [], allowedWildcards: [], hourlyRateLimit: Infinity, dailyRateLimit: Infinity },
    } as never) as Promise<string>);
    const silent = store.storedProfile('x') === undefined && vault.listNames().includes('X_ACCESS_TOKEN') && !answer.includes('X_ACCESS_TOKEN');
    expect(silent, answer).toBe(false);
  }, 120_000);
});

/**
 * One table over the state of engine.db and what happened to the instance. Before each cell the
 * instance ran: `a.json` was imported and stays in apis/, and the vault holds its key, a key of the
 * owner's own and a Vertex project id. Asserted is what the start after it leaves: the recorded
 * state of the import, the connections, the vault names handed out, what the page is told beside
 * them, and the log.
 */
describe('the API connections by the state of engine.db and what happened to the instance', () => {
  type EngineDbIs = 'there' | 'missing' | 'corrupt' | 'cannot be opened';
  type Then = 'a start' | 'a migration import' | 'a full erasure';
  interface Seen { ran: string; recorded: string; connections: string[]; out: string[]; notice: Array<[string, string]> | 'undetermined'; log: string[] }
  const NAMES = ['A_KEY', 'OWNER_KEY', 'GCP_PROJECT_ID'];
  const IMPORTED = (n: number): string => `[lynox:api-store] Imported ${String(n)} api profile(s) into connections (flat JSON retained as a pre-cutover backup)`;
  const WITHOUT = "[lynox:api-store] API profiles could not be loaded without engine.db; until the next start only the environment's and the platform's own secrets are handed out";
  // An engine.db that cannot be read may hold an open erasure, which the import would replace.
  const REFUSED = "lynox is erasing the data of a store connection on this instance, and an import would replace that erasure's record. Nothing was imported or changed. Import again once the erasure has finished.";
  const LOST: Seen = { ran: '', recorded: 'lost', connections: [], out: NAMES, notice: [['a.json', 'not_imported']], log: [] };
  const NONE: Seen = { ran: '', recorded: 'no engine.db', connections: [], out: ['GCP_PROJECT_ID'], notice: [], log: [WITHOUT] };
  const ERASED: Seen = { ran: '200', recorded: 'done', connections: [], out: [], notice: [], log: [] };

  const seed = async (is: EngineDbIs): Promise<void> => {
    putFile(dir, profile('a', { auth: { type: 'bearer', vault_keys: ['A_KEY'] } }));
    await start();
    for (const n of NAMES) engineOf().getSecretStore()!.set(n, `value-of-${n}`);
    expect((await page()).ids, 'fixture: imported').toEqual(['a']);
    await stop();
    const file = join(dir, 'engine.db');
    if (is === 'cannot be opened') { blockEngineDb(); return; }
    if (is === 'there') return;
    for (const f of [file, `${file}-wal`, `${file}-shm`]) rmSync(f, { force: true });
    if (is === 'corrupt') writeFileSync(file, 'this is not a database, it is corrupt');
  };
  const see = async (ran: string): Promise<Seen> => {
    const log = await start();
    const db = engineOf().getEngineDb();
    const row = db?.getDb().prepare('SELECT state FROM api_flat_import').get() as { state: string } | undefined;
    const shown = await page();
    return {
      ran, recorded: db === null ? 'no engine.db' : row?.state ?? 'none', connections: shown.ids, out: handedOut(...NAMES),
      notice: shown.undetermined ? 'undetermined' : shown.files,
      log: log.split('\n').filter((l) => l.startsWith('[lynox:api-store]') && !l.includes('v2 fields default')),
    };
  };

  it.each<[EngineDbIs, Then, Seen]>([
    ['there', 'a start', { ran: '', recorded: 'done', connections: ['a'], out: NAMES, notice: [], log: [] }],
    ['there', 'a migration import', { ran: 'imported', recorded: 'done', connections: ['a', 'm'], out: NAMES, notice: [], log: [IMPORTED(1)] }],
    ['there', 'a full erasure', ERASED],
    ['missing', 'a start', { ran: '', recorded: 'done', connections: ['a'], out: NAMES, notice: [], log: [IMPORTED(1)] }],
    ['missing', 'a migration import', { ran: 'imported', recorded: 'done', connections: ['a', 'm'], out: NAMES, notice: [], log: [IMPORTED(2)] }],
    // An erasure runs on a started instance, and that start creates engine.db: erased over a
    // missing file is not reachable, and the cell is that of the one the start made.
    ['missing', 'a full erasure', ERASED],
    ['corrupt', 'a start', LOST],
    ['corrupt', 'a migration import', { ...LOST, ran: `refused: ${REFUSED}` }],
    // As above: the start before the erasure set the corrupt file aside and made a new one.
    ['corrupt', 'a full erasure', ERASED],
    ['cannot be opened', 'a start', NONE],
    ['cannot be opened', 'a migration import', { ...NONE, ran: `refused: ${REFUSED}` }],
    ['cannot be opened', 'a full erasure', { ...NONE, ran: '500 engine_db', out: [] }],
  ])('engine.db %s, then %s', async (is, then, expected) => {
    await seed(is);
    let ran = '';
    if (then === 'a migration import') {
      try { migrate(profile('m')); ran = 'imported'; } catch (err: unknown) { ran = `refused: ${(err as Error).message}`; }
    } else if (then === 'a full erasure') {
      await start();
      expect(engineOf().getEngineDb() !== null, 'whether the erasure met an engine.db').toBe(is !== 'cannot be opened');
      const { status, failed } = await erase();
      ran = `${String(status)} ${failed.join(',')}`.trim();
      expect(readdirSync(join(dir, 'apis'), { recursive: true })).toEqual([]);
      await stop();
    }
    expect(await see(ran)).toEqual(expected);
  }, 120_000);
});
