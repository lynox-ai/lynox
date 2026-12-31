import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import BetterSqlite3 from 'better-sqlite3';
import type Database from 'better-sqlite3';
import { LynoxHTTPApi } from './http-api.js';
import { loginSession as webUiLoginSession } from '../../packages/web-ui/src/lib/server/auth.js';
import { reloadConfig } from '../core/config.js';
import type { ThreadStore } from '../core/thread-store.js';
import type { KnowledgeStore } from '../core/knowledge-store.js';
import type { KnowledgeLayer } from '../core/knowledge-layer.js';
import type { PromptStore } from '../core/prompt-store.js';
import type { RunHistory } from '../core/run-history.js';
import { FALLBACK_MARKER } from '../core/connection-erasure.js';
import { recordExecutedState, getExecutedResult, forgetExecutedStatesOfChat } from '../tools/builtin/pipeline.js';

/**
 * Deleting a chat keeps what was learned in it, and marks the source as a deleted chat.
 *
 * Through the route, on a real engine: the durable entries and the legacy memories live in two
 * stores reached through different objects, and a mocked route test can only check that a
 * method was called, not what the rows hold afterwards.
 */
describe('DELETE /api/threads/:id keeps what was learned and marks its source as deleted (real engine)', () => {
  // Built at RUNTIME, never a literal: a key-shaped fixture string is what the commit-time
  // secret scan looks for, and this repo is public.
  const SECRET = `t-${randomBytes(12).toString('hex')}`;
  const ENV = [
    'LYNOX_DATA_DIR', 'LYNOX_HTTP_SECRET', 'LYNOX_ALLOW_PLAIN_HTTP', 'LYNOX_VAULT_KEY',
    'LYNOX_DURABLE_MEMORY_ENABLED', 'LYNOX_SUBJECT_GRAPH_ENABLED',
  ];
  const saved: Record<string, string | undefined> = {};
  let api: LynoxHTTPApi | undefined;
  let baseUrl: string;
  let dir: string | undefined;

  function stores(): { ts: ThreadStore; ks: KnowledgeStore; kl: KnowledgeLayer } {
    const e = (api as unknown as { engine: {
      getThreadStore: () => ThreadStore | null;
      getKnowledgeStore: () => KnowledgeStore | null;
      getKnowledgeLayer: () => KnowledgeLayer | null;
    } }).engine;
    const ts = e.getThreadStore();
    const ks = e.getKnowledgeStore();
    const kl = e.getKnowledgeLayer();
    if (!ts || !ks || !kl) throw new Error('fixture: a store is missing — is LYNOX_DURABLE_MEMORY_ENABLED set?');
    return { ts, ks, kl };
  }

  /** The stores' own connections, for reading the legacy column and planting an earlier stamp. */
  function legacyDb(): Database.Database {
    return (stores().kl.getDb() as unknown as { db: Database.Database }).db;
  }
  function durableDb(): Database.Database {
    return (stores().ks as unknown as { db: Database.Database }).db;
  }

  /** The legacy row's marker. Read off the table: no store method returns this column. */
  function legacyMarker(memoryId: string): string | null | undefined {
    const raw = legacyDb();
    const row = raw.prepare('SELECT source_thread_deleted_at AS at FROM memories WHERE id = ?').get(memoryId) as { at: string | null } | undefined;
    return row === undefined ? undefined : row.at;
  }

  async function deleteChat(threadId: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${baseUrl}/api/threads/${threadId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${SECRET}` },
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }

  /** One chat with an active and a queued durable entry, plus a legacy memory. */
  function seedThread(threadId: string): { durable: string[]; legacy: string } {
    const { ts, ks, kl } = stores();
    ts.createThread(threadId, { title: `chat ${threadId}` });
    const active = ks.write({ text: `Walkfalke ships in March (${threadId})`, sourceChannel: 'user', sourceUntrusted: false, sourceThreadId: threadId });
    const queued = ks.write({ text: `Walkfalke budget is 40000 (${threadId})`, sourceChannel: 'agent', sourceUntrusted: true, sourceThreadId: threadId });
    const legacy = kl.getDb().createMemory({
      text: `Walkfalke has two sites (${threadId})`, namespace: 'knowledge',
      scopeType: 'global', scopeId: '', sourceThreadId: threadId, embedding: [0.1, 0.2, 0.3],
    });
    return { durable: [active.id, queued.id], legacy };
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lynox-thread-delete-'));
    for (const k of ENV) saved[k] = process.env[k];
    process.env['LYNOX_DATA_DIR'] = dir;
    process.env['LYNOX_HTTP_SECRET'] = SECRET;
    process.env['LYNOX_ALLOW_PLAIN_HTTP'] = 'true';
    process.env['LYNOX_VAULT_KEY'] = `v-${randomBytes(12).toString('hex')}`;
    // Off by default; without it `getKnowledgeStore()` is null and the durable half of this
    // file would pass for a reason that has nothing to do with the route.
    process.env['LYNOX_DURABLE_MEMORY_ENABLED'] = 'true';
    // Pinned rather than inherited: `process.env` is shared across files in a fork.
    delete process.env['LYNOX_SUBJECT_GRAPH_ENABLED'];
    reloadConfig();
    api = new LynoxHTTPApi();
    await api.init();
    await api.start(0);
    const addr = (api as unknown as { server: Server | null }).server?.address();
    if (addr === null || addr === undefined || typeof addr === 'string') throw new Error('no port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 120_000);

  afterAll(async () => {
    try {
      await api?.shutdown();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      reloadConfig();
    }
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it('keeps the chat\'s entries and memories, marks them, and leaves another chat\'s unmarked', async () => {
    const { ts, ks, kl } = stores();
    const gone = seedThread('t-deleted');
    const kept = seedThread('t-kept');
    // Positive control: nothing is marked before the delete.
    for (const id of [...gone.durable, ...kept.durable]) expect(ks.getEntry(id)?.sourceThreadDeletedAt).toBeNull();
    expect(legacyMarker(gone.legacy)).toBeNull();

    const { status, body } = await deleteChat('t-deleted');

    expect(status).toBe(200);
    expect(body).toEqual({ ok: true });
    expect(ts.getThread('t-deleted')).toBeUndefined();
    // Kept, with the id, and marked.
    for (const id of gone.durable) {
      const entry = ks.getEntry(id);
      expect(entry?.sourceThreadId).toBe('t-deleted');
      expect(entry?.sourceThreadDeletedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    }
    expect(kl.getDb().getMemoryIdsByThread('t-deleted')).toEqual([gone.legacy]);
    expect(legacyMarker(gone.legacy)).toMatch(/^\d{4}-\d{2}-\d{2} /);
    // Still recallable.
    expect(ks.recall({ query: 'Walkfalke ships in March' }).map(e => e.id)).toContain(gone.durable[0]);
    // The other chat is untouched.
    for (const id of kept.durable) expect(ks.getEntry(id)?.sourceThreadDeletedAt).toBeNull();
    expect(legacyMarker(kept.legacy)).toBeNull();
  });

  it('the access export lists each source\'s wording', async () => {
    seedThread('t-export');
    const res = await fetch(`${baseUrl}/api/export`, { headers: { Authorization: `Bearer ${SECRET}` } });
    expect(res.status).toBe(200);
    const body = await res.json() as { durable_knowledge?: { sources?: Array<{ threadId: string | null; text: string }> } };
    const mine = (body.durable_knowledge?.sources ?? []).filter(s => s.threadId === 't-export').map(s => s.text);
    expect(mine).toContain('Walkfalke ships in March (t-export)');
  });

  it('a failed durable marking answers 500 and leaves the chat; the retry marks the rest and keeps the first stamp', async () => {
    const { ts, ks } = stores();
    const seeded = seedThread('t-mark-fails');
    vi.spyOn(ks, 'markThreadDeleted').mockImplementationOnce(() => { throw new Error('disk I/O error'); });

    const first = await deleteChat('t-mark-fails');

    expect(first.status).toBe(500);
    expect(first.body['failed']).toEqual([expect.stringContaining('durable knowledge')]);
    expect(ts.getThread('t-mark-fails')).toBeDefined();
    // Each store is marked on its own: the legacy half went through, the durable half did not.
    expect(legacyMarker(seeded.legacy)).not.toBeNull();
    for (const id of seeded.durable) expect(ks.getEntry(id)?.sourceThreadDeletedAt).toBeNull();
    // An earlier stamp the retry must not move.
    const FIRST = '2000-01-01 00:00:00';
    legacyDb().prepare('UPDATE memories SET source_thread_deleted_at = ? WHERE id = ?').run(FIRST, seeded.legacy);

    const second = await deleteChat('t-mark-fails');

    expect(second.status).toBe(200);
    expect(ts.getThread('t-mark-fails')).toBeUndefined();
    for (const id of seeded.durable) expect(ks.getEntry(id)?.sourceThreadDeletedAt).toMatch(/^\d{4}-/);
    expect(legacyMarker(seeded.legacy)).toBe(FIRST);
  });

  it('a delete whose erasure fails releases the chat\'s deleting mark', async () => {
    const { ks } = stores();
    seedThread('t-mark-release');
    const loop = (api as unknown as { engine: { getWorkerLoop: () => unknown } }).engine.getWorkerLoop();
    if (loop === null) throw new Error('fixture: no worker loop');
    const deleting = loop as { markChatDeleting: (id: string) => () => void };
    const mark = deleting.markChatDeleting.bind(deleting);
    const marks: string[] = [];
    let releases = 0;
    vi.spyOn(deleting, 'markChatDeleting').mockImplementation((id: string) => {
      marks.push(id);
      const release = mark(id);
      return () => { releases++; release(); };
    });
    vi.spyOn(ks, 'markThreadDeleted').mockImplementationOnce(() => { throw new Error('disk I/O error'); });

    expect((await deleteChat('t-mark-release')).status).toBe(500);

    expect(marks).toEqual(['t-mark-release']);
    expect(releases, 'released on the failure path too').toBe(1);
  });

  it('a failed legacy marking answers 500 and leaves the chat; the retry keeps the durable first stamp', async () => {
    const { ts, ks, kl } = stores();
    const seeded = seedThread('t-legacy-fails');
    const waiting = promptStore().insertAskUser('t-legacy-fails', 'Which list, A or B?');
    vi.spyOn(kl, 'markThreadDeleted').mockImplementationOnce(() => { throw new Error('database is locked'); });

    const first = await deleteChat('t-legacy-fails');

    expect(first.status).toBe(500);
    expect(first.body['failed']).toEqual([expect.stringContaining('memories')]);
    expect(ts.getThread('t-legacy-fails')).toBeDefined();
    expect(ts.isDeleted('t-legacy-fails'), 'not deleted, so not refused either').toBe(false);
    expect(promptStore().getById(waiting), 'nor its question withdrawn').toMatchObject({ status: 'pending' });
    expect(legacyMarker(seeded.legacy)).toBeNull();
    for (const id of seeded.durable) expect(ks.getEntry(id)?.sourceThreadDeletedAt).not.toBeNull();
    const FIRST = '2000-01-01 00:00:00';
    durableDb().prepare('UPDATE knowledge_entries SET source_thread_deleted_at = ? WHERE source_thread_id = ?').run(FIRST, 't-legacy-fails');

    const second = await deleteChat('t-legacy-fails');

    expect(second.status).toBe(200);
    expect(ts.getThread('t-legacy-fails')).toBeUndefined();
    expect(promptStore().getById(waiting), 'withdrawn once the chat is gone').toMatchObject({ closed_reason: 'thread_deleted' });
    expect(legacyMarker(seeded.legacy)).toMatch(/^\d{4}-/);
    for (const id of seeded.durable) expect(ks.getEntry(id)?.sourceThreadDeletedAt).toBe(FIRST);
  });

  async function openChat(threadId: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ threadId }),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  }

  it('a deleted chat stays deleted: opening it again answers 410 and creates no thread', async () => {
    const { ts } = stores();
    const id = randomUUID();
    const live = randomUUID();
    ts.createThread(id, { title: 'about to go' });
    ts.createThread(live, { title: 'stays' });
    expect((await deleteChat(id)).status).toBe(200);

    // A tab that still shows it, or a link into it.
    const again = await openChat(id);

    expect(again.status).toBe(410);
    expect(again.body['code']).toBe('thread_deleted');
    expect(ts.getThread(id), 'no empty thread under the old id').toBeUndefined();
    // Positive control on the same route: a chat that was not deleted still opens.
    expect((await openChat(live)).status).toBe(201);
  });

  it('a mandate is refused a deleted owner chat the same way as one that never existed', async () => {
    // 410 only after the ownership check: a mandate must not learn which of the owner's chats
    // existed and were deleted.
    const { ts } = stores();
    const deleted = randomUUID();
    ts.createThread(deleted, { title: 'the owner\'s' });
    expect((await deleteChat(deleted)).status).toBe(200);
    const token = webUiLoginSession(SECRET, {
      kind: 'mandate', email: 'recipient@example.invalid', display: 'TEST-DISPLAY',
      mandate_id: 'TEST-MANDATE-1', mandate_expires_at: '2100-01-01T00:00:00.000Z',
    })!.token;
    const asMandate = async (threadId: string): Promise<number> => (await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { cookie: `lynox_session=${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ threadId }),
    })).status;

    const onDeleted = await asMandate(deleted);
    const onNeverExisted = await asMandate(randomUUID());

    expect(onDeleted).toBe(403);
    expect(onDeleted, 'same answer either way').toBe(onNeverExisted);
  });

  it('an escalation thread the owner deleted is refused the same way', async () => {
    const { ts } = stores();
    const id = 'escalation-tomb01';
    ts.createThread(id, { title: 'agent asked' });
    expect((await deleteChat(id)).status).toBe(200);

    expect((await openChat(id)).status).toBe(410);
    expect(ts.getThread(id)).toBeUndefined();
  });

  function promptStore(): PromptStore {
    const ps = (api as unknown as { engine: { getPromptStore: () => PromptStore | null } }).engine.getPromptStore();
    if (!ps) throw new Error('fixture: no prompt store');
    return ps;
  }

  it('deleting a chat withdraws the question a run waits on in it, and only that one', async () => {
    const { ts } = stores();
    const ps = promptStore();
    const id = randomUUID();
    const other = randomUUID();
    ts.createThread(id, { title: 'a run asks here' });
    ts.createThread(other, { title: 'another chat' });
    const asked = ps.insertAskUser(id, 'Which list, A or B?');
    const kept = ps.insertAskUser(other, 'Send it now?');

    expect((await deleteChat(id)).status).toBe(200);

    expect(ps.getById(asked)).toMatchObject({ status: 'expired', closed_reason: 'thread_deleted' });
    expect(ps.getById(kept)).toMatchObject({ status: 'pending', closed_reason: null });
  });

  it('deleting a chat stops a background task running in it and waits for it, so what it learned is marked too', async () => {
    // A task run whose session is the chat, in the engine's real worker loop. What it writes
    // lands at its end: shortly after it is stopped, otherwise after 1.5 s. The wait keeps the
    // write ahead of the marking (without it the write lands unmarked); the flag says the route
    // stopped the run, as the chat's deletion, rather than waiting out its own end.
    const { ts, ks, kl } = stores();
    const chat = randomUUID();
    ts.createThread(chat, { title: 'a task runs here' });
    const loop = (api as unknown as { engine: { getWorkerLoop: () => unknown } }).engine.getWorkerLoop();
    if (loop === null) throw new Error('fixture: no worker loop');
    const tasks = (loop as { activeTasks: Map<string, unknown> }).activeTasks;
    // The chat is marked as being deleted while the run is stopped, and released afterwards.
    const deleting = loop as { markChatDeleting: (id: string) => () => void };
    const mark = deleting.markChatDeleting.bind(deleting);
    const marks: string[] = [];
    let releases = 0;
    let markedAtStop = -1;
    const markSpy = vi.spyOn(deleting, 'markChatDeleting').mockImplementation((id: string) => {
      marks.push(id);
      const release = mark(id);
      return () => { releases++; release(); };
    });
    let ended!: () => void;
    const done = new Promise<void>((resolve) => { ended = resolve; });
    const land = (): void => {
      if (!tasks.has('trg-in-chat')) return;
      kl.getDb().createMemory({
        text: `Walkfalke opens a third site (${chat})`, namespace: 'knowledge',
        scopeType: 'global', scopeId: '', sourceThreadId: chat, embedding: [0.3, 0.2, 0.1],
      });
      ks.write({ text: `Walkfalke opens a third site (${chat})`, sourceChannel: 'agent', sourceUntrusted: false, sourceThreadId: chat });
      tasks.delete('trg-in-chat');
      ended();
    };
    const ownEnd = setTimeout(land, 1500);
    const entry: Record<string, unknown> = {
      effect: 'run_agent',
      ownerStop: new AbortController(),
      controller: new AbortController(),
      session: { sessionId: chat, abort: () => { markedAtStop = marks.length - releases; clearTimeout(ownEnd); setTimeout(land, 20); } },
    };
    tasks.set('trg-in-chat', entry);
    try {
      expect((await deleteChat(chat)).status).toBe(200);
      await done;
    } finally {
      clearTimeout(ownEnd);
      tasks.delete('trg-in-chat');
    }

    const unmarkedLegacy = legacyDb().prepare('SELECT COUNT(*) AS n FROM memories WHERE source_thread_id = ? AND source_thread_deleted_at IS NULL').get(chat) as { n: number };
    const unmarkedDurable = durableDb().prepare('SELECT COUNT(*) AS n FROM knowledge_entries WHERE source_thread_id = ? AND source_thread_deleted_at IS NULL').get(chat) as { n: number };
    const all = legacyDb().prepare('SELECT COUNT(*) AS n FROM memories WHERE source_thread_id = ?').get(chat) as { n: number };
    const allDurable = durableDb().prepare('SELECT COUNT(*) AS n FROM knowledge_entries WHERE source_thread_id = ?').get(chat) as { n: number };
    // Positive control: the run did write, in both stores.
    expect(all.n).toBe(1);
    expect(allDurable.n).toBe(1);
    expect(unmarkedLegacy.n).toBe(0);
    expect(unmarkedDurable.n).toBe(0);
    expect(entry['chatDeleted'], 'stopped as the chat\'s deletion').toBe(true);
    expect(marks).toEqual([chat]);
    expect(markedAtStop, 'marked while its runs were stopped').toBe(1);
    expect(releases, 'released once the delete is done').toBe(1);
    markSpy.mockRestore();
  });

  function runHistory(): RunHistory {
    const rh = (api as unknown as { engine: { getRunHistory: () => RunHistory | null } }).engine.getRunHistory();
    if (!rh) throw new Error('fixture: no run history');
    return rh;
  }

  /**
   * One run of `threadId` with content in every store the chat's runs reach: its tool call, a
   * question asked in the chat, a workflow it started with a step result, a run it spawned, a
   * process taken from it (one plain, one promoted to a workflow), a security event, a
   * pre-approval and an advisor suggestion. Written in clear with raw SQL: the store encrypts what its own writers put
   * in, and a search for the mark would then find nothing whether the delete blanked it or not.
   */
  function seedRuns(threadId: string, mark: string): { runId: string; child: string } {
    const rh = runHistory();
    const db = rh.getDb();
    const runId = rh.insertRun({ sessionId: threadId, taskText: 't', modelTier: 'sonnet', modelId: 'm' });
    rh.updateRun(runId, { status: 'failed', costUsd: 0.25 });
    db.prepare('UPDATE runs SET task_text = ?, response_text = ?, error_text = ?, task_hash = ?, prompt_hash = ? WHERE id = ?')
      .run(`task ${mark}`, `reply ${mark}`, `error ${mark}`, mark, mark, runId);
    const child = rh.insertRun({ sessionId: `spawned-${threadId}`, taskText: 't', modelTier: 'sonnet', modelId: 'm' });
    db.prepare('UPDATE runs SET task_text = ?, spawn_parent_id = ? WHERE id = ?').run(`child ${mark}`, runId, child);
    const call = `tc-${threadId}`;
    db.prepare(`INSERT INTO run_tool_calls (id, run_id, tool_name, input_json, output_json) VALUES (?, ?, 'http_request', ?, ?)`)
      .run(call, runId, `{"v":"${mark}"}`, `failed ${mark}`);
    db.prepare(`INSERT INTO pending_prompts (id, session_id, prompt_type, question, options_json, answer, status, expires_at)
      VALUES (?, ?, 'ask_user', ?, ?, ?, 'answered', '2099-01-01T00:00:00.000Z')`).run(`pp-${threadId}`, threadId, mark, `["${mark}"]`, mark);
    db.prepare(`INSERT INTO pipeline_runs (id, manifest_name, status, manifest_json, origin_thread_id, error) VALUES (?, 'wf', 'failed', ?, ?, ?)`)
      .run(`wf-${threadId}`, `{"p":"${mark}"}`, threadId, mark);
    db.prepare(`INSERT INTO pipeline_step_results (pipeline_run_id, step_id, status, result, error) VALUES (?, 's1', 'failed', ?, ?)`)
      .run(`wf-${threadId}`, mark, mark);
    db.prepare(`INSERT INTO processes (id, name, description, source_run_id, steps_json, parameters_json) VALUES (?, 'weekly', ?, ?, ?, ?)`)
      .run(`proc-${threadId}`, mark, runId, `[{"q":"${mark}"}]`, `[{"d":"${mark}"}]`);
    db.prepare(`INSERT INTO processes (id, name, description, source_run_id, steps_json, parameters_json, promoted_to_pipeline_id) VALUES (?, 'saved', ?, ?, ?, '[]', 'wf-saved')`)
      .run(`promoted-${threadId}`, `saved ${mark}`, runId, `[{"q":"saved ${mark}"}]`);
    db.prepare(`INSERT INTO security_events (event_type, tool_name, input_preview, decision, run_id, detail) VALUES ('danger_flagged', 'http_request', ?, 'flagged', ?, ?)`)
      .run(mark, runId, mark);
    db.prepare(`INSERT INTO wire_snapshots (run_id, turn_index, model, provider, system_prompt_hash, user_message, user_message_chars, tool_names, tool_count, max_tokens, ephemeral_tail_present, ephemeral_tail_chars, captured_at)
      VALUES (?, 0, 'm', 'p', 'h', ?, 1, '[]', 0, 1, 0, 0, 0)`).run(runId, mark);
    db.prepare(`INSERT INTO pre_approval_sets (id, task_summary, approved_by, patterns_json, max_uses, ttl_ms, run_id) VALUES (?, ?, 'owner', ?, 1, 1, ?)`)
      .run(`pa-${threadId}`, mark, `["${mark}"]`, runId);
    db.prepare(`INSERT INTO pre_approval_events (set_id, pattern_idx, tool_name, match_string, pattern, decision, run_id) VALUES (?, 0, 'http_request', ?, ?, 'approved', ?)`)
      .run(`pa-${threadId}`, mark, mark, runId);
    db.prepare(`INSERT INTO advisor_suggestions (run_id, type, priority, title, detail, estimated_impact_json) VALUES (?, 'cost', 'low', ?, ?, ?)`)
      .run(runId, mark, mark, `{"n":"${mark}"}`);
    return { runId, child };
  }

  /**
   * The columns {@link seedRuns} writes the mark into, per store. Its own list, not the blanking's:
   * a store left out of the blanking must fail its test here, not drop out of it.
   */
  const SEEDED: Record<string, readonly string[]> = {
    advisor_suggestions: ['title', 'detail', 'estimated_impact_json'],
    pending_prompts: ['question', 'options_json', 'answer'],
    pipeline_runs: ['manifest_json', 'error'],
    pipeline_step_results: ['result', 'error'],
    pre_approval_events: ['match_string', 'pattern'],
    pre_approval_sets: ['task_summary', 'patterns_json'],
    processes: ['description', 'steps_json', 'parameters_json'],
    run_tool_calls: ['input_json', 'output_json'],
    runs: ['task_text', 'response_text', 'error_text', 'task_hash', 'prompt_hash'],
    security_events: ['input_preview', 'detail'],
    wire_snapshots: ['user_message'],
  };

  /** The seeded columns of `table` that still hold `mark`. */
  function columnsHolding(table: string, mark: string): string[] {
    const db = runHistory().getDb();
    return (SEEDED[table] ?? []).filter((c) =>
      (db.prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE "${c}" LIKE ?`).get(`%${mark}%`) as { n: number }).n > 0);
  }

  describe('the content of the chat\'s runs goes with it; the rows and their costs stay', () => {
    const MARK = `gone-${randomBytes(6).toString('hex')}`;
    const KEPT = `kept-${randomBytes(6).toString('hex')}`;
    let seeded: { runId: string; child: string };

    beforeAll(async () => {
      const { ts } = stores();
      ts.createThread('t-runs-gone', { title: 'its runs go' });
      ts.createThread('t-runs-kept', { title: 'another chat' });
      seeded = seedRuns('t-runs-gone', MARK);
      seedRuns('t-runs-kept', KEPT);
      // Positive control: before the delete every store holds the mark.
      for (const table of Object.keys(SEEDED)) {
        if (columnsHolding(table, MARK).length === 0) throw new Error(`fixture: the seed did not reach ${table}`);
      }
      const { status } = await deleteChat('t-runs-gone');
      if (status !== 200) throw new Error(`fixture: delete answered ${String(status)}`);
    });

    it.each(Object.keys(SEEDED))('%s keeps none of the chat\'s content', (table) => {
      expect(columnsHolding(table, MARK)).toEqual([]);
    });

    it('keeps every run with its cost, and blanks the run it spawned', () => {
      const db = runHistory().getDb();
      const row = (id: string) => db.prepare('SELECT task_text AS t, cost_usd AS c FROM runs WHERE id = ?').get(id) as { t: string; c: number } | undefined;
      expect(row(seeded.runId)).toEqual({ t: FALLBACK_MARKER, c: 0.25 });
      expect(row(seeded.child)?.t).toBe(FALLBACK_MARKER);
    });

    it('blanks a process promoted to a workflow as well: it is lineage, the workflow lives elsewhere', () => {
      const proc = runHistory().getDb().prepare('SELECT description, steps_json, promoted_to_pipeline_id AS p FROM processes WHERE id = ?').get('promoted-t-runs-gone');
      expect(proc).toEqual({ description: FALLBACK_MARKER, steps_json: FALLBACK_MARKER, p: 'wf-saved' });
    });

    it('leaves another chat\'s runs as they were', () => {
      for (const table of Object.keys(SEEDED)) {
        expect(columnsHolding(table, KEPT).length, table).toBeGreaterThan(0);
      }
    });
  });

  describe('what a run of the chat writes after the delete is blanked too', () => {
    const MARK = `late-${randomBytes(6).toString('hex')}`;
    const KEPT = `other-${randomBytes(6).toString('hex')}`;
    let seeded: { runId: string; child: string };
    let lateQuestion = '';
    let otherRun = '';

    /** A write into every content store, keyed on `runId` and `workflow`, as a run still going would do. */
    function writeLate(db: Database.Database, runId: string, workflow: string, mark: string, tag: string, status: 'pending' | 'answered'): string {
      db.prepare('UPDATE runs SET response_text = ?, error_text = ? WHERE id = ?').run(`answer ${mark}`, `error ${mark}`, runId);
      db.prepare(`INSERT INTO run_tool_calls (id, run_id, tool_name, input_json, output_json) VALUES (?, ?, 'http_request', ?, ?)`)
        .run(`late-tc-${tag}`, runId, `{"v":"${mark}"}`, `out ${mark}`);
      db.prepare('UPDATE pipeline_runs SET error = ?, manifest_json = ? WHERE id = ?').run(mark, `{"p":"${mark}"}`, workflow);
      db.prepare(`INSERT INTO pipeline_step_results (pipeline_run_id, step_id, status, result, error) VALUES (?, 'late', 'failed', ?, ?)`).run(workflow, mark, mark);
      db.prepare(`INSERT INTO processes (id, name, description, source_run_id, steps_json, parameters_json) VALUES (?, 'late', ?, ?, ?, ?)`)
        .run(`late-proc-${tag}`, mark, runId, `[{"q":"${mark}"}]`, `[{"d":"${mark}"}]`);
      db.prepare(`INSERT INTO security_events (event_type, tool_name, input_preview, decision, run_id, detail) VALUES ('danger_flagged', 'http_request', ?, 'flagged', ?, ?)`)
        .run(mark, runId, mark);
      db.prepare(`INSERT INTO wire_snapshots (run_id, turn_index, model, provider, system_prompt_hash, user_message, user_message_chars, tool_names, tool_count, max_tokens, ephemeral_tail_present, ephemeral_tail_chars, captured_at)
        VALUES (?, 7, 'm', 'p', 'h', ?, 1, '[]', 0, 1, 0, 0, 0)`).run(runId, mark);
      db.prepare(`INSERT INTO pre_approval_sets (id, task_summary, approved_by, patterns_json, max_uses, ttl_ms, run_id) VALUES (?, ?, 'owner', ?, 1, 1, ?)`)
        .run(`late-pa-${tag}`, mark, `["${mark}"]`, runId);
      db.prepare(`INSERT INTO pre_approval_events (set_id, pattern_idx, tool_name, match_string, pattern, decision, run_id) VALUES (?, 0, 'http_request', ?, ?, 'approved', NULL)`)
        .run(`late-pa-${tag}`, mark, mark);
      db.prepare(`INSERT INTO advisor_suggestions (run_id, type, priority, title, detail, estimated_impact_json) VALUES (?, 'cost', 'low', ?, ?, ?)`)
        .run(runId, mark, mark, `{"n":"${mark}"}`);
      const question = `late-pp-${tag}`;
      db.prepare(`INSERT INTO pending_prompts (id, session_id, prompt_type, question, options_json, status, expires_at)
        VALUES (?, ?, 'ask_user', ?, ?, ?, '2099-01-01T00:00:00.000Z')`).run(question, workflow, mark, `["${mark}"]`, status);
      return question;
    }

    beforeAll(async () => {
      const { ts } = stores();
      ts.createThread('t-late', { title: 'still running' });
      ts.createThread('t-late-other', { title: 'another chat' });
      seeded = seedRuns('t-late', `seed-${MARK}`);
      otherRun = seedRuns('t-late-other', `seed-${KEPT}`).runId;
      if ((await deleteChat('t-late')).status !== 200) throw new Error('fixture: delete failed');
      // Positive control: the same writes into the other chat keep their content (asserted below).
      // Answered, so the control leaves no open question in the shared engine.
      writeLate(runHistory().getDb(), otherRun, 'wf-t-late-other', KEPT, 'other', 'answered');
      lateQuestion = writeLate(runHistory().getDb(), seeded.runId, 'wf-t-late', MARK, 'gone', 'pending');
    });

    it.each(Object.keys(SEEDED))('%s holds nothing written after the delete', (table) => {
      expect(columnsHolding(table, MARK)).toEqual([]);
    });

    it('the same writes into another chat keep their content', () => {
      for (const table of Object.keys(SEEDED)) expect(columnsHolding(table, KEPT).length, table).toBeGreaterThan(0);
    });

    it('a question asked after the delete under its workflow is closed as deleted', () => {
      expect(promptStore().getById(lateQuestion)).toMatchObject({ status: 'expired', closed_reason: 'thread_deleted', question: FALLBACK_MARKER });
    });

    it('a write through the store\'s own writer is blanked, and the run keeps its cost', () => {
      runHistory().updateRun(seeded.runId, { responseText: `writer ${MARK}`, costUsd: 0.5 });
      const row = runHistory().getDb().prepare('SELECT response_text AS r, cost_usd AS c FROM runs WHERE id = ?').get(seeded.runId);
      expect(row).toEqual({ r: FALLBACK_MARKER, c: 0.5 });
    });

    it('a write on another connection to the file is blanked too', () => {
      const other = new BetterSqlite3(runHistory().getDb().name);
      try {
        other.prepare(`INSERT INTO security_events (event_type, tool_name, input_preview, decision, run_id, detail) VALUES ('danger_flagged', 'x', ?, 'flagged', ?, ?)`)
          .run(`conn ${MARK}`, seeded.child, `conn ${MARK}`);
      } finally { other.close(); }
      expect(columnsHolding('security_events', `conn ${MARK}`)).toEqual([]);
    });

    it('a run or workflow started later under the chat, its runs or its workflows is blanked', () => {
      const db = runHistory().getDb();
      const spawned = runHistory().insertRun({ sessionId: 'spawned-late', taskText: `spawned ${MARK}`, modelTier: 'sonnet', modelId: 'm', spawnParentId: seeded.child });
      // A parent set after the insert reaches the run as well.
      const adopted = runHistory().insertRun({ sessionId: 'adopted-late', taskText: 't', modelTier: 'sonnet', modelId: 'm' });
      db.prepare('UPDATE runs SET batch_parent_id = ?, task_text = ? WHERE id = ?').run(seeded.runId, `adopted ${MARK}`, adopted);
      const inChat = runHistory().insertRun({ sessionId: 't-late', taskText: `chat ${MARK}`, modelTier: 'sonnet', modelId: 'm' });
      db.prepare(`INSERT INTO pipeline_runs (id, manifest_name, status, manifest_json, origin_thread_id) VALUES ('wf-late-new', 'wf', 'running', ?, 't-late')`).run(`{"p":"${MARK}"}`);
      db.prepare(`INSERT INTO pipeline_runs (id, manifest_name, status, manifest_json, parent_run_id) VALUES ('wf-late-nested', 'wf', 'running', ?, 'wf-late-new')`).run(`{"p":"${MARK}"}`);
      const step = runHistory().insertRun({ sessionId: 'wf-late-nested', taskText: `step ${MARK}`, modelTier: 'sonnet', modelId: 'm' });
      const text = (id: string) => (db.prepare('SELECT task_text AS t FROM runs WHERE id = ?').get(id) as { t: string }).t;
      expect([text(spawned), text(adopted), text(inChat), text(step)]).toEqual([FALLBACK_MARKER, FALLBACK_MARKER, FALLBACK_MARKER, FALLBACK_MARKER]);
      expect(columnsHolding('pipeline_runs', MARK)).toEqual([]);
    });

    it('a question a schedule parked under the chat\'s workflow is closed too', () => {
      runHistory().getDb().prepare(`INSERT INTO pending_prompts (id, session_id, prompt_type, question, status, expires_at, trigger_id)
        VALUES ('late-parked', 'wf-t-late', 'ask_user', ?, 'pending', '2099-01-01T00:00:00.000Z', 'trg-late')`).run(MARK);
      expect(promptStore().getById('late-parked')).toMatchObject({ status: 'expired', closed_reason: 'thread_deleted', question: FALLBACK_MARKER });
    });
  });

  it('deleting the thread a scheduled workflow asks in blanks the workflow itself, now and later', async () => {
    const { ts } = stores();
    const mark = `asks-${randomBytes(6).toString('hex')}`;
    // A scheduled workflow's questions have their own thread, whose id is the workflow run's.
    const workflow = randomUUID();
    ts.createThread(workflow, { title: 'questions of a schedule' });
    const db = runHistory().getDb();
    db.prepare(`INSERT INTO pipeline_runs (id, manifest_name, status, manifest_json, error) VALUES (?, 'wf', 'running', ?, ?)`).run(workflow, `{"p":"${mark}"}`, mark);
    db.prepare(`INSERT INTO pipeline_step_results (pipeline_run_id, step_id, status, result) VALUES (?, 's1', 'ok', ?)`).run(workflow, mark);

    expect((await deleteChat(workflow)).status).toBe(200);
    db.prepare(`INSERT INTO pipeline_step_results (pipeline_run_id, step_id, status, result) VALUES (?, 's2', 'ok', ?)`).run(workflow, `later ${mark}`);

    expect(columnsHolding('pipeline_runs', mark)).toEqual([]);
    expect(columnsHolding('pipeline_step_results', mark)).toEqual([]);
  });

  it('deleting a chat forgets the outputs of its workflows that a retry would read, also of one ending later', async () => {
    const { ts } = stores();
    const id = randomUUID();
    const other = randomUUID();
    ts.createThread(id, { title: 'ran a workflow' });
    const state = { manifest: { name: 'wf', steps: [] }, state: { outputs: new Map() }, ranAs: 'owner' } as unknown as Parameters<typeof recordExecutedState>[1];
    recordExecutedState(`wf-run-${id}`, { ...state, originThreadId: id });
    recordExecutedState(`wf-other-${id}`, { ...state, originThreadId: other });

    expect((await deleteChat(id)).status).toBe(200);
    // A workflow the chat started that ends after the delete records its outputs then.
    recordExecutedState(`wf-late-${id}`, { ...state, originThreadId: id });

    expect(getExecutedResult(`wf-run-${id}`)).toBeUndefined();
    expect(getExecutedResult(`wf-late-${id}`)).toBeUndefined();
    expect(getExecutedResult(`wf-other-${id}`)).toBeDefined();
    forgetExecutedStatesOfChat(other, []);
  });

  it('deleting a chat forgets its workflow by id after a retry from another chat made that chat the origin', async () => {
    const { ts } = stores();
    const id = randomUUID();
    const retrier = randomUUID();
    ts.createThread(id, { title: 'ran a workflow another chat retried' });
    const workflow = `wf-retried-${id}`;
    // A run has its own id; the workflow it executed is `workflow_id`, which the retry cache is keyed by.
    runHistory().getDb().prepare(`INSERT INTO pipeline_runs (id, manifest_name, status, manifest_json, origin_thread_id, workflow_id) VALUES (?, 'wf', 'completed', '{}', ?, ?)`).run(`run-of-${workflow}`, id, workflow);
    const state = { manifest: { name: 'wf', steps: [] }, state: { outputs: new Map() }, ranAs: 'owner' } as unknown as Parameters<typeof recordExecutedState>[1];
    // The retry records the state again with the retrying chat as its origin; the outputs are this chat's.
    recordExecutedState(workflow, { ...state, originThreadId: retrier });

    expect((await deleteChat(id)).status).toBe(200);

    expect(getExecutedResult(workflow)).toBeUndefined();
    forgetExecutedStatesOfChat(retrier, []);
  });

  it('a question a schedule parked in the chat before the delete is closed too', async () => {
    const { ts } = stores();
    const id = randomUUID();
    ts.createThread(id, { title: 'a schedule asked here' });
    runHistory().getDb().prepare(`INSERT INTO pending_prompts (id, session_id, prompt_type, question, status, expires_at, trigger_id)
      VALUES (?, ?, 'ask_user', 'Send it?', 'pending', '2099-01-01T00:00:00.000Z', 'trg-early')`).run(`parked-${id}`, id);

    expect((await deleteChat(id)).status).toBe(200);

    expect(promptStore().getById(`parked-${id}`)).toMatchObject({ status: 'expired', closed_reason: 'thread_deleted', question: FALLBACK_MARKER });
  });

  it('a failure in the third store answers 500 and changes nothing; deleting again clears every store', async () => {
    const { ts } = stores();
    const mark = `retry-${randomBytes(6).toString('hex')}`;
    ts.createThread('t-runs-retry', { title: 'fails once' });
    seedRuns('t-runs-retry', mark);
    const tables = Object.keys(SEEDED);
    const third = tables[2]!;
    const db = runHistory().getDb();
    // Temp, so it lives on the engine's own connection only and goes with the DROP below.
    db.exec(`CREATE TEMP TRIGGER fail_third BEFORE UPDATE ON "${third}" BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;`);
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let first: { status: number; body: Record<string, unknown> };
    try {
      first = await deleteChat('t-runs-retry');
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_third');
      spy.mockRestore();
    }

    expect(first.status).toBe(500);
    expect(ts.getThread('t-runs-retry'), 'the chat is still there').toBeDefined();
    // Nothing went half way: the stores before the third hold their content again.
    for (const table of tables) expect(columnsHolding(table, mark).length, table).toBeGreaterThan(0);

    const second = await deleteChat('t-runs-retry');

    expect(second.status).toBe(200);
    expect(ts.getThread('t-runs-retry')).toBeUndefined();
    for (const table of tables) expect(columnsHolding(table, mark), table).toEqual([]);
  });

  it('a failure after the chat is deleted answers 500 and undoes the delete and the blanking; deleting again finishes', async () => {
    const { ts } = stores();
    const mark = `late-${randomBytes(6).toString('hex')}`;
    ts.createThread('t-runs-late', { title: 'fails after the delete' });
    seedRuns('t-runs-late', mark);
    const db = runHistory().getDb();
    // The wire snapshots go last, after the chat's own row: only the outer transaction can take
    // the delete and the blanking back when they fail.
    db.exec(`CREATE TEMP TRIGGER fail_last BEFORE DELETE ON wire_snapshots BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;`);
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let first: { status: number; body: Record<string, unknown> };
    try {
      first = await deleteChat('t-runs-late');
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_last');
      spy.mockRestore();
    }

    expect(first.status).toBe(500);
    expect(ts.getThread('t-runs-late'), 'the chat is still there').toBeDefined();
    expect(ts.isDeleted('t-runs-late'), 'and not refused as deleted').toBe(false);
    for (const table of Object.keys(SEEDED)) expect(columnsHolding(table, mark).length, table).toBeGreaterThan(0);

    expect((await deleteChat('t-runs-late')).status).toBe(200);
    expect(ts.getThread('t-runs-late')).toBeUndefined();
    for (const table of Object.keys(SEEDED)) expect(columnsHolding(table, mark), table).toEqual([]);
  });

  it('a question a workflow started from the chat is waiting on is blanked and withdrawn, not left open', async () => {
    const { ts } = stores();
    const ps = promptStore();
    const id = randomUUID();
    const workflow = `wf-${id}`;
    ts.createThread(id, { title: 'started a workflow' });
    runHistory().getDb().prepare(`INSERT INTO pipeline_runs (id, manifest_name, status, manifest_json, origin_thread_id) VALUES (?, 'wf', 'running', '{}', ?)`).run(workflow, id);
    // A step of the workflow asks under the workflow's id, as its runs do.
    const asked = ps.insertAskUser(workflow, 'Which list, A or B?', ['A', 'B']);
    const other = ps.insertAskUser(`wf-${randomUUID()}`, 'Send it now?', ['Yes', 'No']);

    expect((await deleteChat(id)).status).toBe(200);

    expect(ps.getById(asked)).toMatchObject({ status: 'expired', closed_reason: 'thread_deleted', question: FALLBACK_MARKER });
    expect(ps.getById(other)).toMatchObject({ status: 'pending', closed_reason: null });
  });

  function cleanupRecord(threadId: string): { sinks: string[] } | null | undefined {
    const row = runHistory().getDb().prepare('SELECT cleanup_json AS c FROM deleted_threads WHERE id = ?').get(threadId) as { c: string | null } | undefined;
    return row === undefined ? undefined : row.c === null ? null : JSON.parse(row.c) as { sinks: string[] };
  }

  it('a step after the commit that fails is kept as owed, and the erasure sweep finishes it', async () => {
    const { ts } = stores();
    const ps = promptStore();
    const id = randomUUID();
    ts.createThread(id, { title: 'its question is withdrawn late' });
    const asked = ps.insertAskUser(id, 'Which list, A or B?');
    const withdraw = vi.spyOn(ps, 'withdrawForDeletedThread').mockImplementationOnce(() => { throw new Error('database is locked'); });
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let first: { status: number; body: Record<string, unknown> };
    try {
      first = await deleteChat(id);
    } finally {
      err.mockRestore();
    }

    // The chat is gone, so the answer is 200; its question is still open, and a second delete finds no chat.
    expect(first.status).toBe(200);
    expect(ts.getThread(id)).toBeUndefined();
    expect(ps.getById(asked)).toMatchObject({ status: 'pending' });
    expect(cleanupRecord(id)).toMatchObject({ sinks: ['prompts'] });
    expect((await deleteChat(id)).status).toBe(404);

    const engine = (api as unknown as { engine: { sweepConnectionErasures: () => void } }).engine;
    engine.sweepConnectionErasures();
    await vi.waitFor(() => expect(ps.getById(asked)).toMatchObject({ status: 'expired', closed_reason: 'thread_deleted' }));
    await vi.waitFor(() => expect(cleanupRecord(id)).toBeNull());
    withdraw.mockRestore();
  });

  it('the record is written with the delete: when it cannot be shortened afterwards, every step stays owed and the sweep runs them', async () => {
    const { ts } = stores();
    const ps = promptStore();
    const id = randomUUID();
    ts.createThread(id, { title: 'ends before its record is shortened' });
    const asked = ps.insertAskUser(id, 'Which list, A or B?');
    const db = runHistory().getDb();
    // The write in the delete's transaction goes through (no record yet); the one after the steps
    // does not. The question is withdrawn only by the sweep: its first withdraw fails.
    db.exec(`CREATE TEMP TRIGGER keep_record BEFORE UPDATE OF cleanup_json ON deleted_threads WHEN OLD.cleanup_json IS NOT NULL BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;`);
    const withdraw = vi.spyOn(ps, 'withdrawForDeletedThread').mockImplementationOnce(() => { throw new Error('database is locked'); });
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      expect((await deleteChat(id)).status).toBe(200);
    } finally {
      db.exec('DROP TRIGGER IF EXISTS keep_record');
      err.mockRestore();
    }
    expect(cleanupRecord(id)).toMatchObject({ sinks: ['prompts', 'pipeline-memory', 'wire-sink-files'] });
    expect(ps.getById(asked)).toMatchObject({ status: 'pending' });

    const engine = (api as unknown as { engine: { sweepConnectionErasures: () => void } }).engine;
    engine.sweepConnectionErasures();
    await vi.waitFor(() => expect(cleanupRecord(id)).toBeNull());
    expect(ps.getById(asked)).toMatchObject({ status: 'expired', closed_reason: 'thread_deleted' });
    withdraw.mockRestore();
  });

  it('a delete whose steps after the commit all ran leaves no record owed', async () => {
    const { ts } = stores();
    const id = randomUUID();
    ts.createThread(id, { title: 'clean delete' });
    expect((await deleteChat(id)).status).toBe(200);
    expect(cleanupRecord(id)).toBeNull();
  });

  it('a session built for a deleted id writes no thread row', () => {
    // The session path behind the route, for a caller that does not ask the route first: the
    // store refuses, so nothing comes back under the old id.
    const { ts } = stores();
    const id = randomUUID();
    ts.createThread(id);
    ts.deleteThread(id);
    const engine = (api as unknown as { engine: { createSession: (o: { sessionId: string }) => unknown } }).engine;
    engine.createSession({ sessionId: id });
    expect(ts.getThread(id)).toBeUndefined();
  });
});
