/**
 * The sinks a chat's content is erased through, on a real history.db: what each built-in sink
 * removes, the order (own stores first, then one engine transaction, then one history
 * transaction, then what follows the commits), what a failure at each stage leaves, and the registry's own rules. The user's delete
 * of a chat and the erasure of a store connection both run through `eraseThreads`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from './run-history.js';
import { ThreadStore } from './thread-store.js';
import { PromptStore } from './prompt-store.js';
import { FALLBACK_MARKER } from './connection-erasure.js';
import { CONTAINED_TOOLS } from './containment.js';
import { FOLLOW_UP_TOOL_NAME } from './follow-up-fallback.js';
import { ContainedSinkRegistry, NO_CONTAINED_IDS, type ContainedSink, type ContainedSinkCtx } from './contained-sinks.js';
import {
  ContainedSinkError, ErasureReachError, GROWTH_PASSES, THREAD_CONTENT_SINKS, eraseThreads, registerThreadContentSinks, threadErasureIds,
  type ThreadContentStores,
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

interface Seeded { run: string; child: string; pipeline: string; question: string; prompt: string; stepPrompt: string }

/** One chat with a run, a run it spawned, a workflow it started (with a question chat), questions and captures. */
function seedChat(t: string): Seeded {
  threads.createThread(t, { title: `chat ${t}` });
  const run = history.insertRun({ sessionId: t, taskText: MARK, modelTier: 'sonnet', modelId: 'm' });
  const child = history.insertRun({ spawnParentId: run, taskText: MARK, modelTier: 'sonnet', modelId: 'm' });
  const pipeline = `wfrun-${t}`;
  history.insertPipelineRun({ id: pipeline, manifestName: 'm', status: 'running', manifestJson: '{}', originThreadId: t, workflowId: `wf-${t}` });
  threads.createThread(pipeline, { title: 'questions' });
  const prompt = prompts.insertAskUser(t, `${MARK} question`);
  const stepPrompt = prompts.insertAskUser(pipeline, `${MARK} step question`);
  snapshot(run);
  snapshot(child);
  writeFileSync(join(env['LYNOX_DEBUG_WIRE_SINK']!, `wire-${run}-t0-1.json`), MARK);
  writeFileSync(join(env['LYNOX_DEBUG_WIRE_RAW_SINK']!, `raw-${child}-t1-2.json`), MARK);
  // Recorded by a retry from another chat: only the workflow's id joins it to this chat.
  recordExecutedState(`wf-${t}`, { originThreadId: `retry-of-${t}` } as never);
  return { run, child, pipeline, question: pipeline, prompt, stepPrompt };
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
    // memory-source: both stores marked, for this chat and its workflow's question chat only.
    expect(marked).toEqual(['chat-a', a.question]);
    expect(durableMarked).toEqual(['chat-a', a.question]);
    // run-content: the run and the run it spawned are blanked; the rows stay (cost ledger).
    expect(taskText(a.run)).toBe(FALLBACK_MARKER);
    expect(taskText(a.child)).toBe(FALLBACK_MARKER);
    // threads: the chat and its workflow's question chat are gone.
    expect(threads.getThread('chat-a')).toBeUndefined();
    expect(threads.getThread(a.question)).toBeUndefined();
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
    expect(threads.getThread(b.question)).toBeDefined();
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
    expect(by['threads']!.count).toBe(2);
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
    const boom: ContainedSink = { name: 'boom', target: { kind: 'tx', db: 'history' }, erase: () => { throw new Error('boom'); } };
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
    const engineSink: ContainedSink = { name: 'engine-rows', target: { kind: 'tx', db: 'engine' }, erase: () => 0 };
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
    const engineSink: ContainedSink = { name: 'engine-rows', target: { kind: 'tx', db: 'engine' }, erase: () => { if (fail) throw new Error('engine locked'); return 1; } };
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
      name: 'engine-rows', target: { kind: 'tx', db: 'engine' },
      erase: (ctx, tx) => { let n = 0; for (const t of ctx.containerIds.threads) n += tx.prepare('DELETE FROM engine_rows WHERE thread_id = ?').run(t).changes; return n; },
    };
    const boom: ContainedSink = { name: 'boom', target: { kind: 'tx', db: 'history' }, erase: () => { throw new Error('boom'); } };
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
    const late: ContainedSink = { name: 'late', target: { kind: 'afterCommit' }, afterCommit: () => { throw new ContainedSinkError(['gone wrong']); } };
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
      name: 'memory-slow', target: { kind: 'own', store: 'test' },
      erase: async () => { if (late === '') late = history.insertRun({ sessionId: 'chat-a', taskText: MARK, modelTier: 'sonnet', modelId: 'm' }); return 0; },
    });
    registerThreadContentSinks(r, stores());
    const result = await deleteChat('chat-a', r);
    expect(result.ok).toBe(true);
    expect(taskText(late)).toBe(FALLBACK_MARKER);
    expect(result.ids.runs).toContain(late);
  });

  it('skips the sinks a run already finished', async () => {
    seedChat('chat-a');
    const result = await eraseThreads(registry(), { history: history.getDb(), engine: null }, {
      kind: 'chat', connectionId: null, containerIds: threadErasureIds(history.getDb(), ['chat-a']),
    }, { done: new Set(['memory-source', 'threads']) });
    expect(result.ok).toBe(true);
    expect(marked).toEqual([]);
    expect(threads.getThread('chat-a')).toBeDefined();
  });
});

