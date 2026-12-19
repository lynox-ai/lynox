/**
 * The sinks a chat's content is erased through, on a real history.db: what each built-in sink
 * removes, the order (own stores first, then one engine transaction, then one history
 * transaction, then what follows the commits), what a failure at each stage leaves, and the registry's own rules. The user's delete
 * of a chat and the erasure of a store connection both run through `eraseThreads`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from './run-history.js';
import { ThreadStore } from './thread-store.js';
import { PromptStore } from './prompt-store.js';
import { FALLBACK_MARKER } from './connection-erasure.js';
import { CONTAINED_KEYWORD_TOOLS, CONTAINED_STORE_TOOLS, CONTAINED_TOOLS } from './containment.js';
import { KEYWORD_CARDS_SINK, keywordCardsSink } from './keyword-cards.js';
import ts from 'typescript';
import { parseSource } from '../../tests/helpers/source-calls.js';
import { artifactsStampedSink, datastoreStampedSink } from './stamped-sinks.js';
import { FOLLOW_UP_TOOL_NAME } from './follow-up-fallback.js';
import {
  ContainedSinkRegistry, NO_CONTAINED_IDS, type ContainedAfterCommitSink, type ContainedOwnSink, type ContainedSink, type ContainedSinkCtx,
  type ContainedSinkIds, type ContainedTxSink,
} from './contained-sinks.js';
import {
  CHAT_CLEANUP_BATCH, ContainedSinkError, THREAD_CONTENT_SINKS, coverageOf, eraseThreads, recordChatCleanup, registerThreadContentSinks, retryChatCleanups,
  settleChatCleanup, threadErasureIds, type ThreadContentStores,
} from './thread-erasure.js';
import { recordExecutedState, getExecutedResult } from '../tools/builtin/pipeline.js';

const MARK = 'chat-content-7f3a';

let dir: string;
let history: RunHistory;
let threads: ThreadStore;
let prompts: PromptStore;
let marked: string[];
let durableMarked: string[];
let memoryFails: Error | null;
let durableFails: Error | null;
let env: NodeJS.ProcessEnv;

function stores(): ThreadContentStores {
  return {
    knowledgeLayer: () => ({ markThreadDeleted: (t: string) => { if (memoryFails) throw memoryFails; marked.push(t); return 1; } }),
    durableStore: async () => ({ markThreadDeleted: (t: string) => { if (durableFails) throw durableFails; durableMarked.push(t); return 1; } }),
    threadStore: () => threads,
    promptStore: () => prompts,
    env,
  };
}

function registry(extra: readonly ContainedSink[] = []): ContainedSinkRegistry {
  const r = new ContainedSinkRegistry();
  registerThreadContentSinks(r, stores());
  for (const s of extra) r.register(s);
  return r;
}

function snapshot(runId: string): void {
  history.getDb().prepare(`INSERT INTO wire_snapshots (run_id, turn_index, model, provider, system_prompt_hash, user_message,
    user_message_chars, tool_names, tool_count, max_tokens, ephemeral_tail_present, ephemeral_tail_chars, captured_at)
    VALUES (?, 0, 'm', 'p', 'h', ?, 1, '[]', 0, 1, 0, 0, 1)`).run(runId, MARK);
}

interface Seeded { run: string; child: string; pipeline: string; prompt: string; stepPrompt: string }

/** One chat with a run, a run it spawned, a workflow it started (whose step asks under the workflow run's id), questions and captures. */
function seedChat(t: string): Seeded {
  threads.createThread(t, { title: `chat ${t}` });
  const run = history.insertRun({ sessionId: t, taskText: MARK, modelTier: 'sonnet', modelId: 'm' });
  const child = history.insertRun({ spawnParentId: run, taskText: MARK, modelTier: 'sonnet', modelId: 'm' });
  const pipeline = `wfrun-${t}`;
  history.insertPipelineRun({ id: pipeline, manifestName: 'm', status: 'running', manifestJson: '{}', originThreadId: t, workflowId: `wf-${t}` });
  const prompt = prompts.insertAskUser(t, `${MARK} question`);
  const stepPrompt = prompts.insertAskUser(pipeline, `${MARK} step question`);
  snapshot(run);
  snapshot(child);
  writeFileSync(join(env['LYNOX_DEBUG_WIRE_SINK']!, `wire-${run}-t0-1.json`), MARK);
  writeFileSync(join(env['LYNOX_DEBUG_WIRE_RAW_SINK']!, `raw-${child}-t1-2.json`), MARK);
  // Recorded by a retry from another chat: only the workflow's id joins it to this chat.
  recordExecutedState(`wf-${t}`, { originThreadId: `retry-of-${t}` } as never);
  return { run, child, pipeline, prompt, stepPrompt };
}

function taskText(runId: string): string | undefined {
  return (history.getDb().prepare('SELECT task_text AS t FROM runs WHERE id = ?').get(runId) as { t: string } | undefined)?.t;
}
function snapshots(runId: string): number {
  return (history.getDb().prepare('SELECT COUNT(*) AS n FROM wire_snapshots WHERE run_id = ?').get(runId) as { n: number }).n;
}
function captureFiles(): string[] {
  return [...readdirSync(env['LYNOX_DEBUG_WIRE_SINK']!), ...readdirSync(env['LYNOX_DEBUG_WIRE_RAW_SINK']!)].sort();
}

