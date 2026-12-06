// The chat client's key of a message (`RunOptions.clientKey`), on a real Engine, Session, Agent,
// RunHistory and ThreadStore; only the provider is stubbed. The key goes on the turn's run with
// its author and on the turn's user row; a run whose record cannot be written does not run when it
// carries one; and a turn sent again under the same key after a failure or a stop leaves the
// history a resend without a key leaves.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BetaMessageParam } from '@anthropic-ai/sdk/resources/beta/messages/messages.js';

const { mockProcess, streamParams, budget, stream } = vi.hoisted(() => ({
  mockProcess: vi.fn(),
  streamParams: [] as Array<{ messages: BetaMessageParam[] }>,
  budget: { refuse: undefined as string | undefined },
  // The handler the agent hands the stream processor, so a test can report a turn's usage.
  stream: { onEvent: undefined as ((event: unknown) => Promise<void> | void) | undefined },
}));

vi.mock('./session-budget.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./session-budget.js')>();
  return {
    ...actual,
    checkPersistentBudget: () => budget.refuse === undefined
      ? actual.checkPersistentBudget()
      : { allowed: false, todayCostUSD: 5.12, monthCostUSD: 5.12, dailyLimitUSD: 5, monthlyLimitUSD: null, reason: budget.refuse },
  };
});

vi.mock('@anthropic-ai/sdk', () => {
  class MockAnthropic {
    beta = { messages: { stream: (params: { messages: BetaMessageParam[] }) => { streamParams.push(params); return {}; } } };
  }
  class APIError extends Error {}
  return { default: MockAnthropic, APIError };
});

vi.mock('./stream.js', () => ({
  StreamProcessor: vi.fn().mockImplementation(function (this: { process: typeof mockProcess }, onEvent: (event: unknown) => Promise<void> | void) {
    stream.onEvent = onEvent;
    this.process = mockProcess;
  }),
}));

import { Engine } from './engine.js';
import { reloadConfig } from './config.js';
import { SessionStore } from './session-store.js';
import { projectMessages } from './render-projection.js';
import { RunAbortedError } from './agent.js';
import { closeLoadedContext } from './chat-context.js';
import { RunUnrecordedError, type Session } from './session.js';
import type { ToolEntry } from '../types/index.js';
import type { LynoxConfig } from '../types/config.js';

const KEY = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';

function endTurn(text: string) {
  return { content: [{ type: 'text' as const, text }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 50 } };
}

function toolUse(id: string, input: unknown) {
  return { content: [{ type: 'tool_use' as const, id, name: 'probe_tool', input }], stop_reason: 'tool_use', usage: { input_tokens: 100, output_tokens: 50 } };
}

const handler = vi.fn();
const probeTool: ToolEntry = {
  definition: { name: 'probe_tool', description: 'probe', input_schema: { type: 'object' as const, properties: {}, additionalProperties: true } },
  handler: (input: unknown) => handler(input) as Promise<string>,
};

const ENV_KEYS = ['LYNOX_DATA_DIR', 'LYNOX_VAULT_KEY', 'ANTHROPIC_API_KEY', 'LYNOX_MANAGED_INSTANCE_ID', 'LYNOX_EMBEDDING_PROVIDER'] as const;
const saved = new Map<string, string | undefined>();
const dirs: string[] = [];
const engines: Engine[] = [];

function setEnv(key: string, value: string | undefined): void {
  if (!saved.has(key)) saved.set(key, process.env[key]);
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

async function boot(): Promise<Engine> {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-ctk-'));
  dirs.push(dir);
  for (const k of ENV_KEYS) setEnv(k, undefined);
  setEnv('LYNOX_DATA_DIR', dir);
  setEnv('ANTHROPIC_API_KEY', 'test-key-not-real');
  // Local embeddings: retrieval embeds the question before the first provider call.
  setEnv('LYNOX_EMBEDDING_PROVIDER', 'local');
  reloadConfig();
  const engine = new Engine({} as LynoxConfig);
  engines.push(engine);
  await engine.init();
  engine.registerTool(probeTool);
  return engine;
}

beforeEach(() => {
  budget.refuse = undefined;
  mockProcess.mockReset();
  handler.mockReset();
  streamParams.length = 0;
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const e of engines) { try { await e.shutdown(); } catch { /* best effort */ } }
  engines.length = 0;
  for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  saved.clear();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs.length = 0;
  reloadConfig();
}, 30_000);

/** The thread's runs, oldest first, with the key columns. */
function runsOf(engine: Engine, session: Session): Array<{ status: string; client_key: string | null; client_author: string | null }> {
  return engine.getRunHistory()!.getDb()
    .prepare('SELECT status, client_key, client_author FROM runs WHERE session_id = ? ORDER BY rowid')
    .all(session.sessionId) as Array<{ status: string; client_key: string | null; client_author: string | null }>;
}

/** The thread's rows as stored. */
function rowsOf(engine: Engine, session: Session): Array<{ role: string; display_only: number; client_key: string | null | undefined; content_json: string }> {
  return engine.getThreadStore()!.getMessages(session.sessionId);
}