describe('question chats', () => {
  it('erases what the owner said in a question chat too, and its source in memory', async () => {
    const a = seedChat('chat-a');
    const turn = history.insertRun({ sessionId: a.question, taskText: MARK, modelTier: 'sonnet', modelId: 'm' });
    snapshot(turn);
    writeFileSync(join(env['LYNOX_DEBUG_WIRE_SINK']!, `wire-${turn}-t0-3.json`), MARK);
    const result = await deleteChat('chat-a');
    expect(result.ok).toBe(true);
    expect(result.ids.threads).toEqual(['chat-a', a.question]);
    expect(taskText(turn)).toBe(FALLBACK_MARKER);
    expect(snapshots(turn)).toBe(0);
    expect(captureFiles()).not.toContain(`wire-${turn}-t0-3.json`);
    expect(marked).toContain(a.question);
  });

  it('follows a question chat that started a workflow of its own, and ends on a cycle', async () => {
    const a = seedChat('chat-a');
    // The question chat started a workflow with a question chat; that one points back at chat-a.
    const next = 'wfrun-next';
    history.insertPipelineRun({ id: next, manifestName: 'm', status: 'running', manifestJson: '{}', originThreadId: a.question, workflowId: 'wf-next' });
    threads.createThread(next, { title: 'questions' });
    history.insertPipelineRun({ id: 'chat-a', manifestName: 'm', status: 'running', manifestJson: '{}', originThreadId: next, workflowId: 'wf-back' });
    const ids = threadErasureIds(history.getDb(), ['chat-a']);
    expect(ids.threads).toEqual(['chat-a', next, a.question].sort());
    expect(ids.workflows).toEqual(['wf-back', 'wf-chat-a', 'wf-next']);
  });

  it('refuses to erase a part when the question chats reach further than the bound', async () => {
    const a = seedChat('chat-a');
    let from = a.question;
    for (const n of [1, 2, 3]) {
      const p = `wfrun-deep-${n}`;
      history.insertPipelineRun({ id: p, manifestName: 'm', status: 'running', manifestJson: '{}', originThreadId: from, workflowId: `wf-deep-${n}` });
      threads.createThread(p, { title: 'questions' });
      from = p;
    }
    const limit = { chats: 4 };
    expect(() => threadErasureIds(history.getDb(), ['chat-a'], [], { limit })).toThrow(ErasureReachError);
    expect(threadErasureIds(history.getDb(), ['chat-a'], [], { limit: { chats: 5 } }).threads).toHaveLength(5);
    const result = await eraseThreads(registry(), { history: history.getDb(), engine: null }, {
      kind: 'chat', connectionId: null, containerIds: () => threadErasureIds(history.getDb(), ['chat-a'], [], { limit }),
    });
    expect(result).toMatchObject({ ok: false, stage: 'reach' });
    expect(threads.getThread('chat-a')).toBeDefined();
    expect(marked).toEqual([]);
  });

  it('keeps a question chat the caller does not admit, with what was said in it and the question waiting there', async () => {
    const a = seedChat('chat-a');
    const turn = history.insertRun({ sessionId: a.question, taskText: MARK, modelTier: 'sonnet', modelId: 'm' });
    const kept = new Set<string>();
    const result = await eraseThreads(registry(), { history: history.getDb(), engine: null }, {
      kind: 'chat', connectionId: null, containerIds: () => threadErasureIds(history.getDb(), ['chat-a'], [], { admit: () => false, kept }),
    });
    expect(result.ok).toBe(true);
    expect([...kept]).toEqual([a.question]);
    expect(result.ids.threads).toEqual(['chat-a']);
    expect(threads.getThread('chat-a')).toBeUndefined();
    expect(threads.getThread(a.question)).toBeDefined();
    expect(taskText(turn)).toBe(MARK);
    expect(marked).toEqual(['chat-a']);
    expect(result.ids.pipelines).not.toContain(a.question);
    expect(prompts.getById(a.stepPrompt)).toMatchObject({ status: 'pending' });
  });

  it('a question chat opened while the memory stores were marked is marked too before it is deleted', async () => {
    seedChat('chat-a');
    const r = new ContainedSinkRegistry();
    let opened = false;
    r.register({
      name: 'memory-slow', target: { kind: 'own', store: 'test' },
      erase: async () => {
        if (!opened) {
          opened = true;
          history.insertPipelineRun({ id: 'wfrun-mid', manifestName: 'm', status: 'running', manifestJson: '{}', originThreadId: 'chat-a', workflowId: 'wf-mid' });
          threads.createThread('wfrun-mid', { title: 'questions' });
        }
        return 0;
      },
    });
    registerThreadContentSinks(r, stores());
    const result = await deleteChat('chat-a', r);
    expect(result.ok).toBe(true);
    expect(result.ids.threads).toContain('wfrun-mid');
    expect(marked).toContain('wfrun-mid');
    expect(threads.getThread('wfrun-mid')).toBeUndefined();
  });

  it('chats that keep reaching more while they are erased stop the delete with every chat there', async () => {
    seedChat('chat-a');
    const r = new ContainedSinkRegistry();
    let n = 0;
    r.register({
      name: 'memory-busy', target: { kind: 'own', store: 'test' },
      erase: async () => {
        n += 1;
        history.insertPipelineRun({ id: `wfrun-busy-${n}`, manifestName: 'm', status: 'running', manifestJson: '{}', originThreadId: 'chat-a', workflowId: `wf-busy-${n}` });
        threads.createThread(`wfrun-busy-${n}`, { title: 'questions' });
        return 0;
      },
    });
    registerThreadContentSinks(r, stores());
    const result = await deleteChat('chat-a', r);
    expect(result).toMatchObject({ ok: false, stage: 'reach' });
    // The memory stores ran once per read that grew, up to the bound.
    expect(n).toBe(GROWTH_PASSES);
    expect(threads.getThread('chat-a')).toBeDefined();
    expect(threads.getThread('wfrun-busy-1')).toBeDefined();
  });
});

