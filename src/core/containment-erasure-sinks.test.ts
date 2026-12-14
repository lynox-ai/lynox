/**
 * The erasure of a store connection's contained data, step (4): the contents of the
 * connection's chats go through the engine's sinks, from the ids the record holds. Real engine.db
 * and a real history.db (chats, runs, questions, captures). The profile's removal is held back
 * here, so a run stops at `history_done` with its mark set; the steps after it are in
 * `containment-erasure-finish.test.ts`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { ApiStore, type ApiProfile } from './api-store.js';
import { Containment } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import { RunHistory } from './run-history.js';
import { ThreadStore } from './thread-store.js';
import { PromptStore } from './prompt-store.js';
import { FALLBACK_MARKER } from './connection-erasure.js';
import { ContainedSinkRegistry, type ContainedSink } from './contained-sinks.js';
import { THREAD_CONTENT_SINKS, registerThreadContentSinks } from './thread-erasure.js';
import { ContainmentErasure, setContainmentErasureForTests } from './containment-erasure.js';

const X = 'shop-acme';
const Y = 'shop-other';
const MARK = 'store-content-91c2';

function storeProfile(id: string, shop: string): ApiProfile {
  return {
    id, name: id, base_url: `https://${shop}.myshopify.com`, description: 'store',
    auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } },
    custom_endpoint_ack: { accepted: true, hosts: [`${shop}.myshopify.com`], accepted_at: '2026-10-18T00:00:00.000Z' },
  } as ApiProfile;
}

let dir: string;
let engine: EngineDb;
let history: RunHistory;
let threads: ThreadStore;
let prompts: PromptStore;
let mirror: ContainmentMirror;
let containment: Containment;
let store: ApiStore;
let marked: string[];
let memoryFails: boolean;
let restoreSwitch: () => void;
let stderr: ReturnType<typeof vi.spyOn>;

function sinks(extra: readonly ContainedSink[] = []): ContainedSinkRegistry {
  const r = new ContainedSinkRegistry();
  registerThreadContentSinks(r, {
    knowledgeLayer: () => ({ markThreadDeleted: (t: string) => { if (memoryFails) throw new Error('database is locked'); marked.push(t); return 1; } }),
    durableStore: async () => null,
    threadStore: () => threads,
    promptStore: () => prompts,
    env: { LYNOX_DEBUG_WIRE_SINK: join(dir, 'none'), LYNOX_DEBUG_WIRE_RAW_SINK: join(dir, 'none-raw') },
  });
  for (const s of extra) r.register(s);
  return r;
}

function erasureWith(registry: ContainedSinkRegistry | null = sinks()): ContainmentErasure {
  return new ContainmentErasure({
    db: engine.getDb(),
    mirror,
    // The profile's removal fails, so the run stops after the sinks (step 5 is not under test here).
    apiStore: () => ({
      storedProfile: (id: string) => store.storedProfile(id),
      deleteRefusal: (...a: Parameters<ApiStore['deleteRefusal']>) => store.deleteRefusal(...a),
      unreadableSourceOf: (id: string) => store.unreadableSourceOf(id),
      knownProfiles: () => store.knownProfiles(),
      unreadableHolds: (name: string) => store.unreadableHolds(name),
      remove: () => { throw new Error('held back in this file'); },
    }),
    containment: () => containment,
    secretStore: () => ({ resolve: () => null }) as never,
    runs: () => null,
    waitBoundMs: 30,
    historyDb: () => history.getDb(),
    sinks: () => registry,
  });
}

/** A chat contained for `connectionId`, with a run, a spawned run and a question. */
function containedChat(t: string, connectionId: string): { run: string; child: string; prompt: string } {
  threads.createThread(t, { title: t });
  containment.contain({ kind: 'thread', id: t }, { kind: 'api', connectionId }, 'acme.myshopify.com');
  const run = history.insertRun({ sessionId: t, taskText: MARK, modelTier: 'sonnet', modelId: 'm' });
  const child = history.insertRun({ spawnParentId: run, taskText: MARK, modelTier: 'sonnet', modelId: 'm' });
  history.getDb().prepare('UPDATE runs SET cost_usd = 0.5 WHERE id = ?').run(run);
  const prompt = prompts.insertAskUser(t, `${MARK} question`);
  return { run, child, prompt };
}