async function deleteChat(t: string, r = registry()) {
  return eraseThreads(r, { history: history.getDb(), engine: null }, {
    kind: 'chat', connectionId: null, containerIds: () => threadErasureIds(history.getDb(), [t]),
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'thread-erasure-'));
  history = new RunHistory(join(dir, 'history.db'));
  threads = new ThreadStore(history.getDb());
  prompts = new PromptStore(history.getDb());
  marked = [];
  durableMarked = [];
  memoryFails = null;
  durableFails = null;
  env = { LYNOX_DEBUG_WIRE_SINK: join(dir, 'wire-sink'), LYNOX_DEBUG_WIRE_RAW_SINK: join(dir, 'wire-sink-raw') };
  mkdirSync(env['LYNOX_DEBUG_WIRE_SINK']!, { mode: 0o700 });
  mkdirSync(env['LYNOX_DEBUG_WIRE_RAW_SINK']!, { mode: 0o700 });
});

afterEach(() => {
  history.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('the built-in sinks, through one chat delete', () => {
  it('registers the built-ins in their order', () => {
    expect(registry().names()).toEqual([...THREAD_CONTENT_SINKS]);
  });

  it('erases every store a chat\'s content is in, and leaves another chat as it was', async () => {
    const a = seedChat('chat-a');
    const b = seedChat('chat-b');
    const result = await deleteChat('chat-a');
    expect(result.ok).toBe(true);
    // memory-source: both stores marked, for this chat only.
    expect(marked).toEqual(['chat-a']);
    expect(durableMarked).toEqual(['chat-a']);
    // run-content: the run and the run it spawned are blanked; the rows stay (cost ledger).
    expect(taskText(a.run)).toBe(FALLBACK_MARKER);
    expect(taskText(a.child)).toBe(FALLBACK_MARKER);
    // threads: the chat is gone.
    expect(threads.getThread('chat-a')).toBeUndefined();
    // wire-snapshots: of the run and of the run it spawned.
    expect(snapshots(a.run)).toBe(0);
    expect(snapshots(a.child)).toBe(0);
    // prompts: the chat's and the workflow step's questions are withdrawn.
    expect(prompts.getById(a.prompt)).toMatchObject({ status: 'expired', closed_reason: 'thread_deleted' });
    expect(prompts.getById(a.stepPrompt)).toMatchObject({ status: 'expired', closed_reason: 'thread_deleted' });
    // pipeline-memory: the workflow's step outputs are forgotten.
    expect(getExecutedResult(`wf-chat-a`)).toBeUndefined();
    // wire-sink-files: the capture's files of both runs are unlinked.
    expect(captureFiles()).toEqual([`raw-${b.child}-t1-2.json`, `wire-${b.run}-t0-1.json`].sort());
    // The other chat: untouched.
    expect(taskText(b.run)).toBe(MARK);
    expect(threads.getThread('chat-b')).toBeDefined();
    expect(snapshots(b.run)).toBe(1);
    expect(prompts.getById(b.prompt)).toMatchObject({ status: 'pending' });
    expect(getExecutedResult(`wf-chat-b`)).toBeDefined();
  });

  it('reports each sink as done with what it erased', async () => {
    seedChat('chat-a');
    const result = await deleteChat('chat-a');
    if (!result.ok) throw new Error('fixture: the delete failed');
    const by = Object.fromEntries(result.sinks.map((s) => [s.name, s]));
    expect(Object.keys(by).sort()).toEqual([...THREAD_CONTENT_SINKS].sort());
    expect(result.sinks.every((s) => s.state === 'done')).toBe(true);
    expect(by['threads']!.count).toBe(1);
    expect(by['wire-snapshots']!.count).toBe(2);
  });

  it('keeps a file of another run whose id only starts like the chat\'s run', async () => {
    const a = seedChat('chat-a');
    writeFileSync(join(env['LYNOX_DEBUG_WIRE_SINK']!, `wire-${a.run}x-t0-1.json`), MARK);
    await deleteChat('chat-a');
    expect(captureFiles()).toContain(`wire-${a.run}x-t0-1.json`);
  });
});

describe('the order, and what a failure leaves', () => {
  it('a memory store that fails leaves the chat, its runs and its questions as they were', async () => {
    const a = seedChat('chat-a');
    durableFails = new Error('disk I/O error');
    const result = await deleteChat('chat-a');
    expect(result).toMatchObject({ ok: false, stage: 'own', failed: ['durable knowledge: disk I/O error'] });
    expect(threads.getThread('chat-a')).toBeDefined();
    expect(taskText(a.run)).toBe(MARK);
    expect(snapshots(a.run)).toBe(1);
    expect(prompts.getById(a.prompt)).toMatchObject({ status: 'pending' });
    expect(captureFiles()).toHaveLength(2);
  });

  it('names both memory stores when both fail', async () => {
    seedChat('chat-a');
    memoryFails = new Error('database is locked');
    durableFails = new Error('disk I/O error');
    const result = await deleteChat('chat-a');
    expect(result).toMatchObject({ ok: false, stage: 'own', failed: ['memories: database is locked', 'durable knowledge: disk I/O error'] });
  });

  it('a history sink that throws rolls the whole history transaction back', async () => {
    const a = seedChat('chat-a');
    const boom: ContainedSink = { name: 'boom', reads: ['threads'], target: { kind: 'tx', db: 'history' }, erase: () => { throw new Error('boom'); } };
    const result = await deleteChat('chat-a', registry([boom]));
    expect(result).toMatchObject({ ok: false, stage: 'history' });
    expect(threads.getThread('chat-a')).toBeDefined();
    expect(taskText(a.run)).toBe(MARK);
    expect(snapshots(a.run)).toBe(1);
    // Nothing after the commit ran either.
    expect(prompts.getById(a.prompt)).toMatchObject({ status: 'pending' });
  });

  it('an engine sink with no engine.db stops before history.db is touched', async () => {
    const a = seedChat('chat-a');
    const engineSink: ContainedSink = { name: 'engine-rows', reads: ['threads'], target: { kind: 'tx', db: 'engine' }, erase: () => 0 };
    const result = await deleteChat('chat-a', registry([engineSink]));
    expect(result).toMatchObject({ ok: false, stage: 'engine' });
    expect(threads.getThread('chat-a')).toBeDefined();
    expect(taskText(a.run)).toBe(MARK);
    expect(prompts.getById(a.prompt)).toMatchObject({ status: 'pending' });
  });

  it('an engine sink that throws leaves the chat whole, and deleting again erases all of it', async () => {
    const a = seedChat('chat-a');
    const engineDb = new RunHistory(join(dir, 'engine-stand-in.db')).getDb();
    let fail = true;
    const engineSink: ContainedSink = { name: 'engine-rows', reads: ['threads'], target: { kind: 'tx', db: 'engine' }, erase: () => { if (fail) throw new Error('engine locked'); return 1; } };
    const r = registry([engineSink]);
    const run = () => eraseThreads(r, { history: history.getDb(), engine: engineDb }, {
      kind: 'chat', connectionId: null, containerIds: () => threadErasureIds(history.getDb(), ['chat-a']),
    });
    expect(await run()).toMatchObject({ ok: false, stage: 'engine' });
    expect(threads.getThread('chat-a')).toBeDefined();
    expect(taskText(a.run)).toBe(MARK);
    expect(snapshots(a.run)).toBe(1);
    expect(prompts.getById(a.prompt)).toMatchObject({ status: 'pending' });
    fail = false;
    const again = await run();
    expect(again.ok).toBe(true);
    expect(again.sinks.find((s) => s.name === 'engine-rows')).toMatchObject({ state: 'done', count: 1 });
    expect(threads.getThread('chat-a')).toBeUndefined();
    expect(taskText(a.run)).toBe(FALLBACK_MARKER);
    expect(prompts.getById(a.prompt)).toMatchObject({ status: 'expired' });
    engineDb.close();
  });

  it('engine rows gone and the history transaction failed: the chat is still there and opens', async () => {
    const a = seedChat('chat-a');
    threads.appendMessages('chat-a', [{ role: 'user', content: [{ type: 'text', text: MARK }] }], 0, { message_count: 1 });
    const engineDb = new RunHistory(join(dir, 'engine-stand-in.db')).getDb();
    engineDb.exec('CREATE TABLE engine_rows (thread_id TEXT); INSERT INTO engine_rows VALUES (\'chat-a\')');
    const engineSink: ContainedSink = {
      name: 'engine-rows', reads: ['threads'], target: { kind: 'tx', db: 'engine' },
      erase: (ctx, tx) => { let n = 0; for (const t of ctx.containerIds.threads) n += tx.prepare('DELETE FROM engine_rows WHERE thread_id = ?').run(t).changes; return n; },
    };
    const boom: ContainedSink = { name: 'boom', reads: ['threads'], target: { kind: 'tx', db: 'history' }, erase: () => { throw new Error('boom'); } };
    const result = await eraseThreads(registry([engineSink, boom]), { history: history.getDb(), engine: engineDb }, {
      kind: 'chat', connectionId: null, containerIds: () => threadErasureIds(history.getDb(), ['chat-a']),
    });
    expect(result).toMatchObject({ ok: false, stage: 'history' });
    expect((engineDb.prepare('SELECT COUNT(*) AS n FROM engine_rows').get() as { n: number }).n).toBe(0);
    expect(threads.getThread('chat-a')).toMatchObject({ id: 'chat-a', message_count: 1 });
    expect(threads.getMessages('chat-a').map((m) => m.role)).toEqual(['user']);
    expect(taskText(a.run)).toBe(MARK);
    engineDb.close();
  });

  it('ids that cannot be read erase nothing', async () => {
    const a = seedChat('chat-a');
    const result = await eraseThreads(registry(), { history: history.getDb(), engine: null }, {
      kind: 'chat', connectionId: null, containerIds: () => { throw new Error('no such table: runs'); },
    });
    expect(result).toMatchObject({ ok: false, stage: 'reach' });
    expect(marked).toEqual([]);
    expect(threads.getThread('chat-a')).toBeDefined();
    expect(taskText(a.run)).toBe(MARK);
  });

  it('a step after the commit that fails is reported, and the others still run', async () => {
    const a = seedChat('chat-a');
    const late: ContainedSink = { name: 'late', reads: ['threads'], target: { kind: 'afterCommit' }, afterCommit: () => { throw new ContainedSinkError(['gone wrong']); } };
    const r = new ContainedSinkRegistry();
    r.register(late);
    registerThreadContentSinks(r, stores());
    const result = await deleteChat('chat-a', r);
    if (!result.ok) throw new Error('fixture: the delete stopped');
    expect(result.sinks.find((s) => s.name === 'late')).toEqual({ name: 'late', state: 'failed', count: 0, failed: ['gone wrong'] });
    expect(prompts.getById(a.prompt)).toMatchObject({ status: 'expired' });
  });

  it('reaches a run the chat started while the memory stores were marked', async () => {
    seedChat('chat-a');
    let late = '';
    const r = new ContainedSinkRegistry();
    r.register({
      name: 'memory-slow', reads: ['threads'], target: { kind: 'own', store: 'test' },
      erase: async () => { if (late === '') late = history.insertRun({ sessionId: 'chat-a', taskText: MARK, modelTier: 'sonnet', modelId: 'm' }); return 0; },
    });
    registerThreadContentSinks(r, stores());
    const result = await deleteChat('chat-a', r);
    expect(result.ok).toBe(true);
    expect(taskText(late)).toBe(FALLBACK_MARKER);
    expect(result.ids.runs).toContain(late);
  });

  it('skips a sink whose record covers every id it reads, and runs one that has not seen them all', async () => {
    const a = seedChat('chat-a');
    const ids = threadErasureIds(history.getDb(), ['chat-a']);
    const r = registry();
    const sink = (n: string): ContainedSink => r.all().find((s) => s.name === n)!;
    const result = await eraseThreads(r, { history: history.getDb(), engine: null }, {
      kind: 'chat', connectionId: null, containerIds: ids,
    }, {
      covered: {
        'memory-source': coverageOf(sink('memory-source'), ids),
        threads: coverageOf(sink('threads'), ids),
        // Covered before the chat's spawned run was reached: runs again over both.
        'wire-snapshots': { runs: [a.run] },
      },
    });
    expect(result.ok).toBe(true);
    expect(result.sinks.map((s) => s.name)).not.toContain('memory-source');
    expect(result.sinks.map((s) => s.name)).not.toContain('threads');
    expect(marked).toEqual([]);
    expect(threads.getThread('chat-a')).toBeDefined();
    expect(result.sinks.find((s) => s.name === 'wire-snapshots')).toMatchObject({ state: 'done', count: 2, covered: { runs: [a.child, a.run].sort() } });
    expect(snapshots(a.child)).toBe(0);
  });

  it('a done sink records the ids it ran over, by the lists it reads', async () => {
    const a = seedChat('chat-a');
    const result = await deleteChat('chat-a');
    if (!result.ok) throw new Error('fixture: the delete failed');
    const by = Object.fromEntries(result.sinks.map((s) => [s.name, s]));
    expect(by['memory-source']!.covered).toEqual({ threads: ['chat-a'] });
    expect(by['wire-snapshots']!.covered).toEqual({ runs: [a.child, a.run].sort() });
    expect(by['prompts']!.covered).toEqual({ threads: ['chat-a'], pipelines: [a.pipeline] });
    expect(by['pipeline-memory']!.covered).toEqual({ threads: ['chat-a'], workflows: ['wf-chat-a'] });
  });

  it('chats that differ in the second read stop the delete with every chat there', async () => {
    const a = seedChat('chat-a');
    let reads = 0;
    const result = await eraseThreads(registry(), { history: history.getDb(), engine: null }, {
      kind: 'chat', connectionId: null,
      containerIds: () => { reads += 1; return threadErasureIds(history.getDb(), reads === 1 ? ['chat-a'] : ['chat-a', 'chat-x']); },
    });
    expect(result).toMatchObject({ ok: false, stage: 'reach' });
    expect(reads).toBe(2);
    expect(marked).toEqual(['chat-a']);
    expect(threads.getThread('chat-a')).toBeDefined();
    expect(taskText(a.run)).toBe(MARK);
  });

  it('runs that grow between the two reads re-run no own sink and are erased by the transactions', async () => {
    seedChat('chat-a');
    let late = '';
    let ownRuns = 0;
    const r = new ContainedSinkRegistry();
    r.register({
      name: 'memory-slow', reads: ['threads'], target: { kind: 'own', store: 'test' },
      erase: async () => { ownRuns += 1; if (late === '') late = history.insertRun({ sessionId: 'chat-a', taskText: MARK, modelTier: 'sonnet', modelId: 'm' }); return 0; },
    });
    registerThreadContentSinks(r, stores());
    const result = await deleteChat('chat-a', r);
    expect(result.ok).toBe(true);
    expect(ownRuns).toBe(1);
    expect(marked).toEqual(['chat-a']);
    expect(result.sinks.find((s) => s.name === 'wire-snapshots')!.covered!.runs).toContain(late);
  });

  it('a sink that cannot be loaded erases nothing', async () => {
    const a = seedChat('chat-a');
    const broken: ContainedSink = {
      name: 'unloadable', reads: ['runs'], target: { kind: 'afterCommit' },
      prepare: () => Promise.reject(new Error('module not found')), afterCommit: () => undefined,
    };
    const result = await deleteChat('chat-a', registry([broken]));
    expect(result).toMatchObject({ ok: false, stage: 'reach' });
    expect(marked).toEqual([]);
    expect(threads.getThread('chat-a')).toBeDefined();
    expect(taskText(a.run)).toBe(MARK);
  });
});

describe('what a chat delete still owes after the commit, and the sweep that finishes it', () => {
  const AFTER_COMMIT = ['prompts', 'pipeline-memory', 'wire-sink-files'];

  /** The built-in sinks, with the named ones failing on their first call after the commit. */
  function failingOnce(names: readonly string[]): ContainedSinkRegistry {
    const built = registry();
    const r = new ContainedSinkRegistry();
    const failed = new Set<string>();
    for (const s of built.all()) {
      if (s.target.kind !== 'afterCommit' || !names.includes(s.name)) { r.register(s); continue; }
      const inner = s as ContainedAfterCommitSink;
      r.register({ ...inner, afterCommit: (ctx: ContainedSinkCtx) => {
        if (!failed.has(inner.name)) { failed.add(inner.name); throw new ContainedSinkError([`${inner.name} once`]); }
        inner.afterCommit(ctx);
      } });
    }
    return r;
  }

  function recordOf(t: string): { sinks: string[]; ids: ContainedSinkIds } | null {
    const row = history.getDb().prepare('SELECT cleanup_json AS c FROM deleted_threads WHERE id = ?').get(t) as { c: string | null };
    return row.c === null ? null : JSON.parse(row.c) as { sinks: string[]; ids: ContainedSinkIds };
  }

  async function deleteRecorded(t: string, r: ContainedSinkRegistry) {
    return eraseThreads(r, { history: history.getDb(), engine: null }, {
      kind: 'chat', connectionId: null, containerIds: () => threadErasureIds(history.getDb(), [t]),
    }, { inHistoryTx: recordChatCleanup(t) });
  }

  function quiet<T>(fn: () => Promise<T>): Promise<T> {
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    return fn().finally(() => spy.mockRestore());
  }

  it('the transaction that deletes the chat records every step after the commit as owed', async () => {
    seedChat('chat-a');
    const result = await deleteRecorded('chat-a', registry());
    if (!result.ok) throw new Error('fixture: the delete stopped');
    // Read before the route settles it: what a process that ended right after the commit leaves.
    const record = recordOf('chat-a');
    expect(record?.sinks).toEqual(AFTER_COMMIT);
    expect(record?.ids).toEqual(result.ids);
    settleChatCleanup(history.getDb(), 'chat-a', result);
    expect(recordOf('chat-a')).toBeNull();
  });

  it('a history transaction that rolls back records nothing', async () => {
    seedChat('chat-a');
    const r = registry([{ name: 'boom', reads: ['threads'], target: { kind: 'tx', db: 'history' }, erase: () => { throw new Error('disk I/O error'); } }]);
    const result = await deleteRecorded('chat-a', r);
    expect(result).toMatchObject({ ok: false, stage: 'history' });
    expect(history.getDb().prepare('SELECT COUNT(*) AS n FROM deleted_threads').get()).toEqual({ n: 0 });
  });

  for (const name of ['prompts', 'pipeline-memory', 'wire-sink-files']) {
    it(`${name} failing once stays owed, and the next pass finishes it and clears the record`, async () => {
      const a = seedChat('chat-a');
      const r = failingOnce([name]);
      const result = await quiet(() => deleteRecorded('chat-a', r));
      if (!result.ok) throw new Error('fixture: the delete stopped');
      expect(result.sinks.find((s) => s.name === name)?.state).toBe('failed');
      settleChatCleanup(history.getDb(), 'chat-a', result);
      expect(recordOf('chat-a')?.sinks).toEqual([name]);
      const left = {
        prompts: () => prompts.getById(a.prompt)?.status === 'pending' && prompts.getById(a.stepPrompt)?.status === 'pending',
        'pipeline-memory': () => getExecutedResult('wf-chat-a') !== undefined,
        'wire-sink-files': () => captureFiles().length === 2,
      }[name]!;
      expect(left(), 'the failed step left its part').toBe(true);

      expect(await quiet(() => retryChatCleanups(r, history.getDb()))).toEqual({ chats: 1, cleared: 1 });
      expect(left(), 'the pass finished it').toBe(false);
      expect(recordOf('chat-a')).toBeNull();
    });
  }

  it('a step that fails again stays owed for the next pass', async () => {
    seedChat('chat-a');
    const always: ContainedSink = { name: 'late', reads: ['threads'], target: { kind: 'afterCommit' }, afterCommit: () => { throw new ContainedSinkError(['still wrong']); } };
    const r = registry([always]);
    const result = await quiet(() => deleteRecorded('chat-a', r));
    if (!result.ok) throw new Error('fixture: the delete stopped');
    settleChatCleanup(history.getDb(), 'chat-a', result);
    expect(recordOf('chat-a')?.sinks).toEqual(['late']);
    expect(await quiet(() => retryChatCleanups(r, history.getDb()))).toEqual({ chats: 1, cleared: 0 });
    expect(recordOf('chat-a')?.sinks).toEqual(['late']);
  });

  it('a step this version no longer has is dropped from the record', async () => {
    threads.createThread('chat-a');
    threads.deleteThread('chat-a');
    history.getDb().prepare('UPDATE deleted_threads SET cleanup_json = ? WHERE id = ?')
      .run(JSON.stringify({ sinks: ['retired-step'], ids: { ...NO_CONTAINED_IDS, threads: ['chat-a'] } }), 'chat-a');
    expect(await retryChatCleanups(registry(), history.getDb())).toEqual({ chats: 1, cleared: 1 });
    expect(recordOf('chat-a')).toBeNull();
  });

  it('a record that cannot be read is left as it is and named in the log', async () => {
    threads.createThread('chat-a');
    threads.deleteThread('chat-a');
    history.getDb().prepare('UPDATE deleted_threads SET cleanup_json = ? WHERE id = ?').run('{"sinks":"prompts"}', 'chat-a');
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect(await retryChatCleanups(registry(), history.getDb())).toEqual({ chats: 1, cleared: 0 });
      expect(spy.mock.calls.map((c) => String(c[0])).join('')).toContain('could not be read');
    } finally { spy.mockRestore(); }
    expect(history.getDb().prepare('SELECT cleanup_json AS c FROM deleted_threads WHERE id = ?').get('chat-a')).toEqual({ c: '{"sinks":"prompts"}' });
  });

  it('a question store that did not open fails the step, and it stays owed until the store is there', async () => {
    const a = seedChat('chat-a');
    let open = false;
    const r = new ContainedSinkRegistry();
    registerThreadContentSinks(r, { ...stores(), promptStore: () => (open ? prompts : null) });
    const result = await quiet(() => deleteRecorded('chat-a', r));
    if (!result.ok) throw new Error('fixture: the delete stopped');
    expect(result.sinks.find((s) => s.name === 'prompts')).toMatchObject({ state: 'failed', failed: ['the question store is not open'] });
    settleChatCleanup(history.getDb(), 'chat-a', result);
    expect(recordOf('chat-a')?.sinks).toEqual(['prompts']);

    expect(await quiet(() => retryChatCleanups(r, history.getDb()))).toEqual({ chats: 1, cleared: 0 });
    expect(prompts.getById(a.prompt)).toMatchObject({ status: 'pending' });
    expect(recordOf('chat-a')?.sinks).toEqual(['prompts']);

    open = true;
    expect(await retryChatCleanups(r, history.getDb())).toEqual({ chats: 1, cleared: 1 });
    expect(prompts.getById(a.prompt)).toMatchObject({ status: 'expired' });
    expect(recordOf('chat-a')).toBeNull();
  });

  it('records that keep failing do not hold back the ones after them', async () => {
    const owe = (t: string, sink: string): void => {
      threads.createThread(t);
      threads.deleteThread(t);
      history.getDb().prepare('UPDATE deleted_threads SET cleanup_json = ? WHERE id = ?')
        .run(JSON.stringify({ sinks: [sink], ids: { ...NO_CONTAINED_IDS, threads: [t] } }), t);
    };
    for (let i = 0; i < CHAT_CLEANUP_BATCH; i++) owe(`a-${String(i).padStart(4, '0')}`, 'stuck');
    owe('z-last', 'passes');
    const r = registry([
      { name: 'stuck', reads: ['threads'], target: { kind: 'afterCommit' }, afterCommit: () => { throw new ContainedSinkError(['still wrong']); } },
      { name: 'passes', reads: ['threads'], target: { kind: 'afterCommit' }, afterCommit: () => undefined },
    ]);
    expect(await quiet(() => retryChatCleanups(r, history.getDb()))).toEqual({ chats: CHAT_CLEANUP_BATCH, cleared: 0 });
    expect(await retryChatCleanups(r, history.getDb())).toEqual({ chats: 1, cleared: 1 });
    expect(recordOf('z-last')).toBeNull();
    // At the end the next pass starts over from the first.
    expect(await quiet(() => retryChatCleanups(r, history.getDb()))).toEqual({ chats: CHAT_CLEANUP_BATCH, cleared: 0 });
  });

  it('a pass on one history database does not hold back a pass on another', async () => {
    const other = new RunHistory(join(dir, 'other-history.db'));
    try {
      const otherThreads = new ThreadStore(other.getDb());
      for (const [db, ts] of [[history.getDb(), threads], [other.getDb(), otherThreads]] as const) {
        ts.createThread('chat-a');
        ts.deleteThread('chat-a');
        db.prepare('UPDATE deleted_threads SET cleanup_json = ? WHERE id = ?')
          .run(JSON.stringify({ sinks: ['slow'], ids: { ...NO_CONTAINED_IDS, threads: ['chat-a'] } }), 'chat-a');
      }
      let release: () => void = () => undefined;
      let held = true;
      const slow: ContainedSink = {
        name: 'slow', reads: ['threads'], target: { kind: 'afterCommit' },
        prepare: () => (held ? new Promise<void>((done) => { release = done; held = false; }) : Promise.resolve()), afterCommit: () => undefined,
      };
      const r = registry([slow]);
      const first = retryChatCleanups(r, history.getDb());
      expect(await retryChatCleanups(r, other.getDb())).toEqual({ chats: 1, cleared: 1 });
      release();
      expect(await first).toEqual({ chats: 1, cleared: 1 });
    } finally {
      other.close();
    }
  });

  it('a pass already going is not started twice', async () => {
    threads.createThread('chat-a');
    threads.deleteThread('chat-a');
    let release: () => void = () => undefined;
    const slow: ContainedSink = {
      name: 'slow', reads: ['threads'], target: { kind: 'afterCommit' },
      prepare: () => new Promise<void>((done) => { release = done; }), afterCommit: () => undefined,
    };
    history.getDb().prepare('UPDATE deleted_threads SET cleanup_json = ? WHERE id = ?')
      .run(JSON.stringify({ sinks: ['slow'], ids: { ...NO_CONTAINED_IDS, threads: ['chat-a'] } }), 'chat-a');
    const r = registry([slow]);
    const first = retryChatCleanups(r, history.getDb());
    expect(await retryChatCleanups(r, history.getDb())).toBeNull();
    release();
    expect(await first).toEqual({ chats: 1, cleared: 1 });
  });
});

describe('the registry', () => {
  it('refuses a second sink of the same name', () => {
    const r = registry();
    expect(() => r.register({ name: 'threads', reads: ['threads'], target: { kind: 'afterCommit' }, afterCommit: () => undefined })).toThrow(/registered already/);
  });

  it('a sink stamped by connection answers 0 for a chat delete, and that is not a failure', async () => {
    seedChat('chat-a');
    const calls: Array<string | null> = [];
    const stamped: ContainedSink = {
      name: 'stamped-tables', reads: ['threads'], target: { kind: 'own', store: 'tables' },
      erase: (ctx: ContainedSinkCtx) => { calls.push(ctx.connectionId); return ctx.connectionId === null ? 0 : 5; },
    };
    const result = await deleteChat('chat-a', registry([stamped]));
    expect(calls).toEqual([null]);
    expect(result.ok).toBe(true);
    expect(result.sinks.find((s) => s.name === 'stamped-tables')).toEqual({ name: 'stamped-tables', state: 'done', count: 0, covered: { threads: ['chat-a'] } });
  });

  it('each built-in sink reads exactly the id lists it declares', async () => {
    seedChat('chat-a');
    const full: ContainedSinkIds = { threads: ['chat-a'], bulkRuns: ['bulk-1'], runs: ['run-1'], pipelines: ['wfrun-1'], workflows: ['wf-1'] };
    for (const sink of registry().all()) {
      const read = new Set<string>();
      const containerIds = new Proxy(full, { get: (o, k) => { if (typeof k === 'string') read.add(k); return Reflect.get(o, k); } });
      const ctx: ContainedSinkCtx = { kind: 'chat', connectionId: null, containerIds };
      await sink.prepare?.();
      if (sink.target.kind === 'own') await (sink as ContainedOwnSink).erase(ctx);
      else if (sink.target.kind === 'tx') {
        const tx = history.getDb();
        try { tx.transaction(() => { (sink as ContainedTxSink).erase(ctx, tx); throw new Error('roll back'); })(); } catch { /* rolled back */ }
      } else (sink as ContainedAfterCommitSink).afterCommit(ctx);
      expect([...read].sort(), sink.name).toEqual([...sink.reads].sort());
    }
  });

  it('every built-in own sink reads the chats and nothing else', () => {
    for (const sink of registry().all()) if (sink.target.kind === 'own') expect(sink.reads, sink.name).toEqual(['threads']);
  });

  it('erases nothing for no ids', async () => {
    seedChat('chat-a');
    const result = await eraseThreads(registry(), { history: history.getDb(), engine: null }, { kind: 'api', connectionId: 'x', containerIds: NO_CONTAINED_IDS });
    expect(result.ok).toBe(true);
    expect(threads.getThread('chat-a')).toBeDefined();
    expect(captureFiles()).toHaveLength(2);
  });

  /**
   * Where each tool a contained chat may call leaves what it produced. A tool added to the list
   * without a line here fails this test, so its store is named before it ships.
   */
  const SINK_OF_TOOL: Record<string, readonly string[] | 'reads only'> = {
    http_request: ['run-content', 'wire-snapshots', 'wire-sink-files'],
    memory_recall: 'reads only',
    memory_list: 'reads only',
    recall: 'reads only',
    archive_search: 'reads only',
    recall_tool_result: 'reads only',
    [FOLLOW_UP_TOOL_NAME]: ['threads'],
    ask_user: ['run-content', 'prompts'],
    spawn_agent: ['run-content'],
    run_workflow: ['run-content', 'prompts', 'pipeline-memory'],
    bulk_status: 'reads only',
  };

  it('names a sink for every tool a contained chat may call, and every sink named is registered', () => {
    expect(Object.keys(SINK_OF_TOOL).sort()).toEqual([...CONTAINED_TOOLS].sort());
    const names = new Set(registry().names());
    for (const sinks of Object.values(SINK_OF_TOOL)) {
      if (sinks === 'reads only') continue;
      for (const s of sinks) expect(names.has(s), s).toBe(true);
    }
  });

  /**
   * The same for tables and reports, which a contained chat may use behind the contained-tools
   * switch: what it writes lies stamped in its store and goes with the store connection (the
   * stamped sinks), and what a call saw stays in the chat's run content.
   */
  const STORE_SINK_OF_TOOL: Record<string, readonly string[]> = {
    data_store_create: ['datastore-stamped', 'run-content'],
    data_store_insert: ['datastore-stamped', 'run-content'],
    data_store_query: ['run-content'],
    data_store_list: ['run-content'],
    data_store_delete: ['datastore-stamped', 'run-content'],
    data_store_drop: ['datastore-stamped', 'run-content'],
    artifact_save: ['artifacts-stamped', 'run-content'],
    artifact_list: ['run-content'],
    artifact_delete: ['artifacts-stamped', 'run-content'],
    artifact_history: ['run-content'],
    artifact_restore: ['artifacts-stamped', 'run-content'],
  };

  /**
   * What the engine's `getContainedSinks()` hands its registry, read from engine.ts's syntax tree
   * (that method only): a sink passed by name (`register(keywordCardsSink)`), a sink built in place
   * (`register(datastoreStampedSink(…))`, by the name of the function that builds it), and a
   * function that registers a group of sinks on it (`registerThreadContentSinks(this._containedSinks,
   * …)`, by its name). A sink missing from this list is one an erasure never runs.
   */
  const engineRegisteredSinks = (): string[] => {
    const sf = parseSource(readFileSync(join(import.meta.dirname, 'engine.ts'), 'utf8'), 'engine.ts');
    const isRegistry = (e: ts.Expression): boolean => ts.isPropertyAccessExpression(e)
      && e.expression.kind === ts.SyntaxKind.ThisKeyword && e.name.text === '_containedSinks';
    const registered: string[] = [];
    let getters = 0;
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'register'
        && isRegistry(n.expression.expression) && n.arguments.length === 1) {
        const arg = n.arguments[0]!;
        if (ts.isIdentifier(arg)) registered.push(arg.text);
        else if (ts.isCallExpression(arg) && ts.isIdentifier(arg.expression)) registered.push(arg.expression.text);
      } else if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.arguments.length > 0 && isRegistry(n.arguments[0]!)) {
        registered.push(n.expression.text);
      }
      ts.forEachChild(n, visit);
    };
    const findGetter = (n: ts.Node): void => {
      if (ts.isMethodDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'getContainedSinks' && n.body !== undefined) {
        getters++;
        visit(n.body);
        return;
      }
      ts.forEachChild(n, findGetter);
    };
    findGetter(sf);
    expect(getters).toBe(1);
    return registered;
  };

  it('names a sink for every table and report tool behind the switch, and every sink named is registered by the engine', () => {
    expect(Object.keys(STORE_SINK_OF_TOOL).sort()).toEqual([...CONTAINED_STORE_TOOLS].sort());
    const registered = engineRegisteredSinks();
    expect(registered).toContain('registerThreadContentSinks');
    expect(registered).toContain('datastoreStampedSink');
    expect(registered).toContain('artifactsStampedSink');
    const names = new Set([
      // The chat's own sinks, as `registerThreadContentSinks` registers them (`registry()` above).
      ...(registered.includes('registerThreadContentSinks') ? registry().names() : []),
      ...(registered.includes('artifactsStampedSink') ? [artifactsStampedSink(() => null, () => null, { stampedDir: () => join(dir, 'none'), historyDb: () => join(dir, 'none-history.db') }).name] : []),
      ...(registered.includes('datastoreStampedSink') ? [datastoreStampedSink(() => null, () => join(dir, 'none.db')).name] : []),
    ]);
    for (const [tool, sinks] of Object.entries(STORE_SINK_OF_TOOL)) for (const s of sinks) expect(names.has(s), `${tool} ${s}`).toBe(true);
  });

  /**
   * The same for keyword lists behind the switch: the card a chat proposes, and the card it uses
   * up when it sends one, lie stamped in the card store and go with the store connection; the
   * numbers that come back stay in the chat's run content.
   */
  const KEYWORD_SINK_OF_TOOL: Record<string, readonly string[]> = {
    keyword_card_propose: [KEYWORD_CARDS_SINK, 'run-content'],
    keyword_lookup: [KEYWORD_CARDS_SINK, 'run-content'],
  };

  it('names a sink for every keyword list tool behind the switch, and every sink named exists', () => {
    expect(Object.keys(KEYWORD_SINK_OF_TOOL).sort()).toEqual([...CONTAINED_KEYWORD_TOOLS].sort());
    // The keyword card sink is registered by the engine, not with the chat's own sinks: it exists
    // only if the engine registers it with its contained sink registry.
    const registered = engineRegisteredSinks();
    expect(registered).toContain('keywordCardsSink');
    expect(keywordCardsSink.name).toBe(KEYWORD_CARDS_SINK);
    const names = new Set([...registry().names(), ...(registered.includes('keywordCardsSink') ? [keywordCardsSink.name] : [])]);
    for (const [tool, sinks] of Object.entries(KEYWORD_SINK_OF_TOOL)) for (const s of sinks) expect(names.has(s), `${tool} ${s}`).toBe(true);
  });

  it('no sink reads or writes the record that a container was contained', () => {
    for (const file of ['thread-erasure.ts', 'contained-sinks.ts']) {
      const code = readFileSync(join(import.meta.dirname, file), 'utf8').split('\n').filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
      expect(code, file).not.toMatch(/\bcontained(_threads)?\b\s*(WHERE|SET|\(|,|\))|FROM\s+contained|INTO\s+contained|UPDATE\s+contained/i);
    }
  });
});