describe('the registry', () => {
  it('refuses a second sink of the same name', () => {
    const r = registry();
    expect(() => r.register({ name: 'threads', target: { kind: 'afterCommit' }, afterCommit: () => undefined })).toThrow(/registered already/);
  });

  it('a sink stamped by connection answers 0 for a chat delete, and that is not a failure', async () => {
    seedChat('chat-a');
    const calls: Array<string | null> = [];
    const stamped: ContainedSink = {
      name: 'stamped-tables', target: { kind: 'own', store: 'tables' },
      erase: (ctx: ContainedSinkCtx) => { calls.push(ctx.connectionId); return ctx.connectionId === null ? 0 : 5; },
    };
    const result = await deleteChat('chat-a', registry([stamped]));
    expect(calls).toEqual([null]);
    expect(result.ok).toBe(true);
    expect(result.sinks.find((s) => s.name === 'stamped-tables')).toEqual({ name: 'stamped-tables', state: 'done', count: 0 });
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
    run_workflow: ['run-content', 'threads', 'prompts', 'pipeline-memory'],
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

  it('no sink reads or writes the record that a container was contained', () => {
    for (const file of ['thread-erasure.ts', 'contained-sinks.ts']) {
      const code = readFileSync(join(import.meta.dirname, file), 'utf8').split('\n').filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
      expect(code, file).not.toMatch(/\bcontained(_threads)?\b\s*(WHERE|SET|\(|,|\))|FROM\s+contained|INTO\s+contained|UPDATE\s+contained/i);
    }
  });
});