const taskText = (runId: string): string | undefined =>
  (history.getDb().prepare('SELECT task_text AS t FROM runs WHERE id = ?').get(runId) as { t: string } | undefined)?.t;
const cost = (runId: string): number | undefined =>
  (history.getDb().prepare('SELECT cost_usd AS c FROM runs WHERE id = ?').get(runId) as { c: number } | undefined)?.c;
const containedRows = (): unknown[] => engine.getDb().prepare('SELECT * FROM contained ORDER BY connection_id, container_kind, container_id').all();
const mirrorRows = (): unknown[] => history.getDb().prepare('SELECT * FROM contained_threads ORDER BY thread_id').all();
const openMarks = (): number => (engine.getDb().prepare('SELECT COUNT(*) AS n FROM containment_erasures WHERE released_at IS NULL').get() as { n: number }).n;
const snapshotCount = (runId: string): number =>
  (history.getDb().prepare('SELECT COUNT(*) AS n FROM wire_snapshots WHERE run_id = ?').get(runId) as { n: number }).n;
function snapshot(runId: string): void {
  history.getDb().prepare(`INSERT INTO wire_snapshots (run_id, turn_index, model, provider, system_prompt_hash, user_message,
    user_message_chars, tool_names, tool_count, max_tokens, ephemeral_tail_present, ephemeral_tail_chars, captured_at)
    VALUES (?, 0, 'm', 'p', 'h', ?, 1, '[]', 0, 1, 0, 0, 1)`).run(runId, MARK);
}
const record = (id: string): { phase: string; state: string; derived_json: string; sinks_json: string } =>
  engine.getDb().prepare('SELECT phase, state, derived_json, sinks_json FROM containment_erasures WHERE id = ?').get(id) as never;

