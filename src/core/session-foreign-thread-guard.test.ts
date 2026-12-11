// A run whose principal is not the owner writes only into a conversation of its own. Read through a
// REAL Engine, Session and ThreadStore; only the provider is stubbed. The routes and the worker
// refuse such a run before it reaches the session; this is the second layer.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { mockProcess, streamSpy } = vi.hoisted(() => ({ mockProcess: vi.fn(), streamSpy: vi.fn(() => ({})) }));

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    beta = { messages: { stream: streamSpy } };
  }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

vi.mock('./stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: typeof mockProcess }) {
    this.process = mockProcess;
  }),
}));

import { Engine } from './engine.js';
import { reloadConfig } from './config.js';
import { OWNER_PRINCIPAL, type RequestPrincipal } from './request-principal.js';
import { FOREIGN_THREAD_RUN_REFUSAL, ForeignThreadRunRefusedError } from './session.js';
import { errorText } from './error-egress.js';
import type { LynoxConfig } from '../types/config.js';

const ENV_KEYS = ['LYNOX_DATA_DIR', 'LYNOX_VAULT_KEY', 'ANTHROPIC_API_KEY', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_EMBEDDING_PROVIDER'] as const;
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
const engines: Engine[] = [];

const EVA: RequestPrincipal = { kind: 'mandate', email: 'eva@example.invalid', mandateId: 'm-1' };
const CP: RequestPrincipal = { kind: 'cp-admin' } as RequestPrincipal;
const OWNERS_CHAT = '11111111-1111-4111-8111-111111111111';
const EVAS_CHAT = '22222222-2222-4222-8222-222222222222';
const GONE_CHAT = '33333333-3333-4333-8333-333333333333';

function setEnv(key: string, value: string | undefined): void {
  if (!saved.has(key)) saved.set(key, process.env[key]);
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

async function boot(): Promise<Engine> {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-foreign-thread-'));
  dirs.push(dir);
  for (const k of ENV_KEYS) setEnv(k, undefined);
  setEnv('LYNOX_DATA_DIR', dir);
  setEnv('ANTHROPIC_API_KEY', 'test-key-not-real');
  setEnv('LYNOX_EMBEDDING_PROVIDER', 'local');
  reloadConfig();
  const engine = new Engine({} as LynoxConfig);
  engines.push(engine);
  await engine.init();
  return engine;
}

const usage = { input_tokens: 100, output_tokens: 50 };
const endTurn = (text = 'done') => ({ content: [{ type: 'text' as const, text }], stop_reason: 'end_turn', usage });

/** Opens the conversation `id` for `principal`, which writes its row (the first opener's). */
const open = (engine: Engine, id: string, principal: RequestPrincipal) => engine.createSession({ sessionId: id, principal });
const messages = (engine: Engine, id: string): number => engine.getThreadStore()!.getMessageCount(id);

beforeEach(() => {
  mockProcess.mockReset();
  mockProcess.mockResolvedValue(endTurn());
  streamSpy.mockClear();
});

afterEach(async () => {
  for (const e of engines) { try { await e.shutdown(); } catch { /* best effort */ } }
  engines.length = 0;
  for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  saved.clear();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
  reloadConfig();
}, 30_000);

describe('a run of someone other than the owner writes only into a conversation of its own', { timeout: 60_000 }, () => {
  it('a mandate\'s run in the owner\'s conversation is refused and leaves no row there; the same mandate writes in its own', async () => {
    const engine = await boot();
    open(engine, OWNERS_CHAT, OWNER_PRINCIPAL);
    const before = messages(engine, OWNERS_CHAT);
    await expect(open(engine, OWNERS_CHAT, EVA).run('hallo', { principal: EVA })).rejects.toBeInstanceOf(ForeignThreadRunRefusedError);
    expect(messages(engine, OWNERS_CHAT), 'nothing was appended').toBe(before);
    expect(mockProcess, 'the model was never asked').not.toHaveBeenCalled();

    await expect(open(engine, EVAS_CHAT, EVA).run('hallo', { principal: EVA }), 'control: her own conversation').resolves.toBeTypeOf('string');
    expect(messages(engine, EVAS_CHAT), 'her turn was kept').toBeGreaterThan(0);
  });

  it('a principal given per run counts, not the one the session was opened with', async () => {
    const engine = await boot();
    const owners = open(engine, OWNERS_CHAT, OWNER_PRINCIPAL);
    await expect(owners.run('hallo', { principal: EVA })).rejects.toBeInstanceOf(ForeignThreadRunRefusedError);
    await expect(owners.run('hallo'), 'control: the owner\'s own run goes on').resolves.toBeTypeOf('string');
  });

  it('the owner runs in a mandate\'s conversation', async () => {
    const engine = await boot();
    open(engine, EVAS_CHAT, EVA);
    await expect(open(engine, EVAS_CHAT, OWNER_PRINCIPAL).run('hallo', { principal: OWNER_PRINCIPAL })).resolves.toBeTypeOf('string');
  });

  it('a conversation without a row is not the mandate\'s: refused', async () => {
    const engine = await boot();
    open(engine, GONE_CHAT, OWNER_PRINCIPAL);
    engine.getThreadStore()!.deleteThread(GONE_CHAT);
    const session = open(engine, GONE_CHAT, EVA);
    expect(engine.getThreadStore()!.getThread(GONE_CHAT), 'the id is deleted, so opening it wrote no row').toBeUndefined();
    await expect(session.run('hallo', { principal: EVA })).rejects.toBeInstanceOf(ForeignThreadRunRefusedError);
  });

  it('without a thread store a mandate\'s run is refused and the owner\'s is not', async () => {
    const engine = await boot();
    const evas = open(engine, EVAS_CHAT, EVA);
    const owners = open(engine, OWNERS_CHAT, OWNER_PRINCIPAL);
    vi.spyOn(engine, 'getThreadStore').mockReturnValue(null);
    await expect(evas.run('hallo', { principal: EVA })).rejects.toBeInstanceOf(ForeignThreadRunRefusedError);
    await expect(owners.run('hallo', { principal: OWNER_PRINCIPAL })).resolves.toBeTypeOf('string');
  });

  it('a store that throws when asked for the row: refused', async () => {
    const engine = await boot();
    const evas = open(engine, EVAS_CHAT, EVA);
    vi.spyOn(engine.getThreadStore()!, 'getThread').mockImplementation(() => { throw new Error('database is locked'); });
    await expect(evas.run('hallo', { principal: EVA })).rejects.toBeInstanceOf(ForeignThreadRunRefusedError);
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('a mandate\'s own conversation is still compacted: its summary run passes', async () => {
    const engine = await boot();
    const evas = open(engine, EVAS_CHAT, EVA);
    await evas.run('hallo', { principal: EVA });
    const asked = mockProcess.mock.calls.length;
    mockProcess.mockResolvedValueOnce(endTurn('Summary: the helper said hello.'));
    const compacted = await evas.compact();
    expect(compacted.success, 'the compaction went through').toBe(true);
    expect(mockProcess.mock.calls.length, 'the summary run asked the model').toBeGreaterThan(asked);
  });

  it('the refusal keeps its reason where an error is reduced to its class (a contained conversation)', () => {
    expect(errorText(new ForeignThreadRunRefusedError(), true)).toBe(FOREIGN_THREAD_RUN_REFUSAL);
  });

  it('a run marked internal by its caller is checked all the same', async () => {
    const engine = await boot();
    open(engine, OWNERS_CHAT, OWNER_PRINCIPAL);
    await expect(open(engine, OWNERS_CHAT, EVA).run('hallo', { principal: EVA, internal: true })).rejects.toBeInstanceOf(ForeignThreadRunRefusedError);
    expect(mockProcess).not.toHaveBeenCalled();
  });

  it('the control plane writes into no conversation', async () => {
    const engine = await boot();
    open(engine, OWNERS_CHAT, OWNER_PRINCIPAL);
    await expect(open(engine, OWNERS_CHAT, OWNER_PRINCIPAL).run('hallo', { principal: CP })).rejects.toBeInstanceOf(ForeignThreadRunRefusedError);
  });
});