/** The model's history after a resume, as `SessionStore` rebuilds it from the thread. */
function reload(engine: Engine, session: Session): BetaMessageParam[] {
  return new SessionStore().getOrCreate(session.sessionId, engine).getAgent()!.getMessages();
}

/** A history without its per-turn clock line, so two runs a minute apart compare equal. */
function withoutClock(messages: BetaMessageParam[]): string {
  return JSON.stringify(messages).replace(/\[Now:[^\]]*\]/g, '[Now]');
}

/** The text of a user message, its clock line included. */
function userText(m: BetaMessageParam): string {
  return typeof m.content === 'string' ? m.content : m.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
}

async function untilCalls(n: number): Promise<void> {
  for (let i = 0; i < 2000 && mockProcess.mock.calls.length < n; i++) await new Promise((r) => setTimeout(r, 5));
  expect(mockProcess.mock.calls.length, 'the run reached the step it is stopped in').toBe(n);
}

describe('the key on the turn\'s run and user row', { timeout: 60_000 }, () => {
  it('a keyed turn records the key with its author on its run and on its user row, and a reload shows it', async () => {
    const engine = await boot();
    const session = engine.createSession();
    mockProcess.mockResolvedValueOnce(endTurn('hello back'));
    await session.run('hello', { clientKey: KEY });

    expect(runsOf(engine, session)).toEqual([{ status: 'completed', client_key: KEY, client_author: engine.getRunHistory()!.chatTurnAuthorDigest('owner') }]);
    const rows = rowsOf(engine, session);
    expect(rows.find((r) => r.role === 'user')?.client_key).toBe(KEY);
    expect(rows.filter((r) => r.role === 'assistant').every((r) => r.client_key === null)).toBe(true);
    const shown = projectMessages(rows as Parameters<typeof projectMessages>[0]);
    expect(shown.find((m) => m.role === 'user')?.client_key).toBe(KEY);
    expect(shown.find((m) => m.role === 'assistant')).not.toHaveProperty('client_key');
  });

  it('a turn without a key records NULL on its run and user row, and a reload shows no key', async () => {
    const engine = await boot();
    const session = engine.createSession();
    mockProcess.mockResolvedValueOnce(endTurn('hello back'));
    await session.run('hello');

    expect(runsOf(engine, session)).toEqual([{ status: 'completed', client_key: null, client_author: null }]);
    expect(rowsOf(engine, session).every((r) => r.client_key === null)).toBe(true);
    expect(projectMessages(rowsOf(engine, session) as Parameters<typeof projectMessages>[0]).some((m) => 'client_key' in m)).toBe(false);
  });

  it('an internal run ignores a key it is handed', async () => {
    const engine = await boot();
    const session = engine.createSession();
    mockProcess.mockResolvedValueOnce(endTurn('summary'));
    await session.run('summarise', { internal: true, clientKey: KEY });
    expect(runsOf(engine, session).map((r) => r.client_key)).toEqual([null]);
  });
});

describe('a run whose record cannot be written', { timeout: 60_000 }, () => {
  it('with a key: the turn ends with an error before the model, the question is kept for a reload, and no override stays', async () => {
    const engine = await boot();
    const session = engine.createSession();
    const effortBefore = session.getAgent()!.getEffort();
    vi.spyOn(engine.getRunHistory()!, 'insertRun').mockImplementationOnce(() => { throw new Error('disk full'); });

    await expect(session.run('keyed question', { clientKey: KEY, effort: 'low' })).rejects.toBeInstanceOf(RunUnrecordedError);

    expect(mockProcess).not.toHaveBeenCalled();
    expect(streamParams).toHaveLength(0);
    expect(runsOf(engine, session)).toEqual([]);
    // The effort override of this run is undone, as after any failed run.
    expect(session.getAgent()!.getEffort()).toBe(effortBefore);
    // A reload shows the question (display-only, with its key) and the failure note; the model's
    // history does not hold it.
    const rows = rowsOf(engine, session);
    const user = rows.find((r) => r.role === 'user');
    expect(user?.content_json).toContain('keyed question');
    expect(user?.client_key).toBe(KEY);
    expect(user?.display_only).toBe(1);
    expect(projectMessages(rows as Parameters<typeof projectMessages>[0]).some((m) => m.note !== undefined)).toBe(true);
    expect(reload(engine, session)).toEqual([]);
  });

  it('with a key: the knowledge layer is not asked, while a recorded turn asks it (control)', async () => {
    const engine = await boot();
    const session = engine.createSession();
    const layer = engine.getKnowledgeLayer();
    expect(layer, 'fixture: the engine has a knowledge layer').not.toBeNull();
    const retrieve = vi.spyOn(layer!, 'retrieve');
    mockProcess.mockResolvedValueOnce(endTurn('recorded'));
    await session.run('which invoices are still open this month', { clientKey: KEY });
    expect(retrieve, 'control: a recorded turn retrieves').toHaveBeenCalledTimes(1);

    retrieve.mockClear();
    vi.spyOn(engine.getRunHistory()!, 'insertRun').mockImplementationOnce(() => { throw new Error('disk full'); });
    await expect(session.run('which invoices are still open this month', { clientKey: 'cccccccc-3333-4333-8333-cccccccccccc' })).rejects.toBeInstanceOf(RunUnrecordedError);
    expect(retrieve).not.toHaveBeenCalled();
  });

  it('without a key: the run goes on as before, unrecorded', async () => {
    const engine = await boot();
    const session = engine.createSession();
    vi.spyOn(engine.getRunHistory()!, 'insertRun').mockImplementationOnce(() => { throw new Error('disk full'); });
    mockProcess.mockResolvedValueOnce(endTurn('answered anyway'));

    await expect(session.run('plain question')).resolves.toBe('answered anyway');
    expect(mockProcess).toHaveBeenCalledTimes(1);
    expect(runsOf(engine, session)).toEqual([]);
  });

  it('a prompt snapshot that fails leaves the run recorded: it runs and its row ends completed', async () => {
    const engine = await boot();
    const session = engine.createSession();
    const snapshot = vi.spyOn(engine.getRunHistory()!, 'insertPromptSnapshot').mockImplementationOnce(() => { throw new Error('disk full'); });
    mockProcess.mockResolvedValueOnce(endTurn('done'));

    await expect(session.run('question', { clientKey: KEY })).resolves.toBe('done');
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(runsOf(engine, session)).toEqual([{ status: 'completed', client_key: KEY, client_author: engine.getRunHistory()!.chatTurnAuthorDigest('owner') }]);
  });
});

