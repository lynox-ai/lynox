/**
 * The existing rows a run may overwrite before the owner is asked count per run: through the real
 * Session, the second run of a session starts from none, whatever the first one overwrote. Only the
 * model is mocked; the engine, the Session, the data_store tools and engine.db are the real ones.
 * The session has no one to ask, so a run over the threshold is refused and writes nothing.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic { beta = { messages: { stream: vi.fn() } }; }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

const mockProcess = vi.fn();
vi.mock('./stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: typeof mockProcess }) {
    this.process = mockProcess;
  }),
}));

import { Engine } from './engine.js';
import { reloadConfig } from './config.js';
import type { LynoxConfig } from '../types/index.js';

const endTurn = (text: string) => ({
  content: [{ type: 'text' as const, text }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 },
});
const toolUse = (name: string, input: unknown, id: string) => ({
  content: [{ type: 'tool_use' as const, id, name, input }], stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 },
});

const rows = (n: number, status: string) => Array.from({ length: n }, (_, i) => ({ sku: `sku-${i}`, status }));

describe('a session counts the overwritten rows of each run from that run\'s start', () => {
  const dirs: string[] = [];
  const engines: Engine[] = [];

  afterEach(async () => {
    for (const e of engines) { try { await e.shutdown(); } catch { /* best effort */ } }
    engines.length = 0;
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
    vi.unstubAllEnvs();
    reloadConfig();
    mockProcess.mockReset();
  });

  it('a second run overwriting 90 rows goes after a first run overwrote 90', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-overwrite-per-run-'));
    dirs.push(dir);
    for (const k of ['LYNOX_VAULT_KEY', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_BUGSINK_DSN', 'LYNOX_LLM_PROVIDER', 'MISTRAL_API_KEY']) vi.stubEnv(k, undefined);
    vi.stubEnv('LYNOX_DATA_DIR', dir);
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key-not-real');
    vi.stubEnv('LYNOX_EMBEDDING_PROVIDER', 'local');
    reloadConfig();
    const engine = new Engine({} as LynoxConfig);
    engines.push(engine);
    await engine.init();
    mockProcess
      .mockResolvedValueOnce(toolUse('data_store_create', { name: 'products', columns: [{ name: 'sku', type: 'string' }, { name: 'status', type: 'string' }], unique_key: ['sku'] }, 'tu-create'))
      .mockResolvedValueOnce(toolUse('data_store_insert', { collection: 'products', records: rows(150, 'seed') }, 'tu-seed'))
      .mockResolvedValueOnce(toolUse('data_store_insert', { collection: 'products', records: rows(90, 'first') }, 'tu-first'))
      .mockResolvedValueOnce(endTurn('done'))
      .mockResolvedValueOnce(toolUse('data_store_insert', { collection: 'products', records: rows(90, 'second') }, 'tu-second'))
      .mockResolvedValueOnce(endTurn('done'));
    const session = engine.createSession();
    await session.run('first');
    const store = engine.getDataStore()!;
    const statusOf = (sku: string): unknown => store.queryRecords({ collection: 'products', filter: { sku }, reader: { kind: 'owner' } }).rows[0]?.['status'];
    expect(statusOf('sku-0')).toBe('first');
    await session.run('second');
    expect(statusOf('sku-0')).toBe('second');
    expect(statusOf('sku-89')).toBe('second');
  });
});