async function begin(e: ContainmentErasure): Promise<string> {
  const begun = e.begin(X);
  if (begun.kind !== 'started') throw new Error(`fixture: begin answered ${begun.kind}`);
  await e.runOnce(begun.id);
  return begun.id;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-erasure-sinks-'));
  engine = new EngineDb(join(dir, 'engine.db'), '');
  history = new RunHistory(join(dir, 'history.db'));
  history.getDb().exec(HISTORY_MARKERS_DDL);
  threads = new ThreadStore(history.getDb());
  prompts = new PromptStore(history.getDb());
  mirror = new ContainmentMirror(history.getDb());
  containment = new Containment(engine.getDb(), mirror);
  store = new ApiStore();
  expect(store.register(storeProfile(X, 'acme'))).toBe(true);
  expect(store.register(storeProfile(Y, 'other'))).toBe(true);
  marked = [];
  memoryFails = false;
  restoreSwitch = setContainmentErasureForTests(true);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  stderr.mockRestore();
  restoreSwitch();
  engine.close();
  history.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('the contents of a connection\'s chats go, through every sink', () => {
  it('erases X\'s chats and their runs\' content, keeps the cost, and leaves Y\'s chat as it was', async () => {
    const a = containedChat('t-x', X);
    const b = containedChat('t-y', Y);
    const id = await begin(erasureWith());
    expect(marked).toEqual(['t-x']);
    expect(threads.getThread('t-x')).toBeUndefined();
    expect(taskText(a.run)).toBe(FALLBACK_MARKER);
    expect(taskText(a.child)).toBe(FALLBACK_MARKER);
    expect(cost(a.run)).toBe(0.5);
    expect(prompts.getById(a.prompt)).toMatchObject({ status: 'expired', closed_reason: 'thread_deleted' });
    expect(threads.getThread('t-y')).toBeDefined();
    expect(taskText(b.run)).toBe(MARK);
    expect(prompts.getById(b.prompt)).toMatchObject({ status: 'pending' });
    expect(record(id)).toMatchObject({ phase: 'history_done', state: 'running' });
  });

  it('keeps every contained row and every copy of one, of X and of Y, and the chat still reads contained', async () => {
    containedChat('t-x', X);
    containedChat('t-y', Y);
    const before = { contained: containedRows(), copy: mirrorRows() };
    expect(before.contained).toHaveLength(2);
    await begin(erasureWith());
    expect(containedRows()).toEqual(before.contained);
    expect(mirrorRows()).toEqual(before.copy);
    // A run of the erased chat out of reach still reads its chat as contained.
    expect(containment.isContained({ threadId: 't-x' })).toBe(true);
  });

  it('records what it derived before it deleted, and every sink done; the mark stays', async () => {
    const a = containedChat('t-x', X);
    const e = erasureWith();
    let beforeDelete: { threads: string[]; runs: string[] } | null = null;
    e.seams.afterStage = (at, stage) => {
      if (stage !== 'own') return;
      // The memory stores are marked, nothing is deleted yet: the ids are recorded already.
      expect(threads.getThread('t-x')).toBeDefined();
      beforeDelete = JSON.parse(record(at).derived_json) as { threads: string[]; runs: string[] };
    };
    const id = await begin(e);
    expect(beforeDelete).toMatchObject({ threads: ['t-x'] });
    expect(beforeDelete!.runs.sort()).toEqual([a.run, a.child].sort());
    const derived = JSON.parse(record(id).derived_json) as { threads: string[]; runs: string[] };
    expect(derived.threads).toEqual(['t-x']);
    expect(derived.runs.sort()).toEqual([a.run, a.child].sort());
    const states = JSON.parse(record(id).sinks_json) as Record<string, { state: string }>;
    expect(Object.keys(states).sort()).toEqual([...THREAD_CONTENT_SINKS].sort());
    expect(Object.values(states).every((s) => s.state === 'done')).toBe(true);
    expect(openMarks()).toBe(1);
  });

  it('without sinks the run still stops at enumerated', async () => {
    containedChat('t-x', X);
    const id = await begin(erasureWith(null));
    expect(record(id).phase).toBe('enumerated');
    expect(threads.getThread('t-x')).toBeDefined();
  });
});

describe('a run that stops part way is finished from its record', () => {
  it('a crash after the engine transaction: the next attempt runs only what is left', async () => {
    const a = containedChat('t-x', X);
    const engineCalls: number[] = [];
    const engineSink: ContainedSink = { name: 'engine-rows', reads: ['threads'], target: { kind: 'tx', db: 'engine' }, erase: () => { engineCalls.push(1); return 0; } };
    const registry = sinks([engineSink]);
    const e = erasureWith(registry);
    e.seams.afterStage = (_id, stage) => { if (stage === 'engine') throw new Error('crash'); };
    const id = await begin(e);
    expect(record(id).phase).toBe('engine_done');
    expect(engineCalls).toEqual([1]);
    expect(threads.getThread('t-x')).toBeDefined();
    expect(taskText(a.run)).toBe(MARK);
    expect(prompts.getById(a.prompt)).toMatchObject({ status: 'pending' });
    // A restart: a new runner over the same record. The memory stores and the engine step are not
    // run again (a second marking would count twice), history and the rest are.
    marked = [];
    const again = erasureWith(registry);
    await again.runOnce(id);
    expect(marked).toEqual([]);
    expect(engineCalls).toEqual([1]);
    expect(threads.getThread('t-x')).toBeUndefined();
    expect(taskText(a.run)).toBe(FALLBACK_MARKER);
    expect(prompts.getById(a.prompt)).toMatchObject({ status: 'expired' });
    expect(record(id).phase).toBe('history_done');
  });

  it('a finished run tried again after the chat\'s workflow added a run erases that run, and runs nothing else again', async () => {
    const a = containedChat('t-x', X);
    const pipeline = 'wfrun-going';
    history.insertPipelineRun({ id: pipeline, manifestName: 'm', status: 'running', manifestJson: '{}', originThreadId: 't-x', workflowId: 'wf-going' });
    const calls: string[] = [];
    const probe: ContainedSink = { name: 'probe', reads: ['runs'], target: { kind: 'afterCommit' }, afterCommit: (ctx) => { calls.push(ctx.containerIds.runs.join(',')); } };
    const registry = sinks([probe]);
    const id = await begin(erasureWith(registry));
    expect(record(id).phase).toBe('history_done');
    expect(calls).toHaveLength(1);
    const first = JSON.parse(record(id).sinks_json) as Record<string, unknown>;
    // The workflow, still going, ran a step after the chat was erased.
    const step = history.insertRun({ sessionId: pipeline, spawnParentId: pipeline, taskText: MARK, modelTier: 'sonnet', modelId: 'm' });
    snapshot(step);
    marked = [];
    // The chats and their workflow runs are as the first attempt left them: the prompts are not withdrawn again.
    const withdraw = vi.spyOn(prompts, 'withdrawForDeletedThread');
    await erasureWith(registry).runOnce(id);
    expect(withdraw).not.toHaveBeenCalled();
    expect(marked).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.split(',')).toContain(step);
    expect(snapshotCount(step)).toBe(0);
    const states = JSON.parse(record(id).sinks_json) as Record<string, { covered?: { runs?: string[] } }>;
    expect(states['wire-snapshots']!.covered!.runs).toEqual([a.run, a.child, step].sort());
    // The sinks that read only the chats did not run again: their records are as the first left them.
    for (const name of ['memory-source', 'run-content', 'threads']) expect(states[name]).toEqual(first[name]);
    // Tried once more with nothing new: no sink runs, and no record changes.
    await erasureWith(registry).runOnce(id);
    expect(calls).toHaveLength(2);
    expect(JSON.parse(record(id).sinks_json)).toEqual(states);
  });

  it('a sink recorded done without the ids it ran over runs again', async () => {
    containedChat('t-x', X);
    const calls: number[] = [];
    const probe: ContainedSink = { name: 'probe', reads: ['runs'], target: { kind: 'afterCommit' }, afterCommit: () => { calls.push(1); } };
    const registry = sinks([probe]);
    const id = await begin(erasureWith(registry));
    expect(calls).toHaveLength(1);
    // As a record written before the ids it ran over were kept: done, nothing covered.
    const states = JSON.parse(record(id).sinks_json) as Record<string, unknown>;
    states['probe'] = { state: 'done', count: 0 };
    engine.getDb().prepare('UPDATE containment_erasures SET sinks_json = ? WHERE id = ?').run(JSON.stringify(states), id);
    marked = [];
    await erasureWith(registry).runOnce(id);
    expect(calls).toHaveLength(2);
    expect(marked).toEqual([]);
  });

  it('a memory store that fails leaves every chat and the record pending; the next attempt completes it', async () => {
    const a = containedChat('t-x', X);
    memoryFails = true;
    const e = erasureWith();
    const id = await begin(e);
    expect(record(id).phase).toBe('enumerated');
    expect(threads.getThread('t-x')).toBeDefined();
    expect(taskText(a.run)).toBe(MARK);
    expect(JSON.parse(record(id).sinks_json)).toMatchObject({ 'memory-source': { state: 'pending' } });
    expect(openMarks()).toBe(1);
    memoryFails = false;
    await e.runOnce(id);
    expect(threads.getThread('t-x')).toBeUndefined();
    expect(record(id).phase).toBe('history_done');
  });

  it('a step after the commit that fails stays pending, and the next attempt runs only that step', async () => {
    containedChat('t-x', X);
    let fail = true;
    const calls: string[] = [];
    const late: ContainedSink = { name: 'late', reads: ['runs'], target: { kind: 'afterCommit' }, afterCommit: () => { calls.push('late'); if (fail) throw new Error('not yet'); } };
    const e = erasureWith(sinks([late]));
    const id = await begin(e);
    expect(JSON.parse(record(id).sinks_json)).toMatchObject({ late: { state: 'pending' }, threads: { state: 'done' } });
    expect(openMarks()).toBe(1);
    fail = false;
    marked = [];
    await e.runOnce(id);
    expect(calls).toEqual(['late', 'late']);
    expect(marked).toEqual([]);
    expect(JSON.parse(record(id).sinks_json)).toMatchObject({ late: { state: 'done' } });
  });

  it('erases the chats the record froze, not a chat contained for X after the run started', async () => {
    containedChat('t-x', X);
    const e = erasureWith();
    let later = false;
    e.seams.afterStage = (_id, stage) => {
      if (stage !== 'own' || later) return;
      later = true;
      // The trigger refuses a new contained row while the mark is set.
      expect(() => containment.contain({ kind: 'thread', id: 't-late' }, { kind: 'api', connectionId: X }, 'acme.myshopify.com')).toThrow(/being erased/);
    };
    const id = await begin(e);
    expect(later).toBe(true);
    expect(threads.getThread('t-x')).toBeUndefined();
    expect((JSON.parse(record(id).derived_json) as { threads: string[] }).threads).toEqual(['t-x']);
  });
});