describe('a finished turn whose end cannot be recorded in full', { timeout: 60_000 }, () => {
  const SPEND = 'status, stop_reason, tokens_in, tokens_out, tokens_cache_read, tokens_cache_write, cost_usd, tool_call_count';

  /** A turn that calls a tool, then answers, and reports its usage as the stream processor does. */
  function answerWithUsage(): void {
    handler.mockResolvedValue('probed');
    mockProcess.mockImplementationOnce(async () => {
      await stream.onEvent?.({ type: 'turn_end', stop_reason: 'tool_use', usage: { input_tokens: 700, output_tokens: 90, cache_read_input_tokens: 500, cache_creation_input_tokens: 150 }, agent: 'lynox' });
      return toolUse('t1', {});
    });
    mockProcess.mockImplementationOnce(async () => {
      await stream.onEvent?.({ type: 'turn_end', stop_reason: 'end_turn', usage: { input_tokens: 500, output_tokens: 250, cache_read_input_tokens: 300, cache_creation_input_tokens: 0 }, agent: 'lynox' });
      return endTurn('the answer');
    });
  }

  /** The ended run's status and spend, the answer text, the composition, and what its key reads. */
  function endOf(engine: Engine, session: Session, key: string): { spend: unknown; responseText: unknown; composition: unknown; byKey: string | undefined } {
    const db = engine.getRunHistory()!.getDb();
    const spend = db.prepare(`SELECT ${SPEND} FROM runs WHERE session_id = ? ORDER BY rowid DESC LIMIT 1`).get(session.sessionId);
    const { response_text: responseText, composition_json: composition } = db
      .prepare('SELECT response_text, composition_json FROM runs WHERE session_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(session.sessionId) as { response_text: unknown; composition_json: unknown };
    return { spend, responseText, composition, byKey: engine.getRunHistory()!.getLatestRunByClientKey(session.sessionId, key, 'owner')?.status };
  }

  /** The end and spend of the same turn recorded in full, as the reference. */
  async function fullEnd(): Promise<ReturnType<typeof endOf>> {
    const engine = await boot();
    const session = engine.createSession();
    answerWithUsage();
    await session.run('question', { clientKey: KEY });
    return endOf(engine, session, KEY);
  }

  it('a composition snapshot that throws costs only the composition: the run ends completed with its spend, and its key reads it as run', async () => {
    const full = await fullEnd();
    expect(full.byKey, 'control: a turn recorded in full reads as run').toBe('completed');
    expect(full.spend, 'control: the turn in full has a spend to compare').toMatchObject({ tokens_out: 340, tokens_cache_read: 800, tokens_cache_write: 150, tool_call_count: 1 });
    expect((full.spend as { cost_usd: number }).cost_usd, 'control: the turn in full has a cost').toBeGreaterThan(0);
    expect(full.composition, 'control: a turn recorded in full carries its composition').not.toBeNull();

    const engine = await boot();
    const session = engine.createSession();
    vi.spyOn(session.getAgent()!, 'snapshotComposition').mockImplementation(() => { throw new Error('cycle'); });
    answerWithUsage();
    await expect(session.run('question', { clientKey: KEY })).resolves.toBe('the answer');

    const end = endOf(engine, session, KEY);
    expect(end.spend).toEqual(full.spend);
    // The full record ran: the answer text replaced the empty text the row starts with.
    expect(end.responseText).not.toBe('');
    expect(end.composition).toBeNull();
    expect(end.byKey).toBe('completed');
  });

  it('a full record that fails on the answer text is followed by the end and the spend alone: the same spend as in full, no answer text, and its key reads it as run', async () => {
    const full = await fullEnd();
    expect((full.spend as { cost_usd: number }).cost_usd, 'control: the turn in full has a cost to compare').toBeGreaterThan(0);
    expect((full.spend as { tool_call_count: number }).tool_call_count, 'control: the turn in full called a tool').toBe(1);

    const engine = await boot();
    const session = engine.createSession();
    const history = engine.getRunHistory()!;
    const real = history.updateRun.bind(history);
    const update = vi.spyOn(history, 'updateRun').mockImplementation((id, params) => {
      if (params.responseText !== undefined) throw new Error('string or blob too big');
      real(id, params);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    answerWithUsage();
    await expect(session.run('question', { clientKey: KEY })).resolves.toBe('the answer');

    expect(update.mock.calls.some(([, p]) => p.responseText !== undefined), 'the full record was tried').toBe(true);
    const end = endOf(engine, session, KEY);
    expect(end.spend).toEqual(full.spend);
    // The run's row starts with an empty answer text; the second write leaves it as it was.
    expect(full.responseText, 'control: a turn recorded in full has its answer text').not.toBe('');
    expect(end.responseText).toBe('');
    expect(end.byKey).toBe('completed');
    // The reason the full record failed is logged, not swallowed.
    expect(warn.mock.calls.some(([m]) => typeof m === 'string' && m.includes('string or blob too big') && m.includes('kept without the answer text'))).toBe(true);
  });

  it('a log line that throws does not end a finished run as failed: it ends completed with its spend, and the answer reaches the caller', async () => {
    const full = await fullEnd();
    expect(full.byKey, 'control: a turn recorded in full reads as run').toBe('completed');

    const engine = await boot();
    const session = engine.createSession();
    const history = engine.getRunHistory()!;
    const real = history.updateRun.bind(history);
    const update = vi.spyOn(history, 'updateRun').mockImplementation((id, params) => {
      if (params.responseText !== undefined) throw new Error('string or blob too big');
      real(id, params);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => { throw new Error('log sink gone'); });
    answerWithUsage();
    await expect(session.run('question', { clientKey: KEY })).resolves.toBe('the answer');

    expect(update.mock.calls.some(([, p]) => p.responseText !== undefined), 'control: the full record was tried').toBe(true);
    expect(warn.mock.calls.some(([m]) => typeof m === 'string' && m.includes('kept without the answer text')), 'control: the kept line was tried').toBe(true);
    const end = endOf(engine, session, KEY);
    expect(end.spend).toEqual(full.spend);
    expect(end.byKey).toBe('completed');
  });

  it('a log line that throws after the end was kept does not report the run as still running', async () => {
    const engine = await boot();
    const session = engine.createSession();
    const history = engine.getRunHistory()!;
    const real = history.updateRun.bind(history);
    vi.spyOn(history, 'updateRun').mockImplementation((id, params) => {
      if (params.responseText !== undefined) throw new Error('string or blob too big');
      real(id, params);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation((m: unknown) => {
      if (typeof m === 'string' && m.includes('kept without the answer text')) throw new Error('log sink gone');
    });
    answerWithUsage();
    await expect(session.run('question', { clientKey: KEY })).resolves.toBe('the answer');

    expect(endOf(engine, session, KEY).byKey).toBe('completed');
    const keptAt = warn.mock.calls.findIndex(([m]) => typeof m === 'string' && m.includes('kept without the answer text'));
    expect(keptAt, 'control: the kept line was tried').toBeGreaterThanOrEqual(0);
    expect(warn.mock.results[keptAt]?.type, 'control: the kept line is the one that threw').toBe('throw');
    expect(warn.mock.calls.some(([m]) => typeof m === 'string' && m.includes('stays running'))).toBe(false);
  });

  it('when neither the end nor its warning can be recorded, the answer still reaches the caller and the run is not ended as failed', async () => {
    const engine = await boot();
    const session = engine.createSession();
    const history = engine.getRunHistory()!;
    const real = history.updateRun.bind(history);
    vi.spyOn(history, 'updateRun').mockImplementation((id, params) => {
      if (params.status === 'completed') throw new Error('disk full');
      real(id, params);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation((m: unknown) => {
      if (typeof m === 'string' && m.includes('stays running')) throw new Error('log sink gone');
    });
    answerWithUsage();
    await expect(session.run('question', { clientKey: KEY })).resolves.toBe('the answer');

    const stayAt = warn.mock.calls.findIndex(([m]) => typeof m === 'string' && m.includes('stays running'));
    expect(warn.mock.results[stayAt]?.type, 'control: the stays-running line was tried and threw').toBe('throw');
    expect(endOf(engine, session, KEY).byKey).toBe('running');
  });

  it('when the end cannot be recorded at all, the run stays running, a warning names it, and its key does not read it as run', async () => {
    const engine = await boot();
    const session = engine.createSession();
    const history = engine.getRunHistory()!;
    const real = history.updateRun.bind(history);
    vi.spyOn(history, 'updateRun').mockImplementation((id, params) => {
      if (params.status === 'completed') throw new Error('disk full');
      real(id, params);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    answerWithUsage();
    await expect(session.run('question', { clientKey: KEY })).resolves.toBe('the answer');

    const runId = (history.getDb().prepare('SELECT id FROM runs WHERE session_id = ?').get(session.sessionId) as { id: string }).id;
    expect(endOf(engine, session, KEY).byKey).toBe('running');
    expect(warn.mock.calls.some(([m]) => typeof m === 'string' && m.includes(runId) && m.includes('chat key'))).toBe(true);
  });
});

describe('a failed turn whose end cannot be recorded in full', { timeout: 60_000 }, () => {
  const SPEND = 'status, stop_reason, tokens_in, tokens_out, tokens_cache_read, tokens_cache_write, cost_usd, tool_call_count';

  /** A turn that calls a tool, reports its usage, then fails at the provider. */
  function failAfterUsage(): void {
    handler.mockResolvedValue('probed');
    mockProcess.mockImplementationOnce(async () => {
      await stream.onEvent?.({ type: 'turn_end', stop_reason: 'tool_use', usage: { input_tokens: 700, output_tokens: 90, cache_read_input_tokens: 500, cache_creation_input_tokens: 150 }, agent: 'lynox' });
      return toolUse('t1', {});
    });
    mockProcess.mockImplementationOnce(async () => {
      await stream.onEvent?.({ type: 'turn_end', stop_reason: 'end_turn', usage: { input_tokens: 500, output_tokens: 250, cache_read_input_tokens: 300, cache_creation_input_tokens: 0 }, agent: 'lynox' });
      throw new Error('provider went away');
    });
    mockProcess.mockRejectedValue(new Error('provider went away'));
  }

  /** The failed run's status and spend, and its texts. */
  function endOf(engine: Engine, session: Session): { spend: unknown; errorText: unknown; responseText: unknown } {
    const db = engine.getRunHistory()!.getDb();
    const spend = db.prepare(`SELECT ${SPEND} FROM runs WHERE session_id = ? ORDER BY rowid DESC LIMIT 1`).get(session.sessionId);
    const { error_text: errorText, response_text: responseText } = db
      .prepare('SELECT error_text, response_text FROM runs WHERE session_id = ? ORDER BY rowid DESC LIMIT 1')
      .get(session.sessionId) as { error_text: unknown; response_text: unknown };
    return { spend, errorText, responseText };
  }

  /** The same failed turn recorded in full, as the reference. */
  async function fullEnd(): Promise<ReturnType<typeof endOf>> {
    const engine = await boot();
    const session = engine.createSession();
    failAfterUsage();
    await expect(session.run('question')).rejects.toThrow('provider went away');
    return endOf(engine, session);
  }

  it('a full record that fails on the error text is followed by the end and the spend alone: failed, with the same spend as in full', async () => {
    const full = await fullEnd();
    expect(full.spend, 'control: the failed turn in full has a spend to compare').toMatchObject({ status: 'failed', tokens_out: 340, tokens_cache_read: 800, tokens_cache_write: 150, tool_call_count: 1 });
    expect((full.spend as { cost_usd: number }).cost_usd, 'control: the failed turn in full has a cost').toBeGreaterThan(0);
    expect(full.errorText, 'control: the failed turn in full has its error text').not.toBeNull();
    expect(full.responseText, 'control: the failed turn in full has its error message as its text').not.toBe('');

    const engine = await boot();
    const session = engine.createSession();
    const history = engine.getRunHistory()!;
    const real = history.updateRun.bind(history);
    const update = vi.spyOn(history, 'updateRun').mockImplementation((id, params) => {
      if (params.errorText !== undefined) throw new Error('string or blob too big');
      real(id, params);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    failAfterUsage();
    await expect(session.run('question')).rejects.toThrow('provider went away');

    expect(update.mock.calls.some(([, p]) => p.errorText !== undefined), 'the full record was tried').toBe(true);
    const end = endOf(engine, session);
    expect(end.spend).toEqual(full.spend);
    expect(end.errorText).toBeNull();
    // The run's row starts with an empty text; the second write leaves it as it was.
    expect(end.responseText).toBe('');
    // The reason the full record failed is logged, not swallowed.
    expect(warn.mock.calls.some(([m]) => typeof m === 'string' && m.includes('string or blob too big') && m.includes('kept without the error text'))).toBe(true);
  });

  it('a log line that throws does not take the place of the run\'s own error: the end and spend are kept and the error reaches the caller', async () => {
    const engine = await boot();
    const session = engine.createSession();
    const history = engine.getRunHistory()!;
    const real = history.updateRun.bind(history);
    vi.spyOn(history, 'updateRun').mockImplementation((id, params) => {
      if (params.errorText !== undefined) throw new Error('string or blob too big');
      real(id, params);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => { throw new Error('log sink gone'); });
    failAfterUsage();
    await expect(session.run('question')).rejects.toThrow('provider went away');
    expect(endOf(engine, session).spend).toMatchObject({ status: 'failed', tool_call_count: 1 });
  });

  it('when the end of a failed turn cannot be recorded at all, the run stays running and a warning names it', async () => {
    const engine = await boot();
    const session = engine.createSession();
    const history = engine.getRunHistory()!;
    const real = history.updateRun.bind(history);
    vi.spyOn(history, 'updateRun').mockImplementation((id, params) => {
      if (params.status === 'failed') throw new Error('disk full');
      real(id, params);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    failAfterUsage();
    await expect(session.run('question')).rejects.toThrow('provider went away');

    const runId = (history.getDb().prepare('SELECT id FROM runs WHERE session_id = ?').get(session.sessionId) as { id: string }).id;
    expect(endOf(engine, session).spend).toMatchObject({ status: 'running' });
    expect(warn.mock.calls.some(([m]) => typeof m === 'string' && m.includes(runId) && m.includes('could not be recorded') && m.includes('disk full'))).toBe(true);
  });
});

describe('a turn refused before its run', { timeout: 60_000 }, () => {
  it('a budget refusal keeps the keyed user row and writes no run; the repeat is refused again without the model', async () => {
    const engine = await boot();
    const session = engine.createSession();
    budget.refuse = 'Daily budget reached.';

    await session.run('over budget', { clientKey: KEY });
    await session.run('over budget', { clientKey: KEY });

    expect(mockProcess).not.toHaveBeenCalled();
    expect(runsOf(engine, session)).toEqual([]);
    const users = rowsOf(engine, session).filter((r) => r.role === 'user');
    expect(users).toHaveLength(2);
    expect(users.every((r) => r.client_key === KEY && r.display_only === 1)).toBe(true);
  });
});

describe('a keyed turn whose question could not be written ahead of its run', { timeout: 60_000 }, () => {
  /**
   * The thread store's writes of messages fail while `failing(n)` holds for the n-th one, as on a
   * full or locked disk. Returns the writes as they were asked for, failed ones included.
   */
  function failWrites(engine: Engine, failing: (n: number) => boolean): Array<{ roles: string; key: string | undefined; failed: boolean }> {
    const store = engine.getThreadStore()!;
    const write = store.appendMessages.bind(store);
    const asked: Array<{ roles: string; key: string | undefined; failed: boolean }> = [];
    vi.spyOn(store, 'appendMessages').mockImplementation((...args: Parameters<typeof write>) => {
      const failed = failing(asked.length + 1);
      asked.push({ roles: args[1].map((m) => m.role).join(','), key: args[6], failed });
      if (failed) throw new Error('disk I/O error');
      write(...args);
    });
    return asked;
  }

  /** The stored rows that carry a key, as role and key. */
  function keyedRows(engine: Engine, session: Session): Array<[string, string]> {
    return rowsOf(engine, session).filter((r) => r.client_key !== null).map((r) => [r.role, r.client_key ?? '']);
  }

  it('the run\'s first checkpoint writes the question with the key on its row, and on no answer or tool result row', async () => {
    const engine = await boot();
    const session = engine.createSession();
    const asked = failWrites(engine, (n) => n === 1);
    handler.mockResolvedValue('probed');
    mockProcess.mockResolvedValueOnce(toolUse('t1', {})).mockResolvedValueOnce(endTurn('done'));
    await session.run('hello', { clientKey: KEY });

    // Control: the write that failed is the question ahead of the run, with its key, and the next
    // one is the first checkpoint, the question with the first answer.
    expect(asked[0]).toEqual({ roles: 'user', key: KEY, failed: true });
    expect(asked[1]).toEqual({ roles: 'user,assistant', key: KEY, failed: false });
    const rows = rowsOf(engine, session);
    // Control: the turn left rows the key must not go on, a tool result (a user row) among them.
    expect(rows.map((r) => r.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(keyedRows(engine, session)).toEqual([['user', KEY]]);
    expect(rows[0]!.content_json).toContain('hello');
    expect(rows.slice(1).every((r) => r.client_key === null)).toBe(true);
    // The client finds its message after a reload.
    const shown = projectMessages(rows as Parameters<typeof projectMessages>[0]);
    expect(shown.filter((m) => 'client_key' in m).map((m) => [m.role, m.client_key])).toEqual([['user', KEY]]);
  });

  it('when the checkpoint fails too, the end of the run writes the question with the key on its row only', async () => {
    const engine = await boot();
    const session = engine.createSession();
    const asked = failWrites(engine, (n) => n <= 2);
    mockProcess.mockResolvedValueOnce(endTurn('done'));
    await session.run('hello', { clientKey: KEY });

    // Control: the question ahead of the run and the checkpoint failed, a third write followed.
    expect(asked.map((w) => [w.roles, w.failed])).toEqual([['user', true], ['user,assistant', true], ['user,assistant', false]]);
    expect(rowsOf(engine, session).map((r) => r.role)).toEqual(['user', 'assistant']);
    expect(keyedRows(engine, session)).toEqual([['user', KEY]]);
  });

  it('after a stop that keeps the steps so far, the question is written with the key on its row only', async () => {
    const engine = await boot();
    const session = engine.createSession();
    const disk = { full: true };
    const asked = failWrites(engine, () => disk.full);
    handler.mockResolvedValue('probed');
    mockProcess
      .mockResolvedValueOnce(toolUse('t1', {}))
      .mockImplementationOnce(() => new Promise((_res, rej) => { setTimeout(() => rej(new Error('Aborted')), 30); }));
    const turn = session.run('find the numbers', { clientKey: KEY });
    await untilCalls(2);
    disk.full = false;
    session.abort();
    await expect(turn).rejects.toBeInstanceOf(RunAbortedError);

    // Control: nothing of the turn was written before the stop, so the stop writes all of it.
    expect(asked.filter((w) => !w.failed).map((w) => w.roles)).toEqual(['user,assistant,user']);
    const rows = rowsOf(engine, session);
    expect(rows.map((r) => [r.role, r.display_only])).toEqual([['user', 0], ['assistant', 0], ['user', 0], ['assistant', 1]]);
    expect(keyedRows(engine, session)).toEqual([['user', KEY]]);
    expect(rows[0]!.content_json).toContain('find the numbers');
  });

  it('a stop during the first model call, before any step, writes the question with the key on its row', async () => {
    const engine = await boot();
    const session = engine.createSession();
    const asked = failWrites(engine, (n) => n === 1);
    mockProcess.mockImplementationOnce(() => new Promise((_res, rej) => { setTimeout(() => rej(new Error('Aborted')), 30); }));
    const turn = session.run('hello', { clientKey: KEY });
    await untilCalls(1);
    session.abort();
    await expect(turn).rejects.toBeInstanceOf(RunAbortedError);

    // Control: no step completed, so the question itself carries the stop and is the whole kept
    // prefix; it reaches the disk only through the stop's own write.
    expect(asked.map((w) => [w.roles, w.failed])).toEqual([['user', true], ['user', false]]);
    const rows = rowsOf(engine, session);
    expect(rows.map((r) => [r.role, r.display_only])).toEqual([['user', 0], ['assistant', 1]]);
    expect(keyedRows(engine, session)).toEqual([['user', KEY]]);
  });

  it('an earlier question still unwritten in the same delta does not get the later turn\'s key', async () => {
    const engine = await boot();
    const session = engine.createSession();
    const OTHER = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
    // Every write fails up to and including write number `failThrough`.
    const disk = { failThrough: Number.POSITIVE_INFINITY };
    const asked = failWrites(engine, (n) => n <= disk.failThrough);
    // The first turn finishes, but nothing of it reaches the disk.
    mockProcess.mockResolvedValueOnce(endTurn('first answer'));
    await session.run('first question', { clientKey: OTHER });
    expect(rowsOf(engine, session)).toEqual([]);
    // The second turn's question fails ahead of the run too; its checkpoint then writes both turns.
    disk.failThrough = asked.length + 1;
    mockProcess.mockResolvedValueOnce(endTurn('second answer'));
    await session.run('second question', { clientKey: KEY });

    // Control: the write that put both turns on disk carried the second turn's key.
    expect(asked.filter((w) => !w.failed)[0]).toEqual({ roles: 'user,assistant,user,assistant', key: KEY, failed: false });
    const rows = rowsOf(engine, session);
    expect(rows.map((r) => r.client_key)).toEqual([null, null, KEY, null]);
    expect(rows[0]!.content_json).toContain('first question');
    expect(rows[2]!.content_json).toContain('second question');
  });

  it('a stop before the agent heard the question writes the question with the key on its row', async () => {
    const engine = await boot();
    const session = engine.createSession();
    // The stop comes while the question is being written ahead of the run, which then fails.
    const store = engine.getThreadStore()!;
    const write = store.appendMessages.bind(store);
    let first = true;
    vi.spyOn(store, 'appendMessages').mockImplementation((...args: Parameters<typeof write>) => {
      if (first) { first = false; session.abort(); throw new Error('disk I/O error'); }
      write(...args);
    });
    await expect(session.run('hello', { clientKey: KEY })).rejects.toBeInstanceOf(RunAbortedError);

    // Control: the model was never called; the question and the stop are on disk.
    expect(mockProcess).not.toHaveBeenCalled();
    const rows = rowsOf(engine, session);
    expect(rows.map((r) => [r.role, r.display_only])).toEqual([['user', 0], ['assistant', 1]]);
    expect(keyedRows(engine, session)).toEqual([['user', KEY]]);
  });

  it('a turn without a key writes no key on any row when its question could not be written ahead', async () => {
    const engine = await boot();
    const session = engine.createSession();
    const asked = failWrites(engine, (n) => n === 1);
    mockProcess.mockResolvedValueOnce(endTurn('done'));
    await session.run('hello');

    expect(asked[0]).toEqual({ roles: 'user', key: undefined, failed: true });
    expect(rowsOf(engine, session).map((r) => r.role)).toEqual(['user', 'assistant']);
    expect(keyedRows(engine, session)).toEqual([]);
  });
});

describe('a keyed turn sent again after it did not finish', { timeout: 60_000 }, () => {
  it('after a failure: the new run hands the model the question, which the history holds once, before the answer', async () => {
    const engine = await boot();
    const session = engine.createSession();
    mockProcess.mockRejectedValue(new Error('boom'));
    await expect(session.run('what is due', { clientKey: KEY })).rejects.toThrow('boom');

    mockProcess.mockReset();
    mockProcess.mockResolvedValueOnce(endTurn('the invoice'));
    await expect(session.run('what is due', { clientKey: KEY })).resolves.toBe('the invoice');

    // The model got the question in the new run.
    expect(streamParams.at(-1)!.messages.some((m) => m.role === 'user' && userText(m).includes('what is due'))).toBe(true);
    // The model's history after a reload: the question once, as an API row, then the answer.
    const history = reload(engine, session);
    expect(history.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(history.filter((m) => m.role === 'user' && userText(m).includes('what is due'))).toHaveLength(1);
    // Both runs carry the key; the newer one is the turn's status.
    expect(runsOf(engine, session).map((r) => [r.status, r.client_key])).toEqual([['failed', KEY], ['completed', KEY]]);
    expect(engine.getRunHistory()!.getLatestRunByClientKey(session.sessionId, KEY, 'owner')?.status).toBe('completed');
  });

  it('after a stop with a kept prefix: the history is the one a resend without a key leaves', async () => {
    const stopThenResend = async (clientKey: string | undefined): Promise<string> => {
      const engine = await boot();
      const session = engine.createSession();
      mockProcess.mockReset();
      handler.mockReset();
      handler.mockImplementation((input: { n: number }) => Promise.resolve(`result ${String(input.n)}`));
      mockProcess
        .mockResolvedValueOnce(toolUse('tu_1', { n: 1 }))
        .mockImplementationOnce(() => new Promise((_res, rej) => { setTimeout(() => rej(new Error('Aborted')), 30); }));
      const opts = clientKey !== undefined ? { clientKey } : {};
      const turn = session.run('find the numbers', opts);
      await untilCalls(2);
      session.abort();
      await expect(turn).rejects.toBeInstanceOf(RunAbortedError);
      mockProcess.mockResolvedValueOnce(endTurn('found them'));
      await session.run('find the numbers', opts);
      return withoutClock(reload(engine, session));
    };

    const keyed = await stopThenResend(KEY);
    const plain = await stopThenResend(undefined);
    expect(keyed).toBe(plain);
    // The question stands twice, as it does after a resend without a key.
    expect(keyed.split('find the numbers').length - 1).toBe(2);
  });
});

describe('a turn opened with a loaded context, sent again after it did not finish', { timeout: 60_000 }, () => {
  // The server puts the loaded context in front of the typed text (`composedTask` in the run
  // route), so the context travels as part of the turn's question.
  const LOADED = '[Loaded approval apr-1]\nThe draft to discuss.';
  const task = `${closeLoadedContext(LOADED)}what is due`;
  const count = (messages: BetaMessageParam[]): number =>
    messages.filter((m) => m.role === 'user' && userText(m).includes('[Loaded approval apr-1]')).length;

  it('after a failure: the model gets the context once in the new run, and the history holds it once', async () => {
    const engine = await boot();
    const session = engine.createSession();
    mockProcess.mockRejectedValue(new Error('boom'));
    await expect(session.run(task, { clientKey: KEY })).rejects.toThrow('boom');

    mockProcess.mockReset();
    mockProcess.mockResolvedValueOnce(endTurn('the invoice'));
    await expect(session.run(task, { clientKey: KEY })).resolves.toBe('the invoice');

    // The turns' own model calls, not the title call after them: the ones that carry the clock line.
    const turnCalls = streamParams.filter((p) => p.messages.some((m) => m.role === 'user' && userText(m).includes('[Now:')));
    expect(turnCalls, 'positive control: one call for the failed turn, one for the new run').toHaveLength(2);
    const turnCall = turnCalls.at(-1);
    expect(count(turnCall!.messages), 'the model input of the new run').toBe(1);
    expect(count(reload(engine, session)), 'the history after a reload').toBe(1);
  });

  it('after a stop with a kept prefix: the context stands twice, as the question itself does', async () => {
    const engine = await boot();
    const session = engine.createSession();
    handler.mockImplementation((input: { n: number }) => Promise.resolve(`result ${String(input.n)}`));
    mockProcess
      .mockResolvedValueOnce(toolUse('tu_1', { n: 1 }))
      .mockImplementationOnce(() => new Promise((_res, rej) => { setTimeout(() => rej(new Error('Aborted')), 30); }));
    const turn = session.run(task, { clientKey: KEY });
    await untilCalls(2);
    session.abort();
    await expect(turn).rejects.toBeInstanceOf(RunAbortedError);
    mockProcess.mockResolvedValueOnce(endTurn('found them'));
    await session.run(task, { clientKey: KEY });

    const history = reload(engine, session);
    expect(history.filter((m) => m.role === 'user' && userText(m).includes('what is due')), 'positive control: the question stands twice').toHaveLength(2);
    expect(count(history), 'the context with each').toBe(2);
    // Each at the head of its own question, where the bubble and the title strip it.
    const questions = history.filter((m) => m.role === 'user' && userText(m).includes('what is due'));
    expect(questions.map((m) => userText(m).replace(/^\[Now:[^\]]*\]\n\n/, '').startsWith(closeLoadedContext(LOADED))), 'each copy opens its own question').toEqual([true, true]);
  });
});
