/**
 * The BOOT-WIRING proof that `Engine.init()` hands the memory subscriber the store's mask: the
 * subscriber's own default masks only the engine's env secrets, so a booted engine whose wiring
 * dropped the mask would still pass every unit test, while a stored value an extraction or a move
 * published reached the knowledge graph in clear.
 *
 * Shape as in `engine-init-wiring-boot.test.ts` (gate 3): a real Engine against a tmp data dir,
 * the subject graph on, extraction mocked, the network-free embedder.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Engine } from './engine.js';
import { reloadConfig } from './config.js';
import { channels } from './observability.js';
import type { LynoxConfig } from '../types/index.js';
import type { ExtractionResult } from './entity-extractor.js';

vi.mock('./entity-extractor.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./entity-extractor.js')>();
  return { ...actual, extractEntities: vi.fn(async (): Promise<ExtractionResult> => ({ entities: [], relations: [] })) };
});

const STORED = 'zQ7storedvaluePq9Lm2Xv4';

describe('Engine boot — the memory subscriber masks with the store', () => {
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
    reloadConfig();
  });

  it('a published text reaches the graph masked with the engine\'s store', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-kmask-boot-'));
    dirs.push(dir);
    for (const k of ['LYNOX_DATA_DIR', 'LYNOX_SUBJECT_GRAPH_ENABLED', 'LYNOX_KG_EXTRACTOR', 'LYNOX_EMBEDDING_PROVIDER', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_BILLING_TIER', 'LYNOX_MANAGED_MODE', 'LYNOX_VAULT_KEY'] as const) setEnv(k, undefined);
    setEnv('LYNOX_DATA_DIR', dir);
    setEnv('LYNOX_SUBJECT_GRAPH_ENABLED', 'true');
    setEnv('LYNOX_KG_EXTRACTOR', 'v1');
    setEnv('LYNOX_EMBEDDING_PROVIDER', 'local');
    reloadConfig();
    const engine = new Engine({} as LynoxConfig);
    engines.push(engine);
    await engine.init();

    const layer = engine.getKnowledgeLayer();
    expect(layer, 'the boot must bring up the KnowledgeLayer — a null here is not a skip').not.toBeNull();
    const seen: string[] = [];
    vi.spyOn(layer!, 'store').mockImplementation(async (content: string) => {
      seen.push(content);
      return { memoryId: null, entities: [], relations: [], contradictions: [], stored: false, deduplicated: false } as never;
    });
    const publish = (): void => {
      channels.memoryStore.publish({ namespace: 'knowledge', content: `the key is ${STORED}`, scopeType: 'context', scopeId: 'proj-1', sourceChannel: 'agent' });
    };
    const settle = async (n: number): Promise<void> => { await vi.waitFor(() => { expect(seen.length).toBe(n); }); };

    const own = engine as unknown as { secretStore: unknown };
    const booted = own.secretStore;
    // The value is no env secret: only the store knows it.
    own.secretStore = null;
    publish();
    await settle(1);
    expect(seen[0], 'control: without a store that knows the value it reaches the graph').toContain(STORED);

    // Read per write: the store set now is the one the next write is masked with.
    own.secretStore = { maskSecrets: (t: string) => t.split(STORED).join('***') };
    publish();
    await settle(2);
    expect(seen[1], 'the text was stored').toContain('the key is');
    expect(seen[1]).not.toContain(STORED);
    own.secretStore = booted;
  });
});
