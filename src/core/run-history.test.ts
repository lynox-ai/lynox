import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import BetterSqlite3 from 'better-sqlite3';
import { RunHistory, callFactsOf, hashTask, PIPELINE_RUN_CHAIN_LIMIT } from './run-history.js';
import type { CallApiCost } from './call-connection.js';
import { EngineDb } from './engine-db.js';
import { CURRENT_PIPELINE_SCHEMA_VERSION } from './pipeline-schema-migration.js';
import { dropDeletedChatGuardDdl } from './deleted-chat-guard.js';

describe('RunHistory', () => {
  const tmpDirs: string[] = [];
  const engines: EngineDb[] = [];

  function createHistory(): RunHistory {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-hist-'));
    tmpDirs.push(dir);
    const history = new RunHistory(join(dir, 'test.db'));
    // S3f: workflow/trigger defs live in engine.db — wire it so their persistence works.
    const engine = new EngineDb(join(dir, 'engine.db'));
    engines.push(engine);
    history.setVerbGraph(engine);
    return history;
  }

  afterEach(() => {
    for (const e of engines) { try { e.close(); } catch { /* already closed */ } }
    engines.length = 0;
    for (const dir of tmpDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
    tmpDirs.length = 0;
  });

  it('creates database and schema', () => {
    const h = createHistory();
    expect(h).toBeDefined();
    h.close();
  });

  it('fails LOUD on a migration error — never wipes the history DB as if corrupt', () => {
    // Same class of fix as EngineDb: a migration throw must propagate (keep the
    // file — it holds the run log, thread anchors + resumable prompts), NOT be
    // mistaken for corruption and routed to rename-aside + recreate. Reproduce the
    // non-idempotent fault: a v45-stamped DB whose threads table ALREADY carries
    // v46's primary_subject_id column, so v46's `ALTER … ADD COLUMN` throws.
    const dir = mkdtempSync(join(tmpdir(), 'lynox-hist-migfail-'));
    tmpDirs.push(dir);
    const dbPath = join(dir, 'test.db');
    const raw = new BetterSqlite3(dbPath);
    raw.exec(`
      CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
      INSERT INTO schema_version (version) VALUES (45);
      CREATE TABLE threads (id TEXT PRIMARY KEY, primary_subject_id TEXT);
    `);
    raw.prepare('INSERT INTO threads (id) VALUES (?)').run('keep-me');
    raw.close();

    // The open THROWS (fail loud), rather than silently recreating.
    // The boot's option: the mode in which a mistaken corruption branch would wipe the file.
    expect(() => new RunHistory(dbPath, undefined, { onCorruption: 'recreate' })).toThrow(/duplicate column name: primary_subject_id/i);
    // No .corrupt-* sidecar was minted — the original file was left in place…
    expect(readdirSync(dir).some(f => f.startsWith('test.db.corrupt-'))).toBe(false);
    // …and the real row survives, still stamped v45 (the v46 txn rolled back).
    const check = new BetterSqlite3(dbPath);
    expect(check.prepare("SELECT id FROM threads WHERE id = 'keep-me'").get()).toEqual({ id: 'keep-me' });
    expect((check.prepare('SELECT MAX(version) as v FROM schema_version').get() as { v: number }).v).toBe(45);
    check.close();
  });

  it('sets a busy_timeout on the history connection', () => {
    const h = createHistory();
    expect(h.getDb().pragma('busy_timeout', { simple: true })).toBe(5000);
    h.close();
  });

  it('migration v46 adds the threads.primary_subject_id anchor column (Context-Hierarchy Scoping Slice A)', () => {
    const h = createHistory(); // runs all MIGRATIONS incl. v46 on a real history.db
    const db = h.getDb();
    const cols = (db.prepare('PRAGMA table_info(threads)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('primary_subject_id');
    // the anchor lookup index is created alongside the column
    const idxs = (db.prepare('PRAGMA index_list(threads)').all() as Array<{ name: string }>).map((i) => i.name);
    expect(idxs).toContain('idx_threads_primary_subject');
    // writable + nullable soft ref (no cross-DB FK — subjects live in engine.db)
    db.prepare("INSERT INTO threads (id, primary_subject_id) VALUES ('anchor-t', 'subj-1')").run();
    const row = db.prepare("SELECT primary_subject_id FROM threads WHERE id = 'anchor-t'").get() as { primary_subject_id: string | null };
    expect(row.primary_subject_id).toBe('subj-1');
    h.close();
  });

  it('inserts and retrieves a run', () => {
    const h = createHistory();
    const id = h.insertRun({
      taskText: 'Write hello world',
      modelTier: 'balanced',
      modelId: 'claude-sonnet-4-6',
    });
    expect(id).toHaveLength(36); // UUID format

    const run = h.getRun(id);
    expect(run).toBeDefined();
    expect(run!.task_text).toBe('Write hello world');
    expect(run!.model_tier).toBe('balanced');
    expect(run!.status).toBe('running');
    h.close();
  });

  it('records the provider a run executed on (v35)', () => {
    const h = createHistory();
    const id = h.insertRun({
      taskText: 'hybrid fast call',
      modelTier: 'fast',
      modelId: 'ministral-8b-2512',
      provider: 'mistral',
    });
    expect(h.getRun(id)!.provider).toBe('mistral');
    h.close();
  });

  it('defaults provider to empty string when unset (back-compat)', () => {
    const h = createHistory();
    const id = h.insertRun({ taskText: 'no provider', modelTier: 'balanced', modelId: 'claude-sonnet-4-6' });
    expect(h.getRun(id)!.provider).toBe('');
    h.close();
  });

  it('updates a run', () => {
    const h = createHistory();
    const id = h.insertRun({
      taskText: 'Test task',
      modelTier: 'deep',
      modelId: 'claude-opus-4-6',
    });

    h.updateRun(id, {
      responseText: 'Hello world',
      tokensIn: 100,
      tokensOut: 50,
      tokensCacheRead: 20,
      tokensCacheWrite: 10,
      costUsd: 0.0123,
      toolCallCount: 2,
      durationMs: 1500,
      stopReason: 'end_turn',
      status: 'completed',
    });

    const run = h.getRun(id);
    expect(run!.response_text).toBe('Hello world');
    expect(run!.tokens_in).toBe(100);
    expect(run!.tokens_out).toBe(50);
    expect(run!.cost_usd).toBeCloseTo(0.0123);
    expect(run!.status).toBe('completed');
    expect(run!.duration_ms).toBe(1500);
    h.close();
  });

  it('updateRun stamps the tier and model that served the run, where the run moved to another tier', () => {
    const h = createHistory();
    const id = h.insertRun({ taskText: 'lies den Shop', modelTier: 'fast', modelId: 'claude-haiku-4-5' });
    h.updateRun(id, { status: 'completed' });
    expect(h.getRun(id)).toMatchObject({ model_tier: 'fast', model_id: 'claude-haiku-4-5' });
    h.updateRun(id, { modelTier: 'balanced', modelId: 'claude-sonnet-4-6' });
    expect(h.getRun(id)).toMatchObject({ model_tier: 'balanced', model_id: 'claude-sonnet-4-6' });
    h.close();
  });

  it('A2: updateRun stamps the resolved model_id + tool_call_count at a pipeline_step finalize', () => {
    const h = createHistory();
    // Mirror the runner's pipeline_step lifecycle: only the tier is known at
    // insert (concrete model id empty), then the resolved model + recorded
    // tool-call count are stamped at step end via updateRun.
    const id = h.insertRun({
      taskText: 'step task',
      modelTier: 'balanced',
      modelId: '',
      runType: 'pipeline_step',
    });
    expect(h.getRun(id)!.model_id).toBe('');
    expect(h.getRun(id)!.tool_call_count).toBe(0);

    h.updateRun(id, {
      status: 'completed',
      costUsd: 0.003,
      tokensIn: 6,
      tokensOut: 205,
      durationMs: 80,
      toolCallCount: 3,
      modelId: 'claude-sonnet-4-6',
    });

    const run = h.getRun(id)!;
    expect(run.model_id).toBe('claude-sonnet-4-6');
    expect(run.tool_call_count).toBe(3);
    expect(run.status).toBe('completed');
    h.close();
  });

  it('inserts and retrieves tool calls', () => {
    const h = createHistory();
    const runId = h.insertRun({
      taskText: 'Test',
      modelTier: 'deep',
      modelId: 'claude-opus-4-6',
    });

    h.insertToolCall({
      runId,
      toolName: 'bash',
      inputJson: '{"command":"ls"}',
      outputJson: 'file1.ts\nfile2.ts',
      durationMs: 50,
      sequenceOrder: 0,
    });
    h.insertToolCall({
      runId,
      toolName: 'read_file',
      inputJson: '{"path":"test.ts"}',
      outputJson: 'content',
      durationMs: 10,
      sequenceOrder: 1,
    });

    const calls = h.getRunToolCalls(runId);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.tool_name).toBe('bash');
    expect(calls[1]!.tool_name).toBe('read_file');
    h.close();
  });

  describe('v69: what a row says about its call (PRD 3f-1b-α)', () => {
    const base = (runId: string, toolName: string, sequenceOrder: number) =>
      ({ runId, toolName, inputJson: '{}', outputJson: '', durationMs: 1, sequenceOrder });

    it('writes the outcome, contract, lift and filing, and reads them back through callFactsOf', () => {
      const h = createHistory();
      const runId = h.insertRun({ taskText: 't', modelTier: 'balanced', modelId: 'm' });
      h.insertToolCall({ ...base(runId, 'http_request', 0), isError: false, grantId: 'g-connection',
        contract: { state: 'governing', grantId: 'g-accepted' }, lift: { grantId: 'g-accepted', entry: 'v1' } });
      h.insertToolCall({ ...base(runId, 'mail_send', 1), isError: true, contract: { state: 'withheld', grantId: 'g-accepted' },
        filed: { outcome: 'queued', approvalId: 'ap-1' } });
      h.insertToolCall({ ...base(runId, 'read_file', 2), isError: false, contract: { state: 'none' }, filed: { outcome: 'not-queued' } });
      const [post, mail, read] = h.getRunToolCalls(runId);
      expect(callFactsOf(post!)).toEqual({ recorded: true, status: 'ok', contract: 'governing', contractGrantId: 'g-accepted',
        lift: { grantId: 'g-accepted', entry: 'v1' }, filing: null });
      // The contract's grant and the connection's grant are two columns, never one.
      expect(post!.grant_id).toBe('g-connection');
      expect(post!.contract_grant_id).toBe('g-accepted');
      expect(callFactsOf(mail!)).toEqual({ recorded: true, status: 'error', contract: 'withheld', contractGrantId: 'g-accepted',
        lift: null, filing: { outcome: 'queued', approvalId: 'ap-1' } });
      expect(callFactsOf(read!)).toEqual({ recorded: true, status: 'ok', contract: 'none', contractGrantId: null,
        lift: null, filing: { outcome: 'not-queued', approvalId: null } });
      h.close();
    });

    it('an Art. 17 erasure takes the rows with their facts, and the route\'s reader returns the facts before it', () => {
      const h = createHistory();
      const runId = h.insertRun({ taskText: 't', modelTier: 'balanced', modelId: 'm' });
      h.insertToolCall({ ...base(runId, 'mail_send', 0), isError: false, contract: { state: 'governing', grantId: 'g-1' },
        lift: { grantId: 'g-1', entry: 'v1' }, filed: { outcome: 'queued', approvalId: 'ap-1' } });
      // `getRunToolCalls` is what GET /api/history/runs/:id/tool-calls returns.
      expect(h.getRunToolCalls(runId)[0]).toMatchObject({ is_error: 0, contract_state: 'governing', contract_grant_id: 'g-1',
        lift_grant_id: 'g-1', lift_entry: 'v1', filing: 'queued', approval_id: 'ap-1' });
      h.deleteAllData();
      expect((h.getDb().prepare('SELECT COUNT(*) AS n FROM run_tool_calls').get() as { n: number }).n).toBe(0);
      h.close();
    });

    it('a row written without the facts reads as not recorded, never as ok', () => {
      const h = createHistory();
      const runId = h.insertRun({ taskText: 't', modelTier: 'balanced', modelId: 'm' });
      h.insertToolCall(base(runId, 'http_request', 0));
      const [row] = h.getRunToolCalls(runId);
      expect(row!.is_error).toBeNull();
      expect(callFactsOf(row!)).toEqual({ recorded: false });
      h.close();
    });

    it('holds each enumerated column to its value set, so no free text gets in', () => {
      const h = createHistory();
      const runId = h.insertRun({ taskText: 't', modelTier: 'balanced', modelId: 'm' });
      const db = h.getDb();
      const raw = (column: string, value: unknown) => () =>
        db.prepare(`INSERT INTO run_tool_calls (id, run_id, tool_name, input_json, output_json, duration_ms, sequence_order, ${column}) VALUES (?, ?, 't', '{}', '', 1, 0, ?)`)
          .run(`row-${column}-${String(value)}`, runId, value);
      expect(raw('contract_state', 'the user said it was fine')).toThrow(/CHECK/);
      expect(raw('lift_entry', 'v2')).toThrow(/CHECK/);
      expect(raw('filing', 'sent')).toThrow(/CHECK/);
      expect(raw('is_error', 2)).toThrow(/CHECK/);
      // CONTROL: the values the engine writes, and NULL, all pass.
      for (const [column, value] of [['contract_state', 'withheld'], ['lift_entry', 'v1'], ['filing', 'not-queued'], ['is_error', 1], ['filing', null]] as const) {
        expect(raw(column, value)).not.toThrow();
      }
      h.close();
    });
  });

  it('getFailedToolUseIds names the failed calls of one session, by tool_use id', () => {
    const h = createHistory();
    const run = h.insertRun({ sessionId: 'thread-1', taskText: 't', modelTier: 'balanced', modelId: 'm' });
    h.insertToolCall({ runId: run, toolName: 'api_setup', inputJson: '{}', outputJson: 'Error: x', durationMs: 1, sequenceOrder: 0, toolUseId: 'tu-failed', isError: true });
    h.insertToolCall({ runId: run, toolName: 'api_setup', inputJson: '{}', outputJson: '', durationMs: 1, sequenceOrder: 1, toolUseId: 'tu-done', isError: false });
    // Written before `is_error` was recorded: neither failed nor known to be done.
    h.insertToolCall({ runId: run, toolName: 'bash', inputJson: '{}', outputJson: 'old', durationMs: 1, sequenceOrder: 2, toolUseId: 'tu-unrecorded' });
    // Failed, but without a tool_use id: nothing to attach it to.
    h.insertToolCall({ runId: run, toolName: 'bash', inputJson: '{}', outputJson: 'x', durationMs: 1, sequenceOrder: 3, isError: true });
    // A workflow step's replayed call in the same session is left out, as in getSessionToolCalls.
    const step = h.insertRun({ sessionId: 'thread-1', taskText: 'step', modelTier: 'balanced', modelId: 'm', runType: 'pipeline_step' });
    h.insertToolCall({ runId: step, toolName: 'bash', inputJson: '{}', outputJson: 'x', durationMs: 1, sequenceOrder: 0, toolUseId: 'tu-step', isError: true });
    const other = h.insertRun({ sessionId: 'thread-2', taskText: 't', modelTier: 'balanced', modelId: 'm' });
    h.insertToolCall({ runId: other, toolName: 'bash', inputJson: '{}', outputJson: 'x', durationMs: 1, sequenceOrder: 0, toolUseId: 'tu-other', isError: true });

    expect([...h.getFailedToolUseIds('thread-1')]).toEqual(['tu-failed']);
    expect([...h.getFailedToolUseIds('thread-2')]).toEqual(['tu-other']);
    expect(h.getFailedToolUseIds('nope').size).toBe(0);
    h.close();
  });

  it('getSessionToolCalls gathers tool calls across all runs in a session', () => {
    const h = createHistory();
    // Two runs in the SAME session (one conversation, two turns).
    const runA = h.insertRun({ sessionId: 'thread-1', taskText: 'turn 1', modelTier: 'balanced', modelId: 'm' });
    h.insertToolCall({ runId: runA, toolName: 'http_request', inputJson: '{"url":"a"}', outputJson: 'ok', durationMs: 10, sequenceOrder: 0 });
    h.insertToolCall({ runId: runA, toolName: 'write_file', inputJson: '{"path":"r.pdf"}', outputJson: 'ok', durationMs: 20, sequenceOrder: 1 });

    const runB = h.insertRun({ sessionId: 'thread-1', taskText: 'turn 2', modelTier: 'balanced', modelId: 'm' });
    h.insertToolCall({ runId: runB, toolName: 'capture_process', inputJson: '{}', outputJson: 'ok', durationMs: 5, sequenceOrder: 0 });

    // A run in a DIFFERENT session — must not leak in.
    const runOther = h.insertRun({ sessionId: 'thread-2', taskText: 'other', modelTier: 'balanced', modelId: 'm' });
    h.insertToolCall({ runId: runOther, toolName: 'bash', inputJson: '{}', outputJson: 'ok', durationMs: 1, sequenceOrder: 0 });

    const sessionCalls = h.getSessionToolCalls('thread-1');
    // Run-creation order then sequence_order: runA[0], runA[1], runB[0].
    expect(sessionCalls.map(c => c.tool_name)).toEqual(['http_request', 'write_file', 'capture_process']);
    // Decryption preserved through the join.
    expect(sessionCalls[0]!.input_json).toBe('{"url":"a"}');
    expect(sessionCalls[1]!.output_json).toBe('ok');

    // No regression: single-run scope still returns only that run's calls.
    expect(h.getRunToolCalls(runB).map(c => c.tool_name)).toEqual(['capture_process']);
    expect(h.getRunToolCalls(runA).map(c => c.tool_name)).toEqual(['http_request', 'write_file']);

    // Other session is isolated.
    expect(h.getSessionToolCalls('thread-2').map(c => c.tool_name)).toEqual(['bash']);
    // Unknown session yields nothing.
    expect(h.getSessionToolCalls('nope')).toEqual([]);
    h.close();
  });

  it('getSessionToolCalls keeps a spawned child\'s call at the point it ran, not at the end', () => {
    // `save_workflow` turns this list into the STEPS of a saved pipeline, so an
    // out-of-place call is a wrong pipeline, not a cosmetic sort.
    //
    // Ordering by the run first (`created_at, rowid`) held only while one turn's
    // calls all lived on one run. Once a child books onto its own run — which is
    // always younger than its parent's — every child call sorted after every
    // call the parent made that turn, however early the child actually ran.
    // `sequence_order` cannot repair it: it restarts per run.
    const h = createHistory();
    const parent = h.insertRun({ sessionId: 'thread-1', taskText: 'turn', modelTier: 'balanced', modelId: 'm' });
    h.insertToolCall({ runId: parent, toolName: 'read_file', inputJson: '{}', outputJson: '', durationMs: 1, sequenceOrder: 0 });

    // Mid-turn: the parent spawns a child, which makes a call of its own...
    const child = h.insertRun({ sessionId: 'thread-1', taskText: 'child', modelTier: 'fast', modelId: 'm', runType: 'single', spawnParentId: parent, spawnDepth: 1 });
    h.insertToolCall({ runId: child, toolName: 'http_request', inputJson: '{}', outputJson: '', durationMs: 1, sequenceOrder: 0 });

    // ...and only afterwards does the parent make its next call.
    h.insertToolCall({ runId: parent, toolName: 'write_file', inputJson: '{}', outputJson: '', durationMs: 1, sequenceOrder: 1 });

    expect(h.getSessionToolCalls('thread-1').map(c => c.tool_name))
      .toEqual(['read_file', 'http_request', 'write_file']);
    h.close();
  });

  it('getRunsBySession returns every run for a thread (ALL statuses), chronological + isolated', () => {
    const h = createHistory();
    const r1 = h.insertRun({ sessionId: 'thread-1', taskText: 'turn 1', modelTier: 'balanced', modelId: 'm' });
    h.updateRun(r1, { tokensIn: 100, costUsd: 0.01, status: 'completed' });
    const r2 = h.insertRun({ sessionId: 'thread-1', taskText: 'turn 2', modelTier: 'balanced', modelId: 'm' });
    h.updateRun(r2, { status: 'failed' }); // a FAILED turn must appear — debug needs it
    h.insertRun({ sessionId: 'thread-2', taskText: 'other', modelTier: 'balanced', modelId: 'm' });

    const runs = h.getRunsBySession('thread-1');
    expect(runs.map(r => r.task_text)).toEqual(['turn 1', 'turn 2']);     // chronological
    expect(runs.map(r => r.status)).toEqual(['completed', 'failed']);     // NOT filtered by status
    // Isolated from other threads; unknown session is empty.
    expect(h.getRunsBySession('thread-2').map(r => r.task_text)).toEqual(['other']);
    expect(h.getRunsBySession('nope')).toEqual([]);
    h.close();
  });

  it('Tier 2: round-trips composition_json (plaintext) + error_text (encrypted)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-hist-'));
    tmpDirs.push(dir);
    // An encryption key so error_text exercises the encrypt-at-rest path.
    const h = new RunHistory(join(dir, 'enc.db'), 'a-test-vault-key');
    const r1 = h.insertRun({ sessionId: 'thread-1', taskText: 'turn', modelTier: 'balanced', modelId: 'm' });
    const composition = JSON.stringify({ messageCount: 5, totalBytes: 12345, cacheReadTokens: 9000 });
    h.updateRun(r1, { status: 'completed', compositionJson: composition });
    const r2 = h.insertRun({ sessionId: 'thread-1', taskText: 'boom', modelTier: 'balanced', modelId: 'm' });
    h.updateRun(r2, { status: 'failed', errorText: '{"status":429,"type":"rate_limit_error"}' });

    const [run1, run2] = h.getRunsBySession('thread-1');
    expect(run1!.composition_json).toBe(composition);   // plaintext, verbatim
    expect(run1!.error_text).toBeNull();
    expect(run2!.error_text).toContain('rate_limit_error'); // decrypted back

    // error_text is stored encrypted at rest (raw row is NOT plaintext).
    const raw = new BetterSqlite3(join(dir, 'enc.db'))
      .prepare('SELECT error_text FROM runs WHERE id = ?').get(r2) as { error_text: string };
    expect(raw.error_text.startsWith('enc:')).toBe(true);
    // composition_json is NOT encrypted (counts, no PII) — stored verbatim.
    const rawComp = new BetterSqlite3(join(dir, 'enc.db'))
      .prepare('SELECT composition_json FROM runs WHERE id = ?').get(r1) as { composition_json: string };
    expect(rawComp.composition_json).toBe(composition);
    h.close();
  });

  it('Tier 2: records + retrieves compaction events per session, chronological + isolated', () => {
    const h = createHistory();
    h.insertCompactionEvent({ sessionId: 'thread-1', runId: 'run-a', trigger: 'auto', occupancyBefore: 160000, occupancyAfter: 8000, messagesBefore: 40, messagesAfter: 3, summaryChars: 1200 });
    h.insertCompactionEvent({ sessionId: 'thread-1', trigger: 'manual', occupancyBefore: 150000, occupancyAfter: 9000, messagesBefore: 38, messagesAfter: 4, summaryChars: 900 });
    h.insertCompactionEvent({ sessionId: 'thread-2', trigger: 'auto', occupancyBefore: 100, occupancyAfter: 50, messagesBefore: 2, messagesAfter: 1, summaryChars: 10 });

    const events = h.getCompactionEventsBySession('thread-1');
    expect(events.map(e => e.trigger)).toEqual(['auto', 'manual']);   // chronological
    expect(events[0]!.run_id).toBe('run-a');
    expect(events[1]!.run_id).toBeNull();                              // optional runId
    expect(events[0]!.occupancy_before).toBe(160000);
    expect(h.getCompactionEventsBySession('thread-2')).toHaveLength(1); // isolated
    expect(h.getCompactionEventsBySession('nope')).toEqual([]);
    h.close();
  });

  it('addRunCost adds to a finished run\'s cost, and a running or missing run takes nothing', () => {
    // The follow-up chip call costs after the run's own record was written (`Session.followUpsAfterRun`).
    const h = createHistory();
    const done = h.insertRun({ sessionId: 'thread-1', taskText: 'turn', modelTier: 'balanced', modelId: 'm' });
    h.updateRun(done, { costUsd: 0.01, durationMs: 1, status: 'completed' });
    expect(h.addRunCost(done, 0.002)).toBe(true);
    expect(h.addRunCost(done, 0.003)).toBe(true);
    expect(h.getThreadTotals('thread-1').cost_usd).toBeCloseTo(0.015, 9);

    const running = h.insertRun({ sessionId: 'thread-1', taskText: 'live', modelTier: 'balanced', modelId: 'm' });
    expect(h.addRunCost(running, 1)).toBe(false);
    expect(h.addRunCost('no-such-run', 1)).toBe(false);
    expect(h.addRunCost(done, 0)).toBe(false);
    expect(h.addRunCost(done, Number.NaN)).toBe(false);
    expect(h.addRunCost(done, -1)).toBe(false);
    h.updateRun(running, { costUsd: 0, durationMs: 1, status: 'completed' });
    expect(h.getThreadTotals('thread-1').cost_usd).toBeCloseTo(0.015, 9);
    h.close();
  });

  it('getThreadTotals sums cost + tokens across ALL runs in a session (the per-thread SSOT)', () => {
    const h = createHistory();
    const r1 = h.insertRun({ sessionId: 'thread-1', taskText: 'turn 1', modelTier: 'balanced', modelId: 'm' });
    h.updateRun(r1, { tokensIn: 100, tokensOut: 50, costUsd: 0.01, durationMs: 1000, status: 'completed' });
    const r2 = h.insertRun({ sessionId: 'thread-1', taskText: 'turn 2', modelTier: 'balanced', modelId: 'm' });
    h.updateRun(r2, { tokensIn: 200, tokensOut: 80, costUsd: 0.04, durationMs: 2000, status: 'completed' });
    // A spawned sub-run + a voice run in the same session also count toward the
    // thread's spend (matches the Run History per-thread group total).
    const child = h.insertRun({ sessionId: 'thread-1', taskText: 'sub', modelTier: 'balanced', modelId: 'm', spawnParentId: r2, spawnDepth: 1 });
    h.updateRun(child, { tokensIn: 10, tokensOut: 5, costUsd: 0.005, durationMs: 100, status: 'completed' });
    // A run in a different session must NOT leak in.
    const other = h.insertRun({ sessionId: 'thread-2', taskText: 'other', modelTier: 'balanced', modelId: 'm' });
    h.updateRun(other, { tokensIn: 999, tokensOut: 999, costUsd: 9.99, durationMs: 1, status: 'completed' });

    const totals = h.getThreadTotals('thread-1');
    expect(totals.cost_usd).toBeCloseTo(0.055, 6); // 0.01 + 0.04 + 0.005, NOT just the last turn
    expect(totals.tokens_in).toBe(310);
    expect(totals.tokens_out).toBe(135);
    // Empty / unknown session → zeros, never throws.
    expect(h.getThreadTotals('nope')).toEqual({ cost_usd: 0, tokens_in: 0, tokens_out: 0 });
    h.close();
  });

  it('getCostByDay buckets by the LOCAL day under a tz offset — proves the shift at a day edge', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-hist-'));
    tmpDirs.push(dir);
    const dbPath = join(dir, 'tz.db');
    const h = new RunHistory(dbPath);
    const r = h.insertRun({ sessionId: 's', taskText: 't', modelTier: 'balanced', modelId: 'm' });
    h.updateRun(r, { tokensIn: 1, tokensOut: 1, costUsd: 0.03, durationMs: 1, status: 'completed' });
    h.close();
    // Pin created_at to a fixed UTC time 30 min BEFORE midnight, so a +2h local
    // shift crosses into the next calendar day. The window reaches back past the row
    // from whatever day the test runs — the assertion is purely the BUCKET.
    const raw = new BetterSqlite3(dbPath);
    raw.prepare("UPDATE runs SET created_at = '2026-06-04 23:30:00' WHERE id = ?").run(r);
    raw.close();

    const h2 = new RunHistory(dbPath);
    const days = Math.ceil((Date.now() - Date.parse('2026-06-04T23:30:00Z')) / 86_400_000) + 2;
    const utc = h2.getCostByDay(days, { tzOffsetMin: 0 });
    const local = h2.getCostByDay(days, { tzOffsetMin: -120 }); // Zurich summer = UTC+2
    expect(utc[0]!.day).toBe('2026-06-04');   // UTC bucket
    expect(local[0]!.day).toBe('2026-06-05'); // shifted into the next LOCAL day
    expect(local[0]!.cost_usd).toBeCloseTo(0.03, 6);
    h2.close();
  });

  it('getStats user_turn_runs excludes voice + sub-runs (the headline RC-7 count)', () => {
    // (getRunCounts was removed as dead code — the user-turn headline is served
    // by getCostByDay.user_turns + getStats.user_turn_runs, both covered.)
    const h = createHistory();
    const t = h.insertRun({ sessionId: 's', taskText: 'turn', modelTier: 'balanced', modelId: 'm' });
    h.updateRun(t, { tokensIn: 1, tokensOut: 1, costUsd: 0.01, durationMs: 1, status: 'completed' });
    const voice = h.insertRun({ sessionId: 's', taskText: 'tts', modelTier: 'balanced', modelId: 'voxtral-tts', kind: 'voice_tts' });
    h.updateRun(voice, { tokensIn: 0, tokensOut: 0, costUsd: 0.002, durationMs: 1, status: 'completed' });
    const sub = h.insertRun({ sessionId: 's', taskText: 'sub', modelTier: 'balanced', modelId: 'm', spawnParentId: t, spawnDepth: 1 });
    h.updateRun(sub, { tokensIn: 1, tokensOut: 1, costUsd: 0.005, durationMs: 1, status: 'completed' });
    const stats = h.getStats();
    expect(stats.total_runs).toBe(3);
    expect(stats.user_turn_runs).toBe(1);
    h.close();
  });

  it('returns recent runs', () => {
    const h = createHistory();
    for (let i = 0; i < 5; i++) {
      h.insertRun({
        taskText: `Task ${i}`,
        modelTier: 'deep',
        modelId: 'claude-opus-4-6',
      });
    }

    const runs = h.getRecentRuns(3);
    expect(runs).toHaveLength(3);
    h.close();
  });

  it('searches runs by text', () => {
    const h = createHistory();
    h.insertRun({ taskText: 'Fix the login bug', modelTier: 'deep', modelId: 'claude-opus-4-6' });
    h.insertRun({ taskText: 'Write unit tests', modelTier: 'balanced', modelId: 'claude-sonnet-4-6' });

    const results = h.searchRuns('login');
    expect(results).toHaveLength(1);
    expect(results[0]!.task_text).toContain('login');
    h.close();
  });

  it('computes stats', () => {
    const h = createHistory();
    const id1 = h.insertRun({ taskText: 'Task 1', modelTier: 'deep', modelId: 'claude-opus-4-6' });
    // A Mistral model as a real chat turn — proves cost_by_model is a dynamic
    // GROUP BY model_id (Anthropic AND Mistral AND voice all aggregate), not a
    // fixed roster.
    const id2 = h.insertRun({ taskText: 'Task 2', modelTier: 'balanced', modelId: 'mistral-large-2512' });

    h.updateRun(id1, { tokensIn: 100, tokensOut: 50, costUsd: 0.01, durationMs: 1000, status: 'completed' });
    h.updateRun(id2, { tokensIn: 200, tokensOut: 100, costUsd: 0.02, durationMs: 2000, status: 'completed' });

    // Add a voice run + a spawned sub-run: total_runs counts them, the headline
    // user_turn_runs does not (RC-7 — "N runs" = chat turns).
    const v = h.insertRun({ taskText: 'tts', modelTier: 'balanced', modelId: 'voxtral-tts', kind: 'voice_tts' });
    h.updateRun(v, { tokensIn: 0, tokensOut: 0, costUsd: 0.002, durationMs: 10, status: 'completed' });
    const sub = h.insertRun({ taskText: 'sub', modelTier: 'balanced', modelId: 'm', spawnParentId: id2, spawnDepth: 1 });
    h.updateRun(sub, { tokensIn: 1, tokensOut: 1, costUsd: 0.001, durationMs: 10, status: 'completed' });

    const stats = h.getStats();
    expect(stats.total_runs).toBe(4);       // all rows
    expect(stats.user_turn_runs).toBe(2);   // only the 2 chat turns
    expect(stats.total_tokens_in).toBe(301);
    expect(stats.total_cost_usd).toBeCloseTo(0.033);
    expect(stats.cost_by_model).toHaveLength(4); // opus, mistral-large-2512, voxtral-tts, m
    // Mistral LLM model aggregates exactly like the Anthropic ones.
    expect(stats.cost_by_model.find(m => m.model_id === 'mistral-large-2512')).toBeDefined();
    h.close();
  });

  it('handles prefix-based run lookup', () => {
    const h = createHistory();
    const id = h.insertRun({ taskText: 'Test', modelTier: 'deep', modelId: 'claude-opus-4-6' });
    const prefix = id.slice(0, 8);

    const run = h.getRun(prefix);
    expect(run).toBeDefined();
    expect(run!.id).toBe(id);
    h.close();
  });

  it('inserts and queries spawns', () => {
    const h = createHistory();
    const parentId = h.insertRun({ taskText: 'Parent', modelTier: 'deep', modelId: 'claude-opus-4-6' });
    const childId = h.insertRun({ taskText: 'Child', modelTier: 'balanced', modelId: 'claude-sonnet-4-6', spawnParentId: parentId, spawnDepth: 1 });

    h.insertSpawn({ parentRunId: parentId, childRunId: childId, depth: 1 });

    const tree = h.getSpawnTree(parentId);
    expect(tree).toHaveLength(1);
    expect(tree[0]!.child_run_id).toBe(childId);

    const descendants = h.getRunWithDescendants(parentId);
    expect(descendants).toHaveLength(2);
    h.close();
  });

  it('handles batch parent/child', () => {
    const h = createHistory();
    const parentId = h.insertRun({
      taskText: 'Batch job',
      modelTier: 'deep',
      modelId: 'claude-opus-4-6',
      runType: 'batch_parent',
    });

    h.insertRun({
      taskText: 'Item 1',
      modelTier: 'balanced',
      modelId: 'claude-sonnet-4-6',
      runType: 'batch_item',
      batchParentId: parentId,
    });
    const id2 = h.insertRun({
      taskText: 'Item 2',
      modelTier: 'balanced',
      modelId: 'claude-sonnet-4-6',
      runType: 'batch_item',
      batchParentId: parentId,
    });
    h.updateRun(id2, { status: 'failed' });

    const items = h.getBatchRuns(parentId);
    expect(items).toHaveLength(2);

    const summary = h.getBatchSummary(parentId);
    expect(summary.total).toBe(2);
    expect(summary.failed).toBe(1);
    h.close();
  });

  it('runs migration idempotently', () => {
    const h = createHistory();
    // Second open should not fail
    const dbPath = (h as unknown as { db: { name: string } }).db.name;
    h.close();
    const h2 = new RunHistory(dbPath);
    expect(h2).toBeDefined();
    h2.close();
  });

  it('hashTask produces consistent 16-char hex', () => {
    expect(hashTask('hello')).toHaveLength(16);
    expect(hashTask('hello')).toBe(hashTask('hello'));
    expect(hashTask('hello')).not.toBe(hashTask('world'));
  });

  it('getCostByDay returns daily breakdown', () => {
    const h = createHistory();
    const id = h.insertRun({ taskText: 'Test', modelTier: 'deep', modelId: 'claude-opus-4-6' });
    h.updateRun(id, { costUsd: 0.05, status: 'completed' });

    const days = h.getCostByDay(7);
    expect(days.length).toBeGreaterThanOrEqual(1);
    expect(days[0]!.cost_usd).toBeCloseTo(0.05);
    h.close();
  });

  it('getCostByModel groups correctly', () => {
    const h = createHistory();
    const id1 = h.insertRun({ taskText: 'T1', modelTier: 'deep', modelId: 'claude-opus-4-6' });
    const id2 = h.insertRun({ taskText: 'T2', modelTier: 'balanced', modelId: 'claude-sonnet-4-6' });
    // Terminal status required: getCostByModel excludes in-flight 'running' rows
    // (no finalized cost), matching every other spend aggregate.
    h.updateRun(id1, { costUsd: 0.10, status: 'completed' });
    h.updateRun(id2, { costUsd: 0.02, status: 'completed' });

    const models = h.getCostByModel();
    expect(models.length).toBe(2);
    h.close();
  });

  it('getCostByModel counts failed (terminal, real spend) but excludes running', () => {
    const h = createHistory();
    const done = h.insertRun({ taskText: 'ok', modelTier: 'deep', modelId: 'claude-opus-4-6' });
    const failed = h.insertRun({ taskText: 'boom', modelTier: 'deep', modelId: 'claude-opus-4-6' });
    h.insertRun({ taskText: 'live', modelTier: 'deep', modelId: 'claude-opus-4-6' }); // stays 'running'
    h.updateRun(done, { costUsd: 0.10, status: 'completed' });
    h.updateRun(failed, { costUsd: 0.05, status: 'failed' });

    const models = h.getCostByModel();
    expect(models.length).toBe(1); // one model_id
    expect(models[0]!.cost_usd).toBeCloseTo(0.15); // completed + failed, running excluded
    h.close();
  });

  it('sweepStuckRuns flips orphaned running rows to failed (boot recovery)', () => {
    const h = createHistory();
    const orphan = h.insertRun({ taskText: 'crashed', modelTier: 'deep', modelId: 'claude-opus-4-6' });
    const finished = h.insertRun({ taskText: 'ok', modelTier: 'deep', modelId: 'claude-opus-4-6' });
    h.updateRun(finished, { costUsd: 0.05, status: 'completed' });
    // orphan stays 'running' (crash before finalize)

    const swept = h.sweepStuckRuns();
    expect(swept).toBe(1); // only the orphan
    expect(h.getRun(orphan)!.status).toBe('failed');
    expect(h.getRun(orphan)!.stop_reason).toBe('interrupted');
    expect(h.getRun(finished)!.status).toBe('completed'); // untouched
    expect(h.getRun(finished)!.stop_reason).not.toBe('interrupted');

    // Idempotent: a second sweep finds nothing.
    expect(h.sweepStuckRuns()).toBe(0);
    h.close();
  });

  it('tells whether a run in a session has not ended, through completion, failure, abort and the boot sweep', () => {
    const h = createHistory();
    const run = (sessionId: string): string => h.insertRun({ sessionId, taskText: 't', modelTier: 'balanced', modelId: 'claude-sonnet-4-6' });
    const done = run('th-a');
    expect(h.hasActiveRunInSession('th-a')).toBe(true);
    h.updateRun(done, { status: 'completed' });
    expect(h.hasActiveRunInSession('th-a')).toBe(false);
    const failing = run('th-a');
    expect(h.hasActiveRunInSession('th-a')).toBe(true);
    h.updateRun(failing, { status: 'failed' });
    expect(h.hasActiveRunInSession('th-a')).toBe(false);
    const stopped = run('th-a');
    expect(h.hasActiveRunInSession('th-a')).toBe(true);
    h.updateRun(stopped, { status: 'aborted' });
    expect(h.hasActiveRunInSession('th-a')).toBe(false);
    // A run in another session does not count for this one, nor for the empty session id.
    run('th-b');
    expect(h.hasActiveRunInSession('th-a')).toBe(false);
    expect(h.hasActiveRunInSession('th-b')).toBe(true);
    run('');
    expect(h.hasActiveRunInSession('')).toBe(false);
    // A run a crash cut off ends at the next boot's sweep.
    h.sweepStuckRuns();
    expect(h.hasActiveRunInSession('th-b')).toBe(false);
    h.close();
  });

  it('sweepStuckPipelineRuns flips orphaned running pipeline_runs to interrupted, leaving terminals untouched (2a/B4)', () => {
    const h = createHistory();
    h.insertPipelineRun({ id: 'crash', manifestName: 'wf', status: 'running', manifestJson: '{}' });
    h.insertPipelineRun({ id: 'done', manifestName: 'wf', status: 'completed', manifestJson: '{}', totalCostUsd: 1 });
    h.insertPipelineRun({ id: 'fail', manifestName: 'wf', status: 'failed', manifestJson: '{}' });
    // A saved-workflow TEMPLATE lives in pipeline_runs as status='planned' — it
    // must NEVER be swept (the false-positive class the WHERE clause guards).
    h.insertPipelineRun({ id: 'tmpl', manifestName: 'wf', status: 'planned', manifestJson: '{}' });

    const swept = h.sweepStuckPipelineRuns();
    expect(swept).toBe(1); // only the crashed 'running' row
    expect(h.getPipelineRun('crash')!.status).toBe('interrupted');
    expect(h.getPipelineRun('done')!.status).toBe('completed'); // untouched
    expect(h.getPipelineRun('fail')!.status).toBe('failed'); // untouched
    // getPipelineRun filters out 'planned', so read it back raw to prove the
    // template survived the sweep unchanged.
    const db = (h as unknown as { db: import('better-sqlite3').Database }).db;
    const tmpl = db.prepare("SELECT status FROM pipeline_runs WHERE id = 'tmpl'").get() as { status: string };
    expect(tmpl.status).toBe('planned');

    // Idempotent: 'interrupted' is terminal, a second sweep finds nothing.
    expect(h.sweepStuckPipelineRuns()).toBe(0);
    h.close();
  });

  it('a finalize AFTER the sweep wins — updatePipelineRun is unconditional-by-id (multi-process race)', () => {
    const h = createHistory();
    h.insertPipelineRun({ id: 'racer', manifestName: 'wf', status: 'running', manifestJson: '{}' });
    // A boot sweep in one process marks it interrupted...
    expect(h.sweepStuckPipelineRuns()).toBe(1);
    expect(h.getPipelineRun('racer')!.status).toBe('interrupted');
    // ...but the run was actually still finalizing in another process. The
    // finalize is keyed by id with NO only-if-running guard, so it corrects the
    // swept row back to its real terminal status (finalize must always win).
    h.updatePipelineRun('racer', { status: 'completed', totalCostUsd: 2 });
    expect(h.getPipelineRun('racer')!.status).toBe('completed');
    h.close();
  });

  it('the sweep backfills an interrupted run\'s totals from its step rows, and the cost aggregate then counts it', () => {
    const h = createHistory();
    h.insertPipelineRun({ id: 'done', manifestName: 'wfX', status: 'completed', manifestJson: '{}', totalCostUsd: 1, stepCount: 1 });
    // A crashed run: still 'running' with 0-default totals (its finalize never
    // ran), but its as-completed step rows carry the REAL spend of the steps that
    // finished before the crash.
    h.insertPipelineRun({ id: 'crash', manifestName: 'wfX', status: 'running', manifestJson: '{}' });
    h.insertPipelineStepResult({ pipelineRunId: 'crash', stepId: 's1', status: 'completed', costUsd: 0.3, tokensIn: 10, tokensOut: 20, durationMs: 5 });
    h.insertPipelineStepResult({ pipelineRunId: 'crash', stepId: 's2', status: 'completed', costUsd: 0.2, tokensIn: 10, tokensOut: 20, durationMs: 5 });

    expect(h.sweepStuckPipelineRuns()).toBe(1);
    const crashed = h.getPipelineRun('crash')!;
    expect(crashed.status).toBe('interrupted');
    expect(crashed.step_count).toBe(2); // backfilled — not the misleading 0
    expect(crashed.total_cost_usd).toBeCloseTo(0.5); // its REAL partial spend
    expect(crashed.total_tokens_in).toBe(20);

    // Its totals are now real, so it is a truthful sample and IS counted.
    const wf = h.getPipelineCostStats(30).find(s => s.manifest_name === 'wfX');
    expect(wf?.run_count).toBe(2);
    h.close();
  });

  it('a gate-rejected run IS counted in the cost aggregate — its steps ran and cost money', () => {
    const h = createHistory();
    h.insertPipelineRun({ id: 'ok', manifestName: 'wfY', status: 'completed', manifestJson: '{}', totalCostUsd: 1, stepCount: 1 });
    // 'rejected' is a TERMINAL status whose finalize recorded real totals (the
    // gate rejects AFTER the steps ran). An allowlist of completed/failed silently
    // dropped this run's real spend from the aggregate — the regression this guards.
    h.insertPipelineRun({ id: 'gated', manifestName: 'wfY', status: 'rejected', manifestJson: '{}', totalCostUsd: 0.42, stepCount: 3 });

    const wf = h.getPipelineCostStats(30).find(s => s.manifest_name === 'wfY');
    expect(wf?.run_count).toBe(2);
    expect(wf?.total_cost_usd).toBeCloseTo(1.42); // the rejected run's spend is not lost
    h.close();
  });

  it('an in-flight run (0-placeholder totals) is still excluded from the cost aggregate', () => {
    const h = createHistory();
    h.insertPipelineRun({ id: 'done', manifestName: 'wfZ', status: 'completed', manifestJson: '{}', totalCostUsd: 2, stepCount: 1 });
    h.insertPipelineRun({ id: 'live', manifestName: 'wfZ', status: 'running', manifestJson: '{}' });
    const wf = h.getPipelineCostStats(30).find(s => s.manifest_name === 'wfZ');
    expect(wf?.run_count).toBe(1); // the in-flight row has no real totals yet
    expect(wf?.avg_cost_usd).toBe(2); // not diluted to 1
    h.close();
  });

  // === v4 Pre-approval audit ===

  it('keeps the v4 pre-approval tables, which nothing writes any more', () => {
    const h = createHistory();
    const db = (h as unknown as { db: { prepare(sql: string): { all(): Array<{ name: string }> } } }).db;
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pre_approval_%' ORDER BY name").all().map(r => r.name);
    expect(names).toEqual(['pre_approval_events', 'pre_approval_sets']);
    h.close();
  });

  // === v6 Advisor queries ===

  describe('Advisor queries', () => {
    it('getRepeatTasks groups by hash and respects minCount', () => {
      const h = createHistory();
      for (let i = 0; i < 5; i++) {
        const id = h.insertRun({
          taskText: 'Same task',
          modelTier: 'deep',
          modelId: 'claude-opus-4-6',
          contextId: '/test',
        });
        h.updateRun(id, { status: 'completed' });
      }
      h.insertRun({
        taskText: 'Different task',
        modelTier: 'deep',
        modelId: 'claude-opus-4-6',
        contextId: '/test',
      });

      const repeats = h.getRepeatTasks('/test', 3, 7);
      expect(repeats).toHaveLength(1);
      expect(repeats[0]!.task_text).toBe('Same task');
      expect(repeats[0]!.run_count).toBe(5);
      h.close();
    });

    it('getRepeatTasks scopes to context id', () => {
      const h = createHistory();
      for (let i = 0; i < 5; i++) {
        h.insertRun({ taskText: 'Task', modelTier: 'deep', modelId: 'claude-opus-4-6', contextId: '/other' });
      }
      const repeats = h.getRepeatTasks('/test', 3, 7);
      expect(repeats).toHaveLength(0);
      h.close();
    });

    it('getFailurePatterns groups by model and error prefix', () => {
      const h = createHistory();
      for (let i = 0; i < 3; i++) {
        const id = h.insertRun({ taskText: `Fail ${i}`, modelTier: 'deep', modelId: 'claude-opus-4-6', contextId: '/test' });
        h.updateRun(id, { status: 'failed', responseText: 'Rate limit exceeded' });
      }
      const failures = h.getFailurePatterns('/test', 7);
      expect(failures).toHaveLength(1);
      expect(failures[0]!.fail_count).toBe(3);
      expect(failures[0]!.model_id).toBe('claude-opus-4-6');
      h.close();
    });

    it('getFailurePatterns returns empty for no failures', () => {
      const h = createHistory();
      const id = h.insertRun({ taskText: 'OK', modelTier: 'deep', modelId: 'claude-opus-4-6', contextId: '/test' });
      h.updateRun(id, { status: 'completed' });
      const failures = h.getFailurePatterns('/test', 7);
      expect(failures).toHaveLength(0);
      h.close();
    });

    it('getCacheEfficiency aggregates correctly', () => {
      const h = createHistory();
      for (let i = 0; i < 3; i++) {
        const id = h.insertRun({ taskText: `C${i}`, modelTier: 'deep', modelId: 'claude-opus-4-6', contextId: '/test' });
        h.updateRun(id, { tokensIn: 1000, tokensCacheRead: 200, tokensCacheWrite: 50 });
      }
      const cache = h.getCacheEfficiency('/test', 7);
      expect(cache).toBeDefined();
      expect(cache!.total_input).toBe(3000);
      expect(cache!.total_cache_read).toBe(600);
      expect(cache!.total_cache_write).toBe(150);
      expect(cache!.run_count).toBe(3);
      h.close();
    });

    it('getCacheEfficiency returns undefined for empty project', () => {
      const h = createHistory();
      const cache = h.getCacheEfficiency('/empty', 7);
      expect(cache).toBeUndefined();
      h.close();
    });

    it('getModelEfficiency returns per-model averages', () => {
      const h = createHistory();
      for (let i = 0; i < 2; i++) {
        const id = h.insertRun({ taskText: `O${i}`, modelTier: 'deep', modelId: 'claude-opus-4-6', contextId: '/test' });
        h.updateRun(id, { tokensOut: 1000, toolCallCount: 5, costUsd: 0.10, durationMs: 5000, status: 'completed' });
      }
      const id3 = h.insertRun({ taskText: 'S1', modelTier: 'balanced', modelId: 'claude-sonnet-4-6', contextId: '/test' });
      h.updateRun(id3, { tokensOut: 200, toolCallCount: 2, costUsd: 0.01, durationMs: 2000, status: 'completed' });

      const models = h.getModelEfficiency('/test', 7);
      expect(models.length).toBe(2);
      const opus = models.find(m => m.model_id.includes('opus'));
      expect(opus).toBeDefined();
      expect(opus!.avg_tokens_out).toBe(1000);
      expect(opus!.run_count).toBe(2);
      h.close();
    });

    it('v6 migration is idempotent', () => {
      const h = createHistory();
      const dbPath = (h as unknown as { db: { name: string } }).db.name;
      h.close();
      // Re-open should not fail
      const h2 = new RunHistory(dbPath);
      expect(h2).toBeDefined();
      h2.close();
    });
  });

  // === v7 Pipeline runs & step results ===

  describe('Pipeline runs (v7)', () => {
    it('insertPipelineRun creates a record', () => {
      const h = createHistory();
      h.insertPipelineRun({
        id: 'pipe-001',
        manifestName: 'test-pipeline',
        status: 'completed',
        manifestJson: '{"name":"test"}',
        totalDurationMs: 5000,
        totalCostUsd: 0.05,
        totalTokensIn: 1000,
        totalTokensOut: 500,
        stepCount: 3,
      });
      const run = h.getPipelineRun('pipe-001');
      expect(run).toBeDefined();
      expect(run!.id).toBe('pipe-001');
      expect(run!.manifest_name).toBe('test-pipeline');
      expect(run!.status).toBe('completed');
      expect(run!.total_duration_ms).toBe(5000);
      expect(run!.total_cost_usd).toBeCloseTo(0.05);
      expect(run!.total_tokens_in).toBe(1000);
      expect(run!.total_tokens_out).toBe(500);
      expect(run!.step_count).toBe(3);
      expect(run!.manifest_json).toBe('{"name":"test"}');
      h.close();
    });

    it('getRecentPipelineRuns returns records', () => {
      const h = createHistory();
      for (let i = 0; i < 5; i++) {
        h.insertPipelineRun({
          id: `pipe-${i}`,
          manifestName: `pipeline-${i}`,
          status: 'completed',
          manifestJson: '{}',
          stepCount: i + 1,
        });
      }
      const runs = h.getRecentPipelineRuns(3);
      expect(runs).toHaveLength(3);
      // Most recent first
      expect(runs[0]!.manifest_name).toBe('pipeline-4');
      h.close();
    });

    // PRD-HN-LAUNCH-HARDENING T2-W2 — saved workflows (planned templates)
    // share the `pipeline_runs` table with actual runs under `status='planned'`
    // and must NOT surface in the Workflows run-history tab.
    it('getRecentPipelineRuns excludes status=planned rows (templates / plans)', () => {
      const h = createHistory();
      // Two saved-workflow templates living in pipeline_runs as planned rows.
      h.insertPlannedPipeline({
        id: 'tpl-a', name: 'Saved A', goal: 'g',
        steps: [{ id: 's', task: 't' }],
        reasoning: 'r', estimatedCost: 0.01,
        createdAt: new Date().toISOString(),
      } as Parameters<typeof h.insertPlannedPipeline>[0], null);
      h.insertPlannedPipeline({
        id: 'tpl-b', name: 'Saved B', goal: 'g',
        steps: [{ id: 's', task: 't' }],
        reasoning: 'r', estimatedCost: 0.01,
        createdAt: new Date().toISOString(),
      } as Parameters<typeof h.insertPlannedPipeline>[0], null);
      // Two genuine executions.
      h.insertPipelineRun({
        id: 'run-1', manifestName: 'real-run-1', status: 'completed', manifestJson: '{}',
      });
      h.insertPipelineRun({
        id: 'run-2', manifestName: 'real-run-2', status: 'failed', manifestJson: '{}',
      });

      const recent = h.getRecentPipelineRuns(10);
      expect(recent).toHaveLength(2);
      expect(recent.every((r) => r.status !== 'planned')).toBe(true);
      expect(recent.map((r) => r.id).sort()).toEqual(['run-1', 'run-2']);
      h.close();
    });

    it('getPipelineRun retrieves by full ID', () => {
      const h = createHistory();
      h.insertPipelineRun({
        id: 'pipe-full-id',
        manifestName: 'my-pipe',
        status: 'running',
        manifestJson: '{}',
      });
      const run = h.getPipelineRun('pipe-full-id');
      expect(run).toBeDefined();
      expect(run!.id).toBe('pipe-full-id');
      h.close();
    });

    it('getPipelineRun retrieves by prefix', () => {
      const h = createHistory();
      h.insertPipelineRun({
        id: 'pipe-prefix-test-1234',
        manifestName: 'prefix-pipe',
        status: 'completed',
        manifestJson: '{}',
      });
      const run = h.getPipelineRun('pipe-prefix');
      expect(run).toBeDefined();
      expect(run!.id).toBe('pipe-prefix-test-1234');
      h.close();
    });

    it('insertPipelineStepResult creates step records', () => {
      const h = createHistory();
      h.insertPipelineRun({
        id: 'pipe-steps',
        manifestName: 'step-pipe',
        status: 'completed',
        manifestJson: '{}',
      });
      h.insertPipelineStepResult({
        pipelineRunId: 'pipe-steps',
        stepId: 'step-a',
        status: 'completed',
        result: 'output-a',
        durationMs: 1000,
        tokensIn: 200,
        tokensOut: 100,
        costUsd: 0.01,
      });
      const results = h.getPipelineStepResults('pipe-steps');
      expect(results).toHaveLength(1);
      expect(results[0]!.step_id).toBe('step-a');
      expect(results[0]!.status).toBe('completed');
      expect(results[0]!.result).toBe('output-a');
      expect(results[0]!.duration_ms).toBe(1000);
      expect(results[0]!.tokens_in).toBe(200);
      expect(results[0]!.tokens_out).toBe(100);
      expect(results[0]!.cost_usd).toBeCloseTo(0.01);
      h.close();
    });

    it('getPipelineStepResults returns step records for a pipeline', () => {
      const h = createHistory();
      h.insertPipelineRun({
        id: 'pipe-multi',
        manifestName: 'multi-pipe',
        status: 'completed',
        manifestJson: '{}',
      });
      h.insertPipelineStepResult({
        pipelineRunId: 'pipe-multi',
        stepId: 'step-1',
        status: 'completed',
        result: 'r1',
      });
      h.insertPipelineStepResult({
        pipelineRunId: 'pipe-multi',
        stepId: 'step-2',
        status: 'failed',
        error: 'timeout',
      });
      h.insertPipelineStepResult({
        pipelineRunId: 'pipe-multi',
        stepId: 'step-3',
        status: 'completed',
        result: 'r3',
      });

      const results = h.getPipelineStepResults('pipe-multi');
      expect(results).toHaveLength(3);
      expect(results[0]!.step_id).toBe('step-1');
      expect(results[1]!.step_id).toBe('step-2');
      expect(results[1]!.error).toBe('timeout');
      expect(results[2]!.step_id).toBe('step-3');
      h.close();
    });

    it('updatePipelineRun updates status and duration', () => {
      const h = createHistory();
      h.insertPipelineRun({
        id: 'pipe-update',
        manifestName: 'update-pipe',
        status: 'running',
        manifestJson: '{}',
      });
      h.updatePipelineRun('pipe-update', {
        status: 'completed',
        totalDurationMs: 12000,
        totalCostUsd: 0.15,
      });
      const run = h.getPipelineRun('pipe-update');
      expect(run).toBeDefined();
      expect(run!.status).toBe('completed');
      expect(run!.total_duration_ms).toBe(12000);
      expect(run!.total_cost_usd).toBeCloseTo(0.15);
      expect(run!.completed_at).toBeDefined();
      h.close();
    });

    it('empty pipeline runs returns empty array', () => {
      const h = createHistory();
      const runs = h.getRecentPipelineRuns();
      expect(runs).toHaveLength(0);
      const steps = h.getPipelineStepResults('nonexistent');
      expect(steps).toHaveLength(0);
      h.close();
    });
  });

  // === Saved Workflows library (PRD-WORKFLOW-UX D13) ===

  describe('Planned pipelines library (D13)', () => {
    // insertPlannedPipeline serializes the whole object into manifest_json,
    // so anything extra (template flag) round-trips inside it.
    function insertPlanned(
      h: ReturnType<typeof createHistory>,
      id: string,
      name: string,
      extra: Record<string, unknown> = {},
    ): void {
      h.insertPlannedPipeline({
        id, name, goal: `goal-${name}`,
        steps: [{ id: 'step-1', task: 'do' }],
        reasoning: 'r', estimatedCost: 0.01,
        createdAt: new Date().toISOString(),
        ...extra,
      } as Parameters<typeof h.insertPlannedPipeline>[0], null);
    }

    it('getPlannedPipelines returns only status=planned rows, newest first', () => {
      const h = createHistory();
      insertPlanned(h, 'plan-a', 'first');
      insertPlanned(h, 'plan-b', 'second');
      // A non-planned run must not surface here.
      h.insertPipelineRun({ id: 'exec-1', manifestName: 'executed', status: 'completed', manifestJson: '{}' });
      const list = h.getPlannedPipelines(10);
      expect(list).toHaveLength(2);
      expect(list.map((r) => r.id).sort()).toEqual(['plan-a', 'plan-b']);
      expect(list.every((r) => typeof r.manifest_json === 'string')).toBe(true);
      h.close();
    });

    it('getPlannedPipelines respects the limit', () => {
      const h = createHistory();
      for (let i = 0; i < 5; i++) insertPlanned(h, `plan-${i}`, `wf-${i}`);
      expect(h.getPlannedPipelines(3)).toHaveLength(3);
      h.close();
    });

    // Slice B: the save chokepoint runs the fail-closed contract validator.
    const govStep = {
      id: 's1', task: 'replay', tool: 'http_request',
      input_template: { url: 'https://api.acme.test/v1/{{params.customer}}' },
    };
    const contract = (paramConstraints: Record<string, unknown>) => ({
      version: 1, grantedTools: ['http_request'], httpMethods: ['POST'],
      hostPatterns: ['api.acme.test'], pathPatterns: ['/v1/*'], paramConstraints,
    });

    it('rejects a contract-governed workflow that leaves a re-targetable param unconstrained', () => {
      const h = createHistory();
      expect(() => insertPlanned(h, 'plan-bad', 'bad', {
        steps: [govStep], capabilityContract: contract({}),
      })).toThrow(/customer/);
      h.close();
    });

    it('accepts a contract-governed workflow when every referenced param is constrained', () => {
      const h = createHistory();
      expect(() => insertPlanned(h, 'plan-ok', 'ok', {
        steps: [govStep], capabilityContract: contract({ customer: { regex: '^[a-z0-9-]+$' } }),
      })).not.toThrow();
      // And the contract actually round-trips into the stored blob — so it reaches
      // isDangerous at run time (guards a fail-open-on-persist regression).
      const [row] = h.getPlannedPipelines(10);
      const parsed = JSON.parse(row!.manifest_json) as { capabilityContract?: { version?: number } };
      expect(parsed.capabilityContract?.version).toBe(1);
      h.close();
    });

    it('getPlannedPipelines manifest_json carries the template flag', () => {
      const h = createHistory();
      insertPlanned(h, 'plan-tpl', 'tpl', { template: true });
      const [row] = h.getPlannedPipelines(10);
      const parsed = JSON.parse(row!.manifest_json) as { template?: boolean };
      expect(parsed.template).toBe(true);
      h.close();
    });

    it('Move 1: a natively-written blob carries the stamped content schema_version', () => {
      // The write-side half of content versioning — insertPlannedPipeline stamps
      // it on every native write. Guards against a silent drop of the stamp (which
      // the migration, repairing only OLD rows, would never surface).
      const h = createHistory();
      insertPlanned(h, 'plan-ver', 'ver');
      const [row] = h.getPlannedPipelines(10);
      const parsed = JSON.parse(row!.manifest_json) as { schema_version?: number };
      expect(parsed.schema_version).toBe(CURRENT_PIPELINE_SCHEMA_VERSION);
      h.close();
    });

    it('Move 1: migrateWorkflowContentSchema is a no-op when the engine.db workflow store is inert', () => {
      const dir = mkdtempSync(join(tmpdir(), 'lynox-hist-noverb-'));
      tmpDirs.push(dir);
      const h = new RunHistory(join(dir, 'test.db')); // no setVerbGraph → store inert
      expect(h.migrateWorkflowContentSchema()).toEqual({ scanned: 0, migrated: 0 });
      h.close();
    });

    it('Slice B2: setWorkflowConfirmedAt stamps the first-run-confirm onto the blob', () => {
      const h = createHistory();
      insertPlanned(h, 'plan-confirm', 'wf', { template: true });
      // Not yet confirmed.
      let parsed = JSON.parse(h.getPlannedPipelines(10)[0]!.manifest_json) as { confirmedAt?: string };
      expect(parsed.confirmedAt).toBeUndefined();
      // Stamp it; only a planned row should match.
      expect(h.setWorkflowConfirmedAt('plan-confirm', '2026-06-24T08:00:00.000Z')).toBe(true);
      parsed = JSON.parse(h.getPlannedPipelines(10)[0]!.manifest_json) as { confirmedAt?: string };
      expect(parsed.confirmedAt).toBe('2026-06-24T08:00:00.000Z');
      expect(h.setWorkflowConfirmedAt('does-not-exist', '2026-06-24T08:00:00.000Z')).toBe(false);
      h.close();
    });

    it('renamePlannedPipeline updates manifest_name AND manifest_json name', () => {
      const h = createHistory();
      insertPlanned(h, 'plan-rn', 'old name');
      expect(h.renamePlannedPipeline('plan-rn', 'new name', null)).toBe(true);
      const [row] = h.getPlannedPipelines(10);
      expect(row!.manifest_name).toBe('new name');
      // The name also lives inside manifest_json — the library list and
      // getPipeline's SQLite fallback prefer it, so the rename must propagate
      // there too, else it is a visible no-op.
      expect((JSON.parse(row!.manifest_json) as { name: string }).name).toBe('new name');
      h.close();
    });

    it('renamePlannedPipeline returns false for an unknown id', () => {
      const h = createHistory();
      expect(h.renamePlannedPipeline('nope', 'x', null)).toBe(false);
      h.close();
    });

    it('renamePlannedPipeline does not rename a non-planned run', () => {
      const h = createHistory();
      h.insertPipelineRun({ id: 'exec-2', manifestName: 'done', status: 'completed', manifestJson: '{}' });
      expect(h.renamePlannedPipeline('exec-2', 'hacked', null)).toBe(false);
      h.close();
    });

    it('deletePlannedPipeline removes the row and returns true', () => {
      const h = createHistory();
      insertPlanned(h, 'plan-del', 'doomed');
      expect(h.deletePlannedPipeline('plan-del')).toBe(true);
      expect(h.getPlannedPipelines(10)).toHaveLength(0);
      h.close();
    });

    it('deletePlannedPipeline returns false for an unknown id', () => {
      const h = createHistory();
      expect(h.deletePlannedPipeline('ghost')).toBe(false);
      h.close();
    });

    it('deletePlannedPipeline does not delete a non-planned run', () => {
      const h = createHistory();
      h.insertPipelineRun({ id: 'exec-3', manifestName: 'done', status: 'completed', manifestJson: '{}' });
      expect(h.deletePlannedPipeline('exec-3')).toBe(false);
      expect(h.getPipelineRun('exec-3')).toBeDefined();
      h.close();
    });
  });

  // === v8 Scope registry & embedding scope fields ===

  describe('Scope registry (v8)', () => {
    it('v8 migration creates scopes table with global seed', () => {
      const h = createHistory();
      const global = h.getScope('global');
      expect(global).toBeDefined();
      expect(global!.type).toBe('global');
      expect(global!.name).toBe('Global');
      h.close();
    });

    it('insertScope creates a scope', () => {
      const h = createHistory();
      h.insertScope('proj-abc', 'context', 'My Project');
      const scope = h.getScope('proj-abc');
      expect(scope).toBeDefined();
      expect(scope!.type).toBe('context');
      expect(scope!.name).toBe('My Project');
      h.close();
    });

    it('insertScope is idempotent (INSERT OR IGNORE)', () => {
      const h = createHistory();
      h.insertScope('user-alex', 'user', 'Alex');
      h.insertScope('user-alex', 'user', 'Alex Updated'); // Should not fail
      const scope = h.getScope('user-alex');
      expect(scope!.name).toBe('Alex'); // First insert wins
      h.close();
    });

    it('listScopes returns all scopes', () => {
      const h = createHistory();
      h.insertScope('proj-1', 'context', 'P1');
      h.insertScope('user-1', 'user', 'U1');
      const all = h.listScopes();
      expect(all.length).toBeGreaterThanOrEqual(3); // global + proj + user
      h.close();
    });

    it('listScopes filters by type', () => {
      const h = createHistory();
      h.insertScope('proj-t', 'context', 'P');
      h.insertScope('user-t', 'user', 'U');
      const contexts = h.listScopes('context');
      expect(contexts.every(s => s.type === 'context')).toBe(true);
      h.close();
    });

    it('deleteScope removes a scope', () => {
      const h = createHistory();
      h.insertScope('del-scope', 'user', 'ToDelete');
      const deleted = h.deleteScope('del-scope');
      expect(deleted).toBe(true);
      expect(h.getScope('del-scope')).toBeUndefined();
      h.close();
    });

    it('deleteScope returns false for non-existent scope', () => {
      const h = createHistory();
      const deleted = h.deleteScope('nonexistent');
      expect(deleted).toBe(false);
      h.close();
    });
  });

  describe('v8 migration preserves scopes', () => {
    it('v8 migration is idempotent', () => {
      const h = createHistory();
      const dbPath = (h as unknown as { db: { name: string } }).db.name;
      h.close();
      const h2 = new RunHistory(dbPath);
      expect(h2).toBeDefined();
      // Global scope should still exist
      expect(h2.getScope('global')).toBeDefined();
      h2.close();
    });
  });

  // === v16 Simplified scopes (global + context + user) ===

  describe('Simplified scopes (v16)', () => {
    it('v16 migration allows context scope type', () => {
      const h = createHistory();
      h.insertScope('ctx-acme', 'context', 'Acme Context');
      const scope = h.getScope('ctx-acme');
      expect(scope).toBeDefined();
      expect(scope!.type).toBe('context');
      expect(scope!.name).toBe('Acme Context');
      h.close();
    });

    it('v16 migration allows user scope type', () => {
      const h = createHistory();
      h.insertScope('user-1', 'user', 'User One');
      const scope = h.getScope('user-1');
      expect(scope).toBeDefined();
      expect(scope!.type).toBe('user');
      h.close();
    });

    it('v16 migration preserves existing scopes', () => {
      const h = createHistory();
      // Global should already exist from v8 seed
      expect(h.getScope('global')).toBeDefined();
      // Create a context scope
      h.insertScope('ctx-123', 'context', 'Test');
      expect(h.getScope('ctx-123')).toBeDefined();
      h.close();
    });

    it('v16 migration is idempotent', () => {
      const h = createHistory();
      const dbPath = (h as unknown as { db: { name: string } }).db.name;
      h.close();
      const h2 = new RunHistory(dbPath);
      expect(h2).toBeDefined();
      expect(h2.getScope('global')).toBeDefined();
      // Can insert context/user types
      h2.insertScope('ctx-test', 'context', 'Test Context');
      expect(h2.getScope('ctx-test')).toBeDefined();
      h2.close();
    });

    it('insertScope with parent_id sets hierarchy', () => {
      const h = createHistory();
      h.insertScope('ctx-a', 'context', 'Context A');
      h.insertScope('user-b', 'user', 'User B', 'ctx-a');
      const scope = h.getScope('user-b');
      expect(scope).toBeDefined();
      expect(scope!.parent_id).toBe('ctx-a');
      h.close();
    });

    it('deleteScope blocks when child scopes reference it', () => {
      const h = createHistory();
      h.insertScope('ctx-parent', 'context', 'Parent Context');
      h.insertScope('user-child', 'user', 'Child User', 'ctx-parent');
      const deleted = h.deleteScope('ctx-parent');
      expect(deleted).toBe(false);
      // Parent still exists
      expect(h.getScope('ctx-parent')).toBeDefined();
      h.close();
    });

    it('deleteScope succeeds when no children or embeddings', () => {
      const h = createHistory();
      h.insertScope('ctx-lonely', 'context', 'Lonely Context');
      const deleted = h.deleteScope('ctx-lonely');
      expect(deleted).toBe(true);
      expect(h.getScope('ctx-lonely')).toBeUndefined();
      h.close();
    });

    it('getScopeChildren returns direct children', () => {
      const h = createHistory();
      h.insertScope('ctx-root', 'context', 'Root');
      h.insertScope('user-a', 'user', 'User A', 'ctx-root');
      h.insertScope('user-b', 'user', 'User B', 'ctx-root');
      h.insertScope('ctx-x', 'context', 'Context X', 'user-a');
      const children = h.getScopeChildren('ctx-root');
      expect(children).toHaveLength(2);
      expect(children.map(c => c.id).sort()).toEqual(['user-a', 'user-b']);
      h.close();
    });

    it('getScopeChildren returns empty for leaf scope', () => {
      const h = createHistory();
      h.insertScope('leaf', 'user', 'Leaf');
      const children = h.getScopeChildren('leaf');
      expect(children).toHaveLength(0);
      h.close();
    });

    it('getScopeTree returns recursive hierarchy', () => {
      const h = createHistory();
      h.insertScope('ctx-top', 'context', 'Top');
      h.insertScope('user-mid', 'user', 'Mid', 'ctx-top');
      h.insertScope('ctx-leaf', 'context', 'Leaf', 'user-mid');
      const tree = h.getScopeTree('ctx-top');
      expect(tree).toHaveLength(3);
      expect(tree[0]!.id).toBe('ctx-top');
      expect(tree[0]!.depth).toBe(0);
      expect(tree[1]!.id).toBe('user-mid');
      expect(tree[1]!.depth).toBe(1);
      expect(tree[2]!.id).toBe('ctx-leaf');
      expect(tree[2]!.depth).toBe(2);
      h.close();
    });

    it('getScopeTree returns single node for leaf', () => {
      const h = createHistory();
      h.insertScope('single', 'user', 'Single');
      const tree = h.getScopeTree('single');
      expect(tree).toHaveLength(1);
      expect(tree[0]!.depth).toBe(0);
      h.close();
    });
  });

  // === v10 Advisor suggestion persistence ===

  describe('Advisor suggestions (v10)', () => {
    it('v10 migration is idempotent', () => {
      const h = createHistory();
      const dbPath = (h as unknown as { db: { name: string } }).db.name;
      h.close();
      const h2 = new RunHistory(dbPath);
      expect(h2).toBeDefined();
      h2.close();
    });

    it('getToolStats aggregates tool call data', () => {
      const h = createHistory();
      const runId = h.insertRun({ taskText: 'test', modelTier: 'deep', modelId: 'claude-opus-4-6', contextId: '/test/project' });
      h.insertToolCall({ runId, toolName: 'bash', inputJson: '{}', outputJson: 'error', durationMs: 100, sequenceOrder: 0 });
      h.insertToolCall({ runId, toolName: 'bash', inputJson: '{}', outputJson: '', durationMs: 200, sequenceOrder: 1 });
      h.insertToolCall({ runId, toolName: 'read_file', inputJson: '{}', outputJson: '', durationMs: 50, sequenceOrder: 2 });
      const stats = h.getToolStats('/test/project', 7);
      expect(stats.length).toBe(2);
      const bashStats = stats.find(s => s.tool_name === 'bash');
      expect(bashStats).toBeDefined();
      expect(bashStats!.call_count).toBe(2);
      expect(bashStats!.error_count).toBe(1);
      h.close();
    });

    it('getPipelineStepStats aggregates step data', () => {
      const h = createHistory();
      h.insertPipelineRun({ id: 'pr-1', manifestName: 'ci', status: 'completed', manifestJson: '{}' });
      h.insertPipelineStepResult({ pipelineRunId: 'pr-1', stepId: 'lint', status: 'completed', durationMs: 500 });
      h.insertPipelineStepResult({ pipelineRunId: 'pr-1', stepId: 'test', status: 'failed', durationMs: 1000 });
      const stats = h.getPipelineStepStats(7);
      expect(stats.length).toBe(2);
      const testStep = stats.find(s => s.step_id === 'test');
      expect(testStep).toBeDefined();
      expect(testStep!.fail_count).toBe(1);
      h.close();
    });

    // Register 1118: a workflow run's name and step ids are written by the chat that started it.
    it('leaves out the runs started from the chats it is given, and only those, in both stats', () => {
      const h = createHistory();
      h.insertPipelineRun({ id: 'from-shop', manifestName: 'Refund Jane Roe', status: 'completed', manifestJson: '{}', originThreadId: 'shop' });
      h.insertPipelineStepResult({ pipelineRunId: 'from-shop', stepId: 'mail-jane', status: 'completed', durationMs: 5 });
      h.insertPipelineRun({ id: 'from-notes', manifestName: 'Weekly notes', status: 'completed', manifestJson: '{}', originThreadId: 'notes' });
      h.insertPipelineStepResult({ pipelineRunId: 'from-notes', stepId: 'collect', status: 'completed', durationMs: 5 });
      h.insertPipelineRun({ id: 'from-api', manifestName: 'Nightly', status: 'completed', manifestJson: '{}' });
      h.insertPipelineStepResult({ pipelineRunId: 'from-api', stepId: 'sync', status: 'completed', durationMs: 5 });

      expect(h.getPipelineOriginChats().sort()).toEqual(['notes', 'shop']);
      const steps = (hidden?: string[]): string[] => h.getPipelineStepStats(7, hidden).map((s) => `${s.manifest_name}/${s.step_id}`).sort();
      const costs = (hidden?: string[]): string[] => h.getPipelineCostStats(7, hidden).map((s) => s.manifest_name).sort();
      expect(steps()).toEqual(['Nightly/sync', 'Refund Jane Roe/mail-jane', 'Weekly notes/collect']);
      expect(steps(['shop'])).toEqual(['Nightly/sync', 'Weekly notes/collect']);
      expect(costs()).toEqual(['Nightly', 'Refund Jane Roe', 'Weekly notes']);
      expect(costs(['shop'])).toEqual(['Nightly', 'Weekly notes']);
      h.close();
    });

    it('getPipelineCostStats aggregates by manifest', () => {
      const h = createHistory();
      h.insertPipelineRun({ id: 'pc-1', manifestName: 'deploy', status: 'completed', manifestJson: '{}', totalCostUsd: 0.15 });
      h.insertPipelineRun({ id: 'pc-2', manifestName: 'deploy', status: 'completed', manifestJson: '{}', totalCostUsd: 0.25 });
      const stats = h.getPipelineCostStats(7);
      expect(stats.length).toBe(1);
      expect(stats[0]!.manifest_name).toBe('deploy');
      expect(stats[0]!.run_count).toBe(2);
      expect(stats[0]!.avg_cost_usd).toBe(0.2);
      h.close();
    });
  });

  // === getStaleEmbeddings + deleteEmbedding ===


  describe('getToolStats error counting', () => {
    it('counts only non-empty non-legacy output_json as errors', () => {
      const h = createHistory();
      const runId = h.insertRun({
        taskText: 'test',
        modelTier: 'deep',
        modelId: 'claude-opus-4-6',
        contextId: '/proj',
      });

      // Success: empty output_json
      h.insertToolCall({ runId, toolName: 'bash', inputJson: '{"cmd":"ls"}', outputJson: '', durationMs: 100, sequenceOrder: 0 });
      // Error: non-empty output_json with error message
      h.insertToolCall({ runId, toolName: 'bash', inputJson: '{"cmd":"bad"}', outputJson: 'command not found', durationMs: 50, sequenceOrder: 1 });
      // Legacy: output_json is '{}' (should not count as error)
      h.insertToolCall({ runId, toolName: 'bash', inputJson: '{}', outputJson: '{}', durationMs: 80, sequenceOrder: 2 });

      const stats = h.getToolStats('/proj', 7);
      const bashStats = stats.find(s => s.tool_name === 'bash');
      expect(bashStats).toBeDefined();
      expect(bashStats!.call_count).toBe(3);
      expect(bashStats!.error_count).toBe(1); // Only the actual error, not legacy '{}'
      h.close();
    });

    it('returns zero errors when all output_json are empty', () => {
      const h = createHistory();
      const runId = h.insertRun({
        taskText: 'test',
        modelTier: 'deep',
        modelId: 'claude-opus-4-6',
        contextId: '/proj',
      });

      h.insertToolCall({ runId, toolName: 'read_file', inputJson: '{"path":"/a.ts"}', outputJson: '', durationMs: 10, sequenceOrder: 0 });
      h.insertToolCall({ runId, toolName: 'read_file', inputJson: '{"path":"/b.ts"}', outputJson: '', durationMs: 15, sequenceOrder: 1 });

      const stats = h.getToolStats('/proj', 7);
      const readStats = stats.find(s => s.tool_name === 'read_file');
      expect(readStats).toBeDefined();
      expect(readStats!.error_count).toBe(0);
      h.close();
    });

    it('stores and retrieves tool input json', () => {
      const h = createHistory();
      const runId = h.insertRun({
        taskText: 'test',
        modelTier: 'deep',
        modelId: 'claude-opus-4-6',
      });

      const input = '{"command":"echo hello","timeout":5000}';
      h.insertToolCall({ runId, toolName: 'bash', inputJson: input, outputJson: '', durationMs: 100, sequenceOrder: 0 });

      const calls = h.getRunToolCalls(runId);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.input_json).toBe(input);
      h.close();
    });
  });

  describe('getSessionSummaries', () => {
    it('returns empty for no sessions', () => {
      const h = createHistory();
      const summaries = h.getSessionSummaries('/proj', 7);
      expect(summaries).toHaveLength(0);
      h.close();
    });

    it('groups runs by session_id', () => {
      const h = createHistory();
      h.insertRun({ sessionId: 'sess-aaa', taskText: 'A1', modelTier: 'deep', modelId: 'claude-opus-4-6', contextId: '/proj' });
      h.insertRun({ sessionId: 'sess-aaa', taskText: 'A2', modelTier: 'deep', modelId: 'claude-opus-4-6', contextId: '/proj' });
      h.insertRun({ sessionId: 'sess-bbb', taskText: 'B1', modelTier: 'balanced', modelId: 'claude-sonnet-4-6', contextId: '/proj' });
      const summaries = h.getSessionSummaries('/proj', 7);
      expect(summaries).toHaveLength(2);
      const sessA = summaries.find(s => s.session_id === 'sess-aaa');
      expect(sessA).toBeDefined();
      expect(sessA!.run_count).toBe(2);
      h.close();
    });

    it('filters by context id', () => {
      const h = createHistory();
      h.insertRun({ sessionId: 'sess-1', taskText: 'X', modelTier: 'deep', modelId: 'claude-opus-4-6', contextId: '/other' });
      const summaries = h.getSessionSummaries('/proj', 7);
      expect(summaries).toHaveLength(0);
      h.close();
    });

    it('excludes empty session_id rows', () => {
      const h = createHistory();
      h.insertRun({ taskText: 'Legacy', modelTier: 'deep', modelId: 'claude-opus-4-6', contextId: '/proj' });
      h.insertRun({ sessionId: 'sess-c', taskText: 'New', modelTier: 'deep', modelId: 'claude-opus-4-6', contextId: '/proj' });
      const summaries = h.getSessionSummaries('/proj', 7);
      expect(summaries).toHaveLength(1);
      expect(summaries[0]!.session_id).toBe('sess-c');
      h.close();
    });

    it('deduplicates model_ids in GROUP_CONCAT', () => {
      const h = createHistory();
      h.insertRun({ sessionId: 'sess-d', taskText: 'D1', modelTier: 'deep', modelId: 'claude-opus-4-6', contextId: '/proj' });
      h.insertRun({ sessionId: 'sess-d', taskText: 'D2', modelTier: 'deep', modelId: 'claude-opus-4-6', contextId: '/proj' });
      h.insertRun({ sessionId: 'sess-d', taskText: 'D3', modelTier: 'balanced', modelId: 'claude-sonnet-4-6', contextId: '/proj' });
      const summaries = h.getSessionSummaries('/proj', 7);
      expect(summaries).toHaveLength(1);
      const models = summaries[0]!.model_ids.split(',');
      expect(models).toHaveLength(2);
      expect(models).toContain('claude-opus-4-6');
      expect(models).toContain('claude-sonnet-4-6');
      h.close();
    });
  });

  // === getPromptVariantStats ===

  describe('getPromptVariantStats', () => {
    it('returns empty for no runs', () => {
      const h = createHistory();
      const stats = h.getPromptVariantStats('/proj', 7);
      expect(stats).toHaveLength(0);
      h.close();
    });

    it('groups by prompt_hash with correct aggregates', () => {
      const h = createHistory();
      // 3 runs with hash 'aaa', 1 failed
      for (let i = 0; i < 3; i++) {
        const id = h.insertRun({ taskText: `Task ${i}`, modelTier: 'deep', modelId: 'claude-opus-4-6', promptHash: 'aaa', contextId: '/proj' });
        h.updateRun(id, { tokensIn: 1000, tokensOut: 500, costUsd: 0.02, status: i === 2 ? 'failed' : 'completed', durationMs: 1000 });
      }
      // 2 runs with hash 'bbb'
      for (let i = 0; i < 2; i++) {
        const id = h.insertRun({ taskText: `Task B${i}`, modelTier: 'deep', modelId: 'claude-opus-4-6', promptHash: 'bbb', contextId: '/proj' });
        h.updateRun(id, { tokensIn: 2000, tokensOut: 800, costUsd: 0.05, status: 'completed', durationMs: 2000 });
      }
      const stats = h.getPromptVariantStats('/proj', 7);
      expect(stats).toHaveLength(2);
      const aaa = stats.find(s => s.prompt_hash === 'aaa')!;
      expect(aaa.run_count).toBe(3);
      expect(aaa.error_count).toBe(1);
      expect(aaa.avg_tokens_in).toBe(1000);
      const bbb = stats.find(s => s.prompt_hash === 'bbb')!;
      expect(bbb.run_count).toBe(2);
      expect(bbb.error_count).toBe(0);
      h.close();
    });

    it('filters by context_id', () => {
      const h = createHistory();
      const id1 = h.insertRun({ taskText: 'A', modelTier: 'deep', modelId: 'claude-opus-4-6', promptHash: 'h1', contextId: '/proj1' });
      h.updateRun(id1, { tokensIn: 100, tokensOut: 50, costUsd: 0.01, status: 'completed', durationMs: 100 });
      const id2 = h.insertRun({ taskText: 'B', modelTier: 'deep', modelId: 'claude-opus-4-6', promptHash: 'h2', contextId: '/proj2' });
      h.updateRun(id2, { tokensIn: 200, tokensOut: 100, costUsd: 0.02, status: 'completed', durationMs: 200 });
      const stats = h.getPromptVariantStats('/proj1', 7);
      expect(stats).toHaveLength(1);
      expect(stats[0]!.prompt_hash).toBe('h1');
      h.close();
    });

    it('excludes empty prompt_hash', () => {
      const h = createHistory();
      const id = h.insertRun({ taskText: 'No hash', modelTier: 'deep', modelId: 'claude-opus-4-6', contextId: '/proj' });
      h.updateRun(id, { tokensIn: 100, tokensOut: 50, costUsd: 0.01, status: 'completed', durationMs: 100 });
      const stats = h.getPromptVariantStats('/proj', 7);
      expect(stats).toHaveLength(0);
      h.close();
    });

    it('respects days parameter', () => {
      const h = createHistory();
      const id = h.insertRun({ taskText: 'Recent', modelTier: 'deep', modelId: 'claude-opus-4-6', promptHash: 'rr', contextId: '/proj' });
      h.updateRun(id, { tokensIn: 100, tokensOut: 50, costUsd: 0.01, status: 'completed', durationMs: 100 });
      // Within default 7 days, should be returned
      const stats = h.getPromptVariantStats('/proj', 7);
      expect(stats).toHaveLength(1);
      h.close();
    });
  });

  // === Run Deletion ===

  describe('deleteRun', () => {
    it('deletes a run and its tool calls', () => {
      const h = createHistory();
      const id = h.insertRun({ taskText: 'Delete me', modelTier: 'deep', modelId: 'claude-opus-4-6' });
      h.insertToolCall({ runId: id, toolName: 'bash', inputJson: '{}', outputJson: 'ok', durationMs: 10, sequenceOrder: 0 });

      expect(h.deleteRun(id)).toBe(true);
      expect(h.getRun(id)).toBeUndefined();
      expect(h.getRunToolCalls(id)).toHaveLength(0);
      h.close();
    });

    it('returns false for non-existent run', () => {
      const h = createHistory();
      expect(h.deleteRun('nonexistent-id-1')).toBe(false);
      h.close();
    });
  });

  describe('deleteRunsByContext', () => {
    it('deletes all runs for a context', () => {
      const h = createHistory();
      h.insertRun({ taskText: 'A', modelTier: 'deep', modelId: 'claude-opus-4-6', contextId: '/target' });
      h.insertRun({ taskText: 'B', modelTier: 'deep', modelId: 'claude-opus-4-6', contextId: '/target' });
      h.insertRun({ taskText: 'C', modelTier: 'deep', modelId: 'claude-opus-4-6', contextId: '/other' });

      const count = h.deleteRunsByContext('/target');
      expect(count).toBe(2);
      expect(h.getRecentRuns(10)).toHaveLength(1);
      h.close();
    });
  });

  describe('deleteRunsByTenant', () => {
    it('deletes all runs for a tenant', () => {
      const h = createHistory();
      const id1 = h.insertRun({ taskText: 'T1', modelTier: 'deep', modelId: 'claude-opus-4-6' });
      const id2 = h.insertRun({ taskText: 'T2', modelTier: 'deep', modelId: 'claude-opus-4-6' });
      h.insertRun({ taskText: 'T3', modelTier: 'deep', modelId: 'claude-opus-4-6' });

      // Insert tenant record for FK, then assign runs
      const db = (h as unknown as { db: import('better-sqlite3').Database }).db;
      db.prepare("INSERT INTO tenants (id, name, config_json) VALUES (?, ?, '{}')").run('tenant-a', 'Tenant A');
      db.prepare('UPDATE runs SET tenant_id = ? WHERE id = ?').run('tenant-a', id1);
      db.prepare('UPDATE runs SET tenant_id = ? WHERE id = ?').run('tenant-a', id2);

      const count = h.deleteRunsByTenant('tenant-a');
      expect(count).toBe(2);
      expect(h.getRecentRuns(10)).toHaveLength(1);
      h.close();
    });
  });

  describe('vacuum', () => {
    it('runs without error', () => {
      const h = createHistory();
      h.insertRun({ taskText: 'Vacuum test', modelTier: 'deep', modelId: 'claude-opus-4-6' });
      expect(() => h.scrubFreedPages()).not.toThrow();
      h.close();
    });
  });

  // === History Encryption ===

  describe('encryption', () => {
    function createEncryptedHistory(): RunHistory {
      const dir = mkdtempSync(join(tmpdir(), 'lynox-hist-enc-'));
      tmpDirs.push(dir);
      return new RunHistory(join(dir, 'test.db'), 'test-vault-key-for-encryption');
    }

    it('encrypts and decrypts task_text round-trip', () => {
      const h = createEncryptedHistory();
      const id = h.insertRun({ taskText: 'Secret prompt here', modelTier: 'deep', modelId: 'claude-opus-4-6' });
      const run = h.getRun(id);
      expect(run!.task_text).toBe('Secret prompt here');
      h.close();
    });

    it('encrypts and decrypts response_text round-trip', () => {
      const h = createEncryptedHistory();
      const id = h.insertRun({ taskText: 'Test', modelTier: 'deep', modelId: 'claude-opus-4-6' });
      h.updateRun(id, { responseText: 'Secret response data' });
      const run = h.getRun(id);
      expect(run!.response_text).toBe('Secret response data');
      h.close();
    });

    it('encrypts and decrypts tool call data round-trip', () => {
      const h = createEncryptedHistory();
      const runId = h.insertRun({ taskText: 'T', modelTier: 'deep', modelId: 'claude-opus-4-6' });
      h.insertToolCall({ runId, toolName: 'bash', inputJson: '{"cmd":"secret"}', outputJson: 'secret output', durationMs: 10, sequenceOrder: 0 });
      const calls = h.getRunToolCalls(runId);
      expect(calls[0]!.input_json).toBe('{"cmd":"secret"}');
      expect(calls[0]!.output_json).toBe('secret output');
      h.close();
    });

    it('stored data is actually encrypted on disk', () => {
      const h = createEncryptedHistory();
      const id = h.insertRun({ taskText: 'Sensitive data must not appear in DB', modelTier: 'deep', modelId: 'claude-opus-4-6' });
      // Read raw from DB without decryption
      const raw = (h as unknown as { db: import('better-sqlite3').Database }).db
        .prepare('SELECT task_text FROM runs WHERE id = ?').get(id) as { task_text: string };
      expect(raw.task_text).not.toBe('Sensitive data must not appear in DB');
      expect(raw.task_text).toMatch(/^enc:/);
      h.close();
    });

    it('unencrypted history works without key (fallback)', () => {
      const h = createHistory(); // No encryption key
      const id = h.insertRun({ taskText: 'Plaintext task', modelTier: 'deep', modelId: 'claude-opus-4-6' });
      const run = h.getRun(id);
      expect(run!.task_text).toBe('Plaintext task');
      h.close();
    });

    it('search finds encrypted records', () => {
      const h = createEncryptedHistory();
      h.insertRun({ taskText: 'Find the secret login bug', modelTier: 'deep', modelId: 'claude-opus-4-6' });
      h.insertRun({ taskText: 'Write unit tests', modelTier: 'deep', modelId: 'claude-opus-4-6' });
      const results = h.searchRuns('secret login');
      expect(results).toHaveLength(1);
      expect(results[0]!.task_text).toContain('secret login');
      h.close();
    });
  });

  // === v28 — voice/LLM split (Usage Dashboard Phase 0) ===

  describe('kind + units (v28)', () => {
    it('defaults kind to null and units to 0 for legacy LLM rows', () => {
      const h = createHistory();
      const id = h.insertRun({ taskText: 'Chat', modelTier: 'balanced', modelId: 'claude-sonnet-4-6' });
      const run = h.getRun(id);
      expect(run!.kind).toBeNull();
      expect(run!.units).toBe(0);
      h.close();
    });

    it('stores kind=voice_tts with character count in units', () => {
      const h = createHistory();
      const id = h.insertRun({
        taskText: 'Read this aloud.',
        modelTier: 'voice',
        modelId: 'voxtral-mini-tts-latest',
        kind: 'voice_tts',
        units: 16,
      });
      const run = h.getRun(id);
      expect(run!.kind).toBe('voice_tts');
      expect(run!.units).toBe(16);
      expect(run!.model_id).toBe('voxtral-mini-tts-latest');
      h.close();
    });

    it('stores kind=voice_stt with seconds placeholder in units', () => {
      const h = createHistory();
      const id = h.insertRun({
        taskText: 'transcribed text',
        modelTier: 'voice',
        modelId: 'voxtral-mini-transcribe',
        kind: 'voice_stt',
        units: 0,
      });
      const run = h.getRun(id);
      expect(run!.kind).toBe('voice_stt');
      expect(run!.units).toBe(0);
      h.close();
    });

    it('kind index exists so per-kind aggregation is fast', () => {
      const h = createHistory();
      const idxRows = (h as unknown as { db: import('better-sqlite3').Database }).db
        .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='runs'`)
        .all() as Array<{ name: string }>;
      const names = idxRows.map(r => r.name);
      expect(names).toContain('idx_runs_kind');
      h.close();
    });
  });

  // === Usage Dashboard Phase 1 — getUsageSummary ===

  describe('getUsageSummary', () => {
    // Insert a completed run with a caller-controlled created_at so we can
    // test period windows deterministically without sleep()ing.
    function insertAt(h: RunHistory, createdAt: string, params: Parameters<RunHistory['insertRun']>[0], done: Parameters<RunHistory['updateRun']>[1]) {
      const id = h.insertRun(params);
      h.updateRun(id, done);
      (h as unknown as { db: import('better-sqlite3').Database }).db
        .prepare('UPDATE runs SET created_at = ? WHERE id = ?')
        .run(createdAt, id);
      return id;
    }

    it('counts the window\'s first day and not the day after it, in the form runs are stored in', () => {
      const h = createHistory();
      // `datetime('now')` text, as every run row is written — not ISO.
      const llm = { taskText: 'A', modelTier: 'fast' as const, modelId: 'claude-haiku-4-5' };
      insertAt(h, '2026-04-01 05:00:00', llm, { costUsd: 0.10, status: 'completed' });
      insertAt(h, '2026-04-30 23:59:59', llm, { costUsd: 0.20, status: 'completed' });
      insertAt(h, '2026-05-01 05:00:00', llm, { costUsd: 4.00, status: 'completed' });
      insertAt(h, '2026-03-31 23:59:59', llm, { costUsd: 8.00, status: 'completed' });
      const s = h.getUsageSummary({
        startIso: '2026-04-01T00:00:00.000Z', endIso: '2026-05-01T00:00:00.000Z', source: 'calendar-month', label: 'Apr',
      });
      expect(s.used_cents).toBe(30);
      expect(s.daily[0]).toEqual({ date: '2026-04-01', cost_cents: 10 });
      expect(s.daily.at(-1)).toEqual({ date: '2026-04-30', cost_cents: 20 });
      expect(s.by_model).toEqual([expect.objectContaining({ model_id: 'claude-haiku-4-5', cost_cents: 30, run_count: 2 })]);
      expect(s.by_kind).toEqual([expect.objectContaining({ kind: 'llm', cost_cents: 30, run_count: 2 })]);
    });

    it('a window that ends mid-day has a bucket for its last day, and the spend there counts', () => {
      const h = createHistory();
      const llm = { taskText: 'A', modelTier: 'fast' as const, modelId: 'claude-haiku-4-5' };
      // A rolling window (or a billing period) from mid-day to mid-day: three days touched.
      insertAt(h, '2026-04-10 16:00:00', llm, { costUsd: 0.10, status: 'completed' });
      insertAt(h, '2026-04-12 08:00:00', llm, { costUsd: 0.20, status: 'completed' });
      const s = h.getUsageSummary({
        startIso: '2026-04-10T15:00:00.000Z', endIso: '2026-04-12T09:30:00.000Z', source: 'rolling', label: '3d',
      });
      expect(s.daily).toEqual([
        { date: '2026-04-10', cost_cents: 10 },
        { date: '2026-04-11', cost_cents: 0 },
        { date: '2026-04-12', cost_cents: 20 },
      ]);
      expect(s.used_cents).toBe(30);
      expect(s.by_model).toEqual([expect.objectContaining({ cost_cents: 30, run_count: 2 })]);
      // A window ending at midnight does not open the next day.
      const m = h.getUsageSummary({
        startIso: '2026-04-10T00:00:00.000Z', endIso: '2026-04-12T00:00:00.000Z', source: 'rolling', label: '2d',
      });
      expect(m.daily.map((d) => d.date)).toEqual(['2026-04-10', '2026-04-11']);
      // A bound that is no date gives no buckets, and does not throw.
      for (const [startIso, endIso] of [['2026-04-10T00:00:00.000Z', ''], ['', '2026-04-12T00:00:00.000Z']]) {
        expect(h.getUsageSummary({ startIso: startIso!, endIso: endIso!, source: 'rolling', label: 'x' }).daily).toEqual([]);
      }
    });

    it('a run list from an ISO date keeps that day\'s runs', () => {
      const h = createHistory();
      const llm = { taskText: 'A', modelTier: 'fast' as const, modelId: 'claude-haiku-4-5' };
      const on = insertAt(h, '2026-04-01 05:00:00', llm, { costUsd: 0.1, status: 'completed' });
      insertAt(h, '2026-03-31 23:00:00', llm, { costUsd: 0.1, status: 'completed' });
      expect(h.getRecentRuns(20, 0, { dateFrom: '2026-04-01T00:00:00.000Z' }).map((r) => r.id)).toEqual([on]);
      expect(h.getRecentRuns(20, 0, { dateFrom: '2026-04-01' }).map((r) => r.id)).toEqual([on]);
    });

    it('aggregates by_model, by_kind and used_cents within the window', () => {
      const h = createHistory();
      // Two LLM runs + one voice_tts run, all inside the window.
      insertAt(h, '2026-04-10T12:00:00.000Z', {
        taskText: 'A', modelTier: 'balanced', modelId: 'claude-sonnet-4-6',
      }, { tokensIn: 100, tokensOut: 50, costUsd: 0.10, status: 'completed' });
      insertAt(h, '2026-04-11T12:00:00.000Z', {
        taskText: 'B', modelTier: 'fast', modelId: 'claude-haiku-4-5',
      }, { tokensIn: 200, tokensOut: 30, costUsd: 0.02, status: 'completed' });
      insertAt(h, '2026-04-12T12:00:00.000Z', {
        taskText: 'Speak', modelTier: 'voice', modelId: 'voxtral-mini-tts-latest',
        kind: 'voice_tts', units: 200,
      }, { costUsd: 0.0032, status: 'completed' });

      const s = h.getUsageSummary({
        startIso: '2026-04-01T00:00:00.000Z',
        endIso:   '2026-05-01T00:00:00.000Z',
        source: 'calendar-month',
        label: 'Apr 1 – Apr 30',
      });

      expect(s.used_cents).toBe(Math.round((0.10 + 0.02 + 0.0032) * 100));
      expect(s.by_model.map(m => m.model_id).sort()).toEqual([
        'claude-haiku-4-5', 'claude-sonnet-4-6', 'voxtral-mini-tts-latest',
      ]);
      const byKind = Object.fromEntries(s.by_kind.map(k => [k.kind, k]));
      expect(byKind['llm']!.run_count).toBe(2);
      expect(byKind['llm']!.unit_count).toBe(100 + 50 + 200 + 30);
      expect(byKind['llm']!.unit_label).toBe('tokens');
      expect(byKind['voice_tts']!.run_count).toBe(1);
      expect(byKind['voice_tts']!.unit_count).toBe(200);
      expect(byKind['voice_tts']!.unit_label).toBe('characters');
      h.close();
    });

    it('legacy rows with kind=null count as llm', () => {
      const h = createHistory();
      insertAt(h, '2026-04-05T00:00:00.000Z', {
        taskText: 'old', modelTier: 'balanced', modelId: 'claude-sonnet-4-6',
      }, { tokensIn: 10, tokensOut: 5, costUsd: 0.01, status: 'completed' });

      const s = h.getUsageSummary({
        startIso: '2026-04-01T00:00:00.000Z',
        endIso:   '2026-05-01T00:00:00.000Z',
        source: 'calendar-month',
        label: 'Apr',
      });

      expect(s.by_kind.length).toBe(1);
      expect(s.by_kind[0]!.kind).toBe('llm');
      expect(s.by_kind[0]!.unit_count).toBe(15);
      h.close();
    });

    it('window excludes rows outside [start, end)', () => {
      const h = createHistory();
      insertAt(h, '2026-03-31T23:59:59.000Z', {
        taskText: 'pre',  modelTier: 'balanced', modelId: 'claude-sonnet-4-6',
      }, { costUsd: 0.99, status: 'completed' });
      insertAt(h, '2026-04-15T12:00:00.000Z', {
        taskText: 'in',   modelTier: 'balanced', modelId: 'claude-sonnet-4-6',
      }, { costUsd: 0.10, status: 'completed' });
      insertAt(h, '2026-05-01T00:00:00.000Z', {
        taskText: 'post', modelTier: 'balanced', modelId: 'claude-sonnet-4-6',
      }, { costUsd: 0.99, status: 'completed' });

      const s = h.getUsageSummary({
        startIso: '2026-04-01T00:00:00.000Z',
        endIso:   '2026-05-01T00:00:00.000Z',
        source: 'calendar-month',
        label: 'Apr',
      });

      expect(s.used_cents).toBe(10);
      h.close();
    });

    it('zero-fills daily entries so the UI sparkline has no gaps', () => {
      const h = createHistory();
      insertAt(h, '2026-04-10T12:00:00.000Z', {
        taskText: 'x', modelTier: 'balanced', modelId: 'claude-sonnet-4-6',
      }, { costUsd: 0.05, status: 'completed' });

      const s = h.getUsageSummary({
        startIso: '2026-04-08T00:00:00.000Z',
        endIso:   '2026-04-15T00:00:00.000Z',
        source: 'rolling',
        label: '7d',
      });

      expect(s.daily.length).toBe(7);
      const apr10 = s.daily.find(d => d.date === '2026-04-10');
      expect(apr10!.cost_cents).toBe(5);
      const apr09 = s.daily.find(d => d.date === '2026-04-09');
      expect(apr09!.cost_cents).toBe(0);
      h.close();
    });

    it('counts failed (real spend) but excludes only running rows', () => {
      const h = createHistory();
      // completed — counts
      insertAt(h, '2026-04-10T12:00:00.000Z', {
        taskText: 'ok', modelTier: 'balanced', modelId: 'claude-sonnet-4-6',
      }, { costUsd: 0.10, status: 'completed' });
      // running — excluded (cost not yet finalized)
      insertAt(h, '2026-04-11T12:00:00.000Z', {
        taskText: 'live', modelTier: 'balanced', modelId: 'claude-sonnet-4-6',
      }, { costUsd: 0.99 });
      // failed — COUNTS: the provider billed these tokens, so the customer's
      // balance is debited for them (session onAfterRun fires on failure too),
      // and this dashboard must match that balance.
      insertAt(h, '2026-04-12T12:00:00.000Z', {
        taskText: 'bad', modelTier: 'balanced', modelId: 'claude-sonnet-4-6',
      }, { costUsd: 0.99, status: 'failed' });

      const s = h.getUsageSummary({
        startIso: '2026-04-01T00:00:00.000Z',
        endIso:   '2026-05-01T00:00:00.000Z',
        source: 'calendar-month',
        label: 'Apr',
      });

      expect(s.used_cents).toBe(109); // completed 10c + failed 99c; running (99c) excluded
      expect(s.by_kind.reduce((n, k) => n + k.run_count, 0)).toBe(2); // completed + failed
      h.close();
    });

    it('failed-run cost converges across ALL spend aggregates (anti-drift guard)', () => {
      // One failed run + one completed run + one running run. The failed run
      // MUST appear in every spend aggregate and the running run in NONE — the
      // exact invariant whose violation (getThreadTotals counted failed, the
      // rest excluded it) split the footer from the dashboard and let the budget
      // cap be bypassed. If a future edit re-diverges one aggregate, this breaks.
      const h = createHistory();
      const sid = 'thread-converge';
      const done = h.insertRun({ sessionId: sid, taskText: 'ok', modelTier: 'balanced', modelId: 'claude-sonnet-4-6' });
      const failed = h.insertRun({ sessionId: sid, taskText: 'bad', modelTier: 'balanced', modelId: 'claude-sonnet-4-6' });
      h.insertRun({ sessionId: sid, taskText: 'live', modelTier: 'balanced', modelId: 'claude-sonnet-4-6' }); // running
      h.updateRun(done, { costUsd: 0.10, status: 'completed' });
      h.updateRun(failed, { costUsd: 0.07, status: 'failed' });

      const expected = 0.17; // completed + failed, running excluded

      // getThreadTotals
      expect(h.getThreadTotals(sid).cost_usd).toBeCloseTo(expected);
      // getStats.total_cost_usd
      expect(h.getStats().total_cost_usd).toBeCloseTo(expected);
      // getCostByDay (the budget-cap source)
      const byDay = h.getCostByDay(3650);
      expect(byDay.reduce((n, d) => n + d.cost_usd, 0)).toBeCloseTo(expected);
      // getUsageSummary.used_cents
      const summary = h.getUsageSummary({
        startIso: new Date(Date.now() - 86_400_000).toISOString(),
        endIso: new Date(Date.now() + 86_400_000).toISOString(),
        source: 'rolling', label: '2d',
      });
      expect(summary.used_cents).toBe(17);
      h.close();
    });

    it('getThreadTotals excludes the pipeline_step overlay (A2 predicate guard)', () => {
      // Predicate guard, not a production scenario: in prod pipeline_step rows are
      // keyed on the pipeline's own run UUID (runner.ts session_id = state.runId),
      // so getThreadTotals(chatSessionId) never matches them. This constructs the
      // synthetic shape (a pipeline_step sharing the chat sessionId) purely to pin
      // the A2 invariant into the SQL — if a future path ever inserts such a row,
      // it must not move the thread's spend total.
      const h = createHistory();
      const sid = 'thread-pipeline';
      const parent = h.insertRun({ sessionId: sid, taskText: 'run pipeline', modelTier: 'balanced', modelId: 'claude-sonnet-4-6' });
      h.updateRun(parent, { costUsd: 0.20, status: 'completed' });
      const step = h.insertRun({ sessionId: sid, taskText: 'step', modelTier: 'balanced', modelId: 'claude-sonnet-4-6', runType: 'pipeline_step' });
      h.updateRun(step, { costUsd: 0.05, status: 'completed' });

      // Only the parent's cost — the step overlay must not add on top.
      expect(h.getThreadTotals(sid).cost_usd).toBeCloseTo(0.20);
      h.close();
    });

    // Regression — HN-launch P0 billing-summary-zero.
    // `used_cents` MUST be rebuilt from `daily` so the dashboard tiles
    // ("Monat bis dato", "Heute"), the bar chart, and `by_kind` all read
    // the same SSoT bit-for-bit. Previously `used_cents` was a separate
    // SUM over `byModelRows`, which could (and did) drift to 0 on staging
    // while `daily` and `by_kind` carried real spend.
    it('used_cents equals sum(daily.cost_cents) — the chart-SSoT contract', () => {
      const h = createHistory();
      insertAt(h, '2026-04-10T12:00:00.000Z', {
        taskText: 'a', modelTier: 'balanced', modelId: 'claude-sonnet-4-6',
      }, { costUsd: 0.07, status: 'completed' });
      insertAt(h, '2026-04-15T12:00:00.000Z', {
        taskText: 'b', modelTier: 'fast', modelId: 'claude-haiku-4-5',
      }, { costUsd: 0.05, status: 'completed' });

      const s = h.getUsageSummary({
        startIso: '2026-04-01T00:00:00.000Z',
        endIso:   '2026-05-01T00:00:00.000Z',
        source: 'calendar-month',
        label: 'Apr',
      });

      const dailySum = s.daily.reduce((n, d) => n + d.cost_cents, 0);
      expect(s.used_cents).toBe(dailySum);
      expect(s.used_cents).toBe(12);
      h.close();
    });

    // Regression — HN-launch P0 billing-summary-zero.
    // When `daily` and `by_kind` carry spend, `used_cents` MUST NOT be 0.
    // This is the exact symptom staging exhibited: by_kind[llm]=$19.69,
    // daily had non-zero entries, but used_cents=0 → the budget tile read
    // "$0.00 of $20.00" while runs were burning credit.
    it('used_cents matches by_kind sum when daily and by_kind agree', () => {
      const h = createHistory();
      insertAt(h, '2026-04-10T12:00:00.000Z', {
        taskText: 'llm', modelTier: 'balanced', modelId: 'claude-sonnet-4-6',
      }, { tokensIn: 100, tokensOut: 50, costUsd: 0.10, status: 'completed' });
      insertAt(h, '2026-04-11T12:00:00.000Z', {
        taskText: 'llm2', modelTier: 'fast', modelId: 'claude-haiku-4-5',
      }, { tokensIn: 200, tokensOut: 30, costUsd: 0.02, status: 'completed' });

      const s = h.getUsageSummary({
        startIso: '2026-04-01T00:00:00.000Z',
        endIso:   '2026-05-01T00:00:00.000Z',
        source: 'calendar-month',
        label: 'Apr',
      });

      const byKindSum = s.by_kind.reduce((n, k) => n + k.cost_cents, 0);
      const dailySum = s.daily.reduce((n, d) => n + d.cost_cents, 0);
      expect(s.used_cents).toBe(byKindSum);
      expect(s.used_cents).toBe(dailySum);
      expect(s.used_cents).toBe(12);
      h.close();
    });
  });

  // T1-2 regression — see PRD-HN-LAUNCH-HARDENING §3.
  // SQLite CHECK constraints cannot be ALTERed away; the v31 migration
  // recreates the tasks table to widen the status enum from
  // {open,in_progress,completed} to {open,in_progress,completed,failed}.
  describe('v31 migration — tasks.status widens to include failed', () => {
    it('accepts INSERT with status=failed after migration', () => {
      const h = createHistory();
      h.insertTask({ id: 'tfail', title: 'Failed task' });
      // Direct UPDATE through the wrapper (matches the recordTaskRun path)
      h.updateTask('tfail', { status: 'failed' });
      const t = h.getTask('tfail');
      expect(t).toBeDefined();
      expect(t!.status).toBe('failed');
      h.close();
    });

    it('preserves pre-existing tasks across the migration', () => {
      const h = createHistory();
      // Create a task in every status the OLD constraint allowed, then
      // re-open the database. The migration runs again (idempotent) on
      // the second open and the rows must still be there with their
      // original status intact.
      h.insertTask({ id: 'ta', title: 'A', status: 'open' });
      h.insertTask({ id: 'tb', title: 'B', status: 'in_progress' });
      h.insertTask({ id: 'tc', title: 'C', status: 'completed' });
      const dbPath = (h as unknown as { db: { name: string } }).db.name;
      h.close();

      const h2 = new RunHistory(dbPath);
      expect(h2.getTask('ta')!.status).toBe('open');
      expect(h2.getTask('tb')!.status).toBe('in_progress');
      expect(h2.getTask('tc')!.status).toBe('completed');
      // And the new status is accepted post-reopen as well.
      h2.insertTask({ id: 'td', title: 'D' });
      h2.updateTask('td', { status: 'failed' });
      expect(h2.getTask('td')!.status).toBe('failed');
      h2.close();
    });

    it('still rejects an invalid status value', () => {
      const h = createHistory();
      h.insertTask({ id: 'tbad', title: 'Bad' });
      // 'cancelled' is not in the enum — the recreated CHECK must still
      // refuse arbitrary strings.
      expect(() => h.updateTask('tbad', { status: 'cancelled' })).toThrow();
      h.close();
    });

    it('index sets — tasks keeps its TODO indexes; the legacy triggers table + indexes SURVIVE post-v44 (B1)', () => {
      const h = createHistory();
      // Direct sqlite_master assertion — a botched migration that dropped
      // an index would still let a query return the row on tiny data
      // (full-scan), so we pin the index sets per table.
      //
      // The `tasks` table holds USER-TODOs only (v42 split) and keeps its
      // TODO-only indexes. B1 self-heal: mig v44 is now NON-destructive, so the
      // legacy history.db `triggers` table (+ its v42 idx_triggers_* indexes) STAYS
      // dormant as the boot-backfill source + rollback net (reads live on engine.db).
      const db = (h as unknown as { db: { prepare(sql: string): { all(): Array<{ name: string }> } } }).db;
      const taskIdx = db.prepare(
        `SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='tasks' AND name LIKE 'idx_tasks_%'`,
      ).all().map(r => r.name).sort();
      expect(taskIdx).toEqual([
        'idx_tasks_assignee',
        'idx_tasks_due_date',
        'idx_tasks_parent',
        'idx_tasks_scope',
        'idx_tasks_status',
      ]);

      // The legacy history.db `triggers` table SURVIVES v44 → keeps its v42 indexes.
      const triggerIdx = db.prepare(
        `SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='triggers' AND name LIKE 'idx_triggers_%'`,
      ).all().map(r => r.name).sort();
      expect(triggerIdx).toEqual([
        'idx_triggers_next_run',
        'idx_triggers_pipeline_enabled',
        'idx_triggers_scope',
        'idx_triggers_type',
      ]);

      // Plus the existing functional smoke that getDueTriggers works (engine.db) —
      // a due trigger row lands in the worker queue.
      h.insertTrigger({
        id: 'tdue',
        title: 'Due',
        nextRunAt: '2020-01-01T00:00:00.000Z',
        confirmedAt: '2026-06-01T00:00:00.000Z', // confirmed → due (run_agent consent gate)
      });
      const due = h.getDueTriggers();
      expect(due.some(t => t.id === 'tdue')).toBe(true);
      h.close();
    });

    it('Slice B3: the v40 migration adds threads.is_unread (default 0)', () => {
      const h = createHistory();
      const db = (h as unknown as { db: { prepare(sql: string): { all(): Array<{ name: string }> } } }).db;
      const cols = db.prepare('PRAGMA table_info(threads)').all().map(c => c.name);
      expect(cols).toContain('is_unread');
      h.close();
    });

    it('a ONE-SHOT trigger written as status=failed is excluded from getDueTriggers even with a stale next_run_at', () => {
      // Defence in depth: recordTaskRun clears next_run_at when it
      // moves a one-shot trigger to 'failed', but the SELECT also excludes
      // failed one-shot rows so a malformed row (e.g. surfaced by a
      // future bug) cannot re-introduce the runaway loop. Post-v42 the
      // schedule/firing columns live on `triggers`, so insert via insertTrigger.
      const h = createHistory();
      h.insertTrigger({
        id: 'tstale',
        title: 'Stale failed',
        status: 'failed',
        nextRunAt: '2020-01-01T00:00:00.000Z',
      });
      const due = h.getDueTriggers();
      expect(due.some(t => t.id === 'tstale')).toBe(false);
      h.close();
    });

    it('a CRON trigger with status=failed IS picked up by getDueTriggers (recurrence keeps firing)', () => {
      // Counterpart to the one-shot exclusion above: cron triggers must
      // survive a transient failure. The SELECT exempts rows where
      // schedule_cron IS NOT NULL from the failed-status filter so a
      // failed daily cron (e.g. an API-health probe that 500ed once)
      // still re-runs tomorrow. recordTaskRun re-derives status from
      // the next run, so a success flips it back to 'open'.
      const h = createHistory();
      h.insertTrigger({
        id: 'tcronfail',
        title: 'Failed daily cron',
        status: 'failed',
        scheduleCron: '0 9 * * *',
        nextRunAt: '2020-01-01T00:00:00.000Z',
        confirmedAt: '2026-06-01T00:00:00.000Z', // confirmed → due (isolates the failed-cron recurrence SELECT)
      });
      const due = h.getDueTriggers();
      expect(due.some(t => t.id === 'tcronfail')).toBe(true);
      h.close();
    });
  });

  // Migration v42 split the single `tasks` table into two: `tasks` (USER-TODOs,
  // never fired) and `triggers` (AGENT-TRIGGERs the WorkerLoop fires). The split
  // predicate: a row is a TRIGGER if it carries ANY firing/agent attribute
  // (assignee='lynox' OR next_run_at OR schedule_cron OR pipeline_id OR
  // watch_config OR last_run_at OR task_type != 'manual'); otherwise it is a
  // user-TODO. These tests verify, via the public API, that rows land in the
  // right table, are returned by the right queries, the two tables are disjoint,
  // and per-table column integrity survives.
  describe('v42 migration — tasks/triggers split', () => {
    // Helper: row counts per primitive. `tasks` are raw from legacy history.db;
    // `triggers` now live in engine.db (the legacy history.db `triggers` table is
    // dropped in v44), so they are counted via the store-backed read. The two
    // primitives live in SEPARATE databases now, which is disjointness by
    // construction.
    function rawCounts(h: RunHistory): { tasks: number; triggers: number } {
      const db = (h as unknown as { db: { prepare(sql: string): { get(): { c: number } } } }).db;
      return {
        tasks: db.prepare('SELECT COUNT(*) AS c FROM tasks').get().c,
        triggers: h.getTriggers({ limit: 100000 }).length,
      };
    }

    it('(a) a user-TODO lands in tasks and is NOT a trigger', () => {
      const h = createHistory();
      h.insertTask({
        id: 'todo-1', title: 'Pay invoice', assignee: 'user',
        priority: 'high', dueDate: '2026-07-01',
      });
      // In the TODO query…
      expect(h.getTasks().some(t => t.id === 'todo-1')).toBe(true);
      expect(h.getTask('todo-1')).toBeDefined();
      // …and absent from every trigger query.
      expect(h.getTriggers().some(t => t.id === 'todo-1')).toBe(false);
      expect(h.getDueTriggers().some(t => t.id === 'todo-1')).toBe(false);
      expect(h.getTrigger('todo-1')).toBeUndefined();
      // Column integrity: a TODO's due_date + priority survive.
      const todo = h.getTask('todo-1')!;
      expect(todo.due_date).toBe('2026-07-01');
      expect(todo.priority).toBe('high');
      h.close();
    });

    it('(b) a cron trigger lands in triggers (getTriggers + getDueTriggers), NOT in tasks', () => {
      const h = createHistory();
      h.insertTrigger({
        id: 'cron-1', title: 'Daily digest', source: 'cron', effect: 'run_agent',
        scheduleCron: '0 9 * * *', nextRunAt: '2020-01-01T00:00:00.000Z',
        confirmedAt: '2026-06-01T00:00:00.000Z', // confirmed → due (run_agent consent gate)
      });
      expect(h.getTriggers().some(t => t.id === 'cron-1')).toBe(true);
      // Past next_run_at + enabled + open → due.
      expect(h.getDueTriggers().some(t => t.id === 'cron-1')).toBe(true);
      // Not a user-TODO.
      expect(h.getTasks().some(t => t.id === 'cron-1')).toBe(false);
      expect(h.getTask('cron-1')).toBeUndefined();
      // Column integrity: the cron schedule survives.
      const trig = h.getTrigger('cron-1')!;
      expect(trig.schedule_cron).toBe('0 9 * * *');
      expect(trig.source).toBe('cron');
      expect(trig.effect).toBe('run_agent');
      h.close();
    });

    it('(c) a watch trigger lands in triggers, NOT in tasks', () => {
      const h = createHistory();
      h.insertTrigger({
        id: 'watch-1', title: 'Watch price', source: 'watch', effect: 'run_agent',
        watchConfig: JSON.stringify({ url: 'https://x.test', interval_minutes: 60 }),
        nextRunAt: '2020-01-01T00:00:00.000Z',
      });
      expect(h.getTriggers().some(t => t.id === 'watch-1')).toBe(true);
      expect(h.getTasks().some(t => t.id === 'watch-1')).toBe(false);
      const trig = h.getTrigger('watch-1')!;
      expect(trig.source).toBe('watch');
      expect(JSON.parse(trig.watch_config!).url).toBe('https://x.test');
      h.close();
    });

    it('(d) a pipeline trigger lands in triggers, NOT in tasks — and its pipeline_id survives', () => {
      const h = createHistory();
      // The referenced workflow must exist so the engine.db FK
      // (target_workflow_id → workflows) resolves rather than nulling.
      h.insertPlannedPipeline({
        id: 'wf-xyz', name: 'Monthly report', goal: 'report', steps: [],
        reasoning: '', estimatedCost: 0, createdAt: '2026-07-01T00:00:00.000Z', template: true,
      }, null);
      h.insertTrigger({
        id: 'pipe-1', title: 'Monthly report', source: 'cron', effect: 'run_workflow',
        pipelineId: 'wf-xyz', scheduleCron: '0 9 1 * *',
        nextRunAt: '2020-01-01T00:00:00.000Z',
      });
      expect(h.getTriggers().some(t => t.id === 'pipe-1')).toBe(true);
      expect(h.getTasks().some(t => t.id === 'pipe-1')).toBe(false);
      // pipeline_id column integrity + the pipeline-id lookup resolves it.
      const trig = h.getTrigger('pipe-1')!;
      expect(trig.pipeline_id).toBe('wf-xyz');
      expect(h.getTriggersByPipelineId('wf-xyz').some(t => t.id === 'pipe-1')).toBe(true);
      h.close();
    });

    it('(e) a TODO with assignee=NULL and no schedule stays a TODO (NULL-safety of the predicate)', () => {
      const h = createHistory();
      // No assignee, no schedule, no pipeline, default task_type='manual'.
      h.insertTask({ id: 'todo-null', title: 'Loose note' });
      const todo = h.getTask('todo-null');
      expect(todo).toBeDefined();
      // assignee defaults to NULL — the COALESCE-based predicate must NOT
      // misclassify a NULL assignee as a trigger.
      expect(todo!.assignee).toBeNull();
      expect(h.getTriggers().some(t => t.id === 'todo-null')).toBe(false);
      h.close();
    });

    it('(f) the two tables hold disjoint row sets', () => {
      const h = createHistory();
      h.insertTask({ id: 'd-todo-a', title: 'A', assignee: 'user' });
      h.insertTask({ id: 'd-todo-b', title: 'B' });
      h.insertTrigger({ id: 'd-trig-a', title: 'Cron', scheduleCron: '0 9 * * *', nextRunAt: '2020-01-01T00:00:00.000Z' });
      h.insertTrigger({ id: 'd-trig-b', title: 'Lynox', assignee: 'lynox', nextRunAt: '2020-01-01T00:00:00.000Z' });

      const counts = rawCounts(h);
      expect(counts.tasks).toBe(2);
      expect(counts.triggers).toBe(2);

      const taskIds = new Set(h.getTasks().map(t => t.id));
      const triggerIds = new Set(h.getTriggers().map(t => t.id));
      // No id appears in both id-sets.
      for (const id of taskIds) expect(triggerIds.has(id)).toBe(false);
      expect(taskIds).toEqual(new Set(['d-todo-a', 'd-todo-b']));
      expect(triggerIds).toEqual(new Set(['d-trig-a', 'd-trig-b']));
      h.close();
    });

    it('(g) v42 MOVE on a pre-v42 db: TODOs survive; legacy triggers SURVIVE v44 as the backfill source (B1)', () => {
      // Build a db at the PRE-v42 schema (one `tasks` table holding everything,
      // schema_version=41) with REAL mixed rows, then open a RunHistory so the FULL
      // migration chain runs: v42 splits tasks→tasks+triggers (history.db), then v44
      // (now NON-destructive, B1) KEEPS the legacy `triggers` table dormant as the
      // boot-backfill source + rollback net. The moved trigger rows are PRESERVED (no
      // silent data-loss); the boot backfill relocates them into engine.db. The TODOs
      // never leave `tasks`, so they survive regardless.
      const dir = mkdtempSync(join(tmpdir(), 'lynox-hist-v42-'));
      tmpDirs.push(dir);
      const dbPath = join(dir, 'premig.db');
      const raw = new BetterSqlite3(dbPath);
      raw.exec(`
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','completed','failed')),
          priority TEXT NOT NULL DEFAULT 'medium' CHECK(priority IN ('low','medium','high','urgent')),
          scope_type TEXT NOT NULL DEFAULT 'project', scope_id TEXT NOT NULL DEFAULT '',
          due_date TEXT, tags TEXT, parent_task_id TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          completed_at TEXT, assignee TEXT, schedule_cron TEXT, next_run_at TEXT,
          last_run_at TEXT, last_run_result TEXT, last_run_status TEXT,
          task_type TEXT NOT NULL DEFAULT 'manual', watch_config TEXT,
          max_retries INTEGER NOT NULL DEFAULT 0, retry_count INTEGER NOT NULL DEFAULT 0,
          notification_channel TEXT, pipeline_id TEXT, pipeline_params TEXT,
          enabled INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
        INSERT INTO schema_version (version) VALUES (41);
        -- a real v41 db has threads (created v22); v46 ALTERs it. Minimal stub — this test exercises the tasks split, not threads.
        CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY);
        -- and thread_messages (created v22); v67 reads it (conversation_grants fill). Minimal stub.
        CREATE TABLE IF NOT EXISTS thread_messages (thread_id TEXT);
        -- a real v41 db also has runs (created v1); v48 ALTERs it (trigger_origin), v77 indexes its session_id. Minimal stub.
        CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, session_id TEXT);
        -- and run_tool_calls (created v1); v54 ALTERs it (connection stamp). Minimal stub.
        CREATE TABLE IF NOT EXISTS run_tool_calls (id TEXT PRIMARY KEY);
        -- and active_runs (created v33); v57 ALTERs it (created_by). Minimal stub.
        CREATE TABLE IF NOT EXISTS active_runs (run_id TEXT PRIMARY KEY);
        -- and tasks (created v1, rebuilt v42); v58 ALTERs it (created_by). Minimal stub.
        CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY);
        INSERT INTO tasks (id, title, assignee, priority, due_date) VALUES ('m-todo','Pay invoice','user','high','2026-07-01');
        INSERT INTO tasks (id, title) VALUES ('m-todo-null','Loose note');
        INSERT INTO tasks (id, title, assignee, task_type, schedule_cron, next_run_at) VALUES ('m-cron','Digest','lynox','scheduled','0 9 * * *','2020-01-01T00:00:00.000Z');
        INSERT INTO tasks (id, title, assignee, task_type, watch_config, next_run_at) VALUES ('m-watch','Watch','lynox','watch','{"url":"https://x.test","interval_minutes":60}','2020-01-01T00:00:00.000Z');
        INSERT INTO tasks (id, title, assignee, task_type, pipeline_id, schedule_cron, next_run_at) VALUES ('m-pipe','Report','lynox','pipeline','wf-1','0 9 1 * *','2020-01-01T00:00:00.000Z');
        INSERT INTO tasks (id, title, status, task_type, last_run_at, last_run_status) VALUES ('m-done','Ran once','completed','manual','2026-06-01T00:00:00.000Z','completed');
        -- A real v41 db also has pipeline_runs (created back in v7). Seed it with a
        -- workflow-def row (status='planned') + a run-spine row (status='running')
        -- so v44's orphan-purge (DELETE planned/executed) is exercised end-to-end.
        CREATE TABLE pipeline_runs (
          id TEXT PRIMARY KEY, manifest_name TEXT, status TEXT,
          manifest_json TEXT, step_count INTEGER,
          workflow_id TEXT, -- added in v41; v80 indexes it
          started_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO pipeline_runs (id, status) VALUES ('pr-planned','planned'), ('pr-run','running');
      `);
      raw.close();

      // Boot RunHistory → runs the FULL chain: v42 split, then the non-destructive v44.
      const h = new RunHistory(dbPath);
      // TODOs (2) survive: the user-TODO + the bare NULL-assignee note (NULL-safe predicate).
      // They never left `tasks`, so v42/v44 don't touch them.
      expect(new Set(h.getTasks().map(t => t.id))).toEqual(new Set(['m-todo', 'm-todo-null']));
      // B1: the legacy history.db `triggers` table SURVIVES v44 (backfill source).
      const db = (h as unknown as { db: { prepare(sql: string): { get(): unknown; all(): Array<{ id: string }> } } }).db;
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='triggers'").get()).toEqual({ name: 'triggers' });
      // The 4 moved trigger rows (cron/watch/pipeline/completed-one-shot) are PRESERVED
      // in the legacy table — the boot backfill (not wired in this raw-migration test)
      // relocates them into engine.db. getTriggers reads engine.db (no store here), so
      // it is empty until that backfill runs — the data itself is safe in `triggers`.
      const legacyTrigN = (db.prepare('SELECT COUNT(*) AS c FROM triggers').get() as unknown as { c: number }).c;
      expect(legacyTrigN).toBe(4);
      expect(h.getTriggers()).toEqual([]);
      expect(rawCounts(h)).toEqual({ tasks: 2, triggers: 0 });
      // v44 keeps ALL pipeline_runs — the planned workflow-def row is the backfill
      // source (NOT purged); the run SPINE row is untouched too.
      const prIds = (db.prepare("SELECT id FROM pipeline_runs ORDER BY id").all()).map(r => r.id);
      expect(prIds).toEqual(['pr-planned', 'pr-run']);
      // Column integrity for the surviving TODOs.
      const todo = h.getTask('m-todo')!;
      expect(todo.due_date).toBe('2026-07-01');
      expect(todo.priority).toBe('high');
      h.close();
    });

    it('(h) a TODO subtask whose parent moves to triggers does NOT crash the migration (FK-safe) — orphan ref nulled, TODO↔TODO link kept', () => {
      // Regression: with foreign_keys=ON, a kept-TODO child referencing a
      // parent that the split routes to `triggers` would violate the self-FK,
      // abort the boot migration, and trip _openOrRecreate's catch → the WHOLE
      // history DB renamed to .corrupt (total tenant data loss). The migration
      // nulls cross-table parent refs; same-table (TODO↔TODO) links survive.
      const dir = mkdtempSync(join(tmpdir(), 'lynox-hist-v42fk-'));
      tmpDirs.push(dir);
      const dbPath = join(dir, 'premig.db');
      const raw = new BetterSqlite3(dbPath);
      raw.exec(`
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','completed','failed')),
          priority TEXT NOT NULL DEFAULT 'medium' CHECK(priority IN ('low','medium','high','urgent')),
          scope_type TEXT NOT NULL DEFAULT 'project', scope_id TEXT NOT NULL DEFAULT '',
          due_date TEXT, tags TEXT, parent_task_id TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          completed_at TEXT, assignee TEXT, schedule_cron TEXT, next_run_at TEXT,
          last_run_at TEXT, last_run_result TEXT, last_run_status TEXT,
          task_type TEXT NOT NULL DEFAULT 'manual', watch_config TEXT,
          max_retries INTEGER NOT NULL DEFAULT 0, retry_count INTEGER NOT NULL DEFAULT 0,
          notification_channel TEXT, pipeline_id TEXT, pipeline_params TEXT,
          enabled INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
        INSERT INTO schema_version (version) VALUES (41);
        -- a real v41 db has threads (created v22); v46 ALTERs it. Minimal stub for the tasks-split test.
        CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY);
        -- and thread_messages (created v22); v67 reads it (conversation_grants fill). Minimal stub.
        CREATE TABLE IF NOT EXISTS thread_messages (thread_id TEXT);
        -- a real v41 db also has runs (created v1); v48 ALTERs it (trigger_origin), v77 indexes its session_id. Minimal stub.
        CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, session_id TEXT);
        -- and run_tool_calls (created v1); v54 ALTERs it (connection stamp). Minimal stub.
        CREATE TABLE IF NOT EXISTS run_tool_calls (id TEXT PRIMARY KEY);
        -- and active_runs (created v33); v57 ALTERs it (created_by). Minimal stub.
        CREATE TABLE IF NOT EXISTS active_runs (run_id TEXT PRIMARY KEY);
        -- and tasks (created v1, rebuilt v42); v58 ALTERs it (created_by). Minimal stub.
        CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY);
        -- a TRIGGER parent (scheduled) + a kept-TODO child pointing at it (cross-table)
        INSERT INTO tasks (id, title, assignee, task_type, schedule_cron, next_run_at) VALUES ('par-trig','Weekly job','lynox','scheduled','0 9 * * 1','2020-01-01T00:00:00.000Z');
        INSERT INTO tasks (id, title, assignee, parent_task_id) VALUES ('child-of-trig','Subtask','user','par-trig');
        -- a TODO parent + a TODO child (same-table link must be PRESERVED)
        INSERT INTO tasks (id, title, assignee) VALUES ('par-todo','Project','user');
        INSERT INTO tasks (id, title, assignee, parent_task_id) VALUES ('child-of-todo','Step','user','par-todo');
        -- a real v41 db also has pipeline_runs (v7); v44's orphan-purge needs it present.
        CREATE TABLE pipeline_runs (
          id TEXT PRIMARY KEY, manifest_name TEXT, status TEXT,
          manifest_json TEXT, step_count INTEGER,
          workflow_id TEXT, -- added in v41; v80 indexes it
          started_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
      `);
      raw.close();

      // Must NOT throw / nuke. If the FK aborts the migration, _openOrRecreate
      // renames the db and starts fresh → all four rows would vanish. This is the
      // core FK-safety regression the test guards, still fully relevant post-S3f.
      const h = new RunHistory(dbPath);
      // No TASK data loss: the 3 TODO rows all survived the full migration chain.
      expect(new Set(h.getTasks().map(t => t.id))).toEqual(new Set(['child-of-trig', 'par-todo', 'child-of-todo']));
      // par-trig moved to legacy `triggers` in v42; v44 (non-destructive, B1) KEEPS
      // that table, so par-trig is preserved there (the boot backfill relocates it to
      // engine.db). getTriggers reads engine.db (no store here) → empty until then.
      const db = (h as unknown as { db: { prepare(sql: string): { get(): unknown } } }).db;
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='triggers'").get()).toEqual({ name: 'triggers' });
      expect(h.getTriggers()).toEqual([]);
      // Cross-table parent ref nulled (the trigger parent is gone from `tasks`).
      expect(h.getTask('child-of-trig')!.parent_task_id).toBeNull();
      // Same-table TODO↔TODO link preserved.
      expect(h.getTask('child-of-todo')!.parent_task_id).toBe('par-todo');
      h.close();
    });
  });

  // Migration v43 widens pending_prompts.prompt_type to admit 'connect_mail' and
  // adds a payload_json column. SQLite can't ALTER a CHECK in place, so v43 DROPs
  // and recreates the table. The table is EPHEMERAL (expired on every cold boot),
  // so the drop is lossless. These tests boot a RunHistory on a real PRE-v43 db
  // and prove the recreate runs — the data-critical path that runs on existing
  // tenants — not just the post-migration API.
  describe('v43 migration — pending_prompts connect_mail widening', () => {
    /** Typed handle to the private db, same access the v42 tests use. */
    function rawDb(h: RunHistory): import('better-sqlite3').Database {
      return (h as unknown as { db: import('better-sqlite3').Database }).db;
    }

    it('(a) recreates pending_prompts so a connect_mail row + payload_json are accepted on a v42 db', () => {
      // Build a db at the PRE-v43 schema: schema_version=42 and a pending_prompts
      // table at the OLD shape — prompt_type CHECK admits only ask_user/ask_secret
      // and there is NO payload_json column. Seed one pending row so the
      // ephemeral-drop behaviour is observable.
      const dir = mkdtempSync(join(tmpdir(), 'lynox-hist-v43-'));
      tmpDirs.push(dir);
      const dbPath = join(dir, 'premig.db');
      const raw = new BetterSqlite3(dbPath);
      raw.exec(`
        CREATE TABLE pending_prompts (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          prompt_type TEXT NOT NULL CHECK(prompt_type IN ('ask_user','ask_secret')),
          question TEXT NOT NULL,
          options_json TEXT,
          secret_name TEXT,
          secret_key_type TEXT,
          answer TEXT,
          answer_saved INTEGER,
          status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','answered','expired')),
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          answered_at TEXT,
          expires_at TEXT NOT NULL,
          questions_json TEXT,
          partial_answers_json TEXT,
          answer_error TEXT,
          multi_select INTEGER
        );
        CREATE INDEX idx_pending_prompts_session ON pending_prompts(session_id, status);
        CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
        INSERT INTO schema_version (version) VALUES (42);
        -- a real v42 db has threads (created v22); v46 ALTERs it. Minimal stub for the v43 prompts-migration test.
        CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY);
        -- and thread_messages (created v22); v67 reads it (conversation_grants fill). Minimal stub.
        CREATE TABLE IF NOT EXISTS thread_messages (thread_id TEXT);
        -- a real v41 db also has runs (created v1); v48 ALTERs it (trigger_origin), v77 indexes its session_id. Minimal stub.
        CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, session_id TEXT);
        -- and run_tool_calls (created v1); v54 ALTERs it (connection stamp). Minimal stub.
        CREATE TABLE IF NOT EXISTS run_tool_calls (id TEXT PRIMARY KEY);
        -- and active_runs (created v33); v57 ALTERs it (created_by). Minimal stub.
        CREATE TABLE IF NOT EXISTS active_runs (run_id TEXT PRIMARY KEY);
        -- and tasks (created v1, rebuilt v42); v58 ALTERs it (created_by). Minimal stub.
        CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY);
        -- and pipeline_runs (created v7); v63 ALTERs it (workflow_grant_id, started_via). Minimal stub.
        CREATE TABLE IF NOT EXISTS pipeline_runs (id TEXT PRIMARY KEY, workflow_id TEXT); -- v80 indexes workflow_id
        INSERT INTO pending_prompts (id, session_id, prompt_type, question, status, expires_at)
          VALUES ('old-1','s-old','ask_user','old q','pending','2099-01-01T00:00:00.000Z');
      `);
      raw.close();

      // Boot RunHistory → runs the v43 migration (currentVersion 42 → 43). Must
      // NOT throw / rename the db to .corrupt.
      const h = new RunHistory(dbPath);
      const db = rawDb(h);

      // Version bumped (>=43 — tolerant of future migrations stacking on top).
      const ver = (db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v;
      expect(ver).toBeGreaterThanOrEqual(43);

      // Ephemeral drop: the pre-existing pending row did NOT survive (documented
      // behaviour — a pending prompt is bound to a severed SSE connection).
      const oldCount = (db.prepare("SELECT COUNT(*) AS c FROM pending_prompts WHERE id='old-1'").get() as { c: number }).c;
      expect(oldCount).toBe(0);

      // The CORE proof: a connect_mail row WITH payload_json now inserts. On the
      // old schema this throws — CHECK violation on prompt_type AND no such
      // column payload_json. Its success proves both DDL changes ran.
      expect(() => {
        db.prepare(
          `INSERT INTO pending_prompts (id, session_id, prompt_type, question, status, expires_at, payload_json)
           VALUES (?,?,?,?,?,?,?)`,
        ).run('cm-1', 's-cm', 'connect_mail', 'Connect mailbox?', 'pending', '2099-01-01T00:00:00.000Z', '{"id":"anna"}');
      }).not.toThrow();

      const row = db.prepare("SELECT prompt_type, payload_json FROM pending_prompts WHERE id='cm-1'").get() as { prompt_type: string; payload_json: string };
      expect(row.prompt_type).toBe('connect_mail');
      expect(JSON.parse(row.payload_json).id).toBe('anna');

      // The CHECK is widened, not removed — an unknown prompt_type is still rejected.
      expect(() => {
        db.prepare(
          `INSERT INTO pending_prompts (id, session_id, prompt_type, question, status, expires_at)
           VALUES (?,?,?,?,?,?)`,
        ).run('bogus-1', 's-x', 'totally_bogus', 'q', 'pending', '2099-01-01T00:00:00.000Z');
      }).toThrow();

      h.close();
    });
  });

  describe('getSpawnLink', () => {
    it('reads where a run was spawned from by its exact id, never a prefix', () => {
      const h = createHistory();
      const step = h.insertRun({ sessionId: 'wf-run-1', taskText: 'step', modelTier: 'balanced', modelId: 'm', runType: 'pipeline_step', spawnParentId: 'wf-run-1', spawnDepth: 1 });
      const child = h.insertRun({ sessionId: '', taskText: 'child', modelTier: 'balanced', modelId: 'm', spawnParentId: step, spawnDepth: 2 });
      expect(h.getSpawnLink(step)).toEqual({ run_type: 'pipeline_step', session_id: 'wf-run-1', spawn_parent_id: 'wf-run-1' });
      expect(h.getSpawnLink(child)).toEqual({ run_type: 'single', session_id: '', spawn_parent_id: step });
      expect(h.getSpawnLink(child.slice(0, 8))).toBeUndefined();
      expect(h.getSpawnLink('no-such-run')).toBeUndefined();
    });
  });

  // === A2 observability: pipeline_step run rows ===
  describe('pipeline_step observability overlay', () => {
    function insertCompleted(h: RunHistory, params: Parameters<RunHistory['insertRun']>[0], cost: number, createdAt?: string): string {
      const id = h.insertRun(params);
      h.updateRun(id, { tokensIn: 100, tokensOut: 50, costUsd: cost, durationMs: 10, status: 'completed' });
      if (createdAt) {
        (h as unknown as { db: import('better-sqlite3').Database }).db
          .prepare('UPDATE runs SET created_at = ? WHERE id = ?').run(createdAt, id);
      }
      return id;
    }

    it('a pipeline_step run NEVER moves spend/stats/usage aggregates (the billing invariant)', () => {
      const h = createHistory();
      const parent = insertCompleted(h, { sessionId: 's', taskText: 'real turn', modelTier: 'balanced', modelId: 'claude-sonnet-4-6' }, 0.10, '2026-04-10T12:00:00.000Z');

      const usageOpts = { startIso: '2026-04-01T00:00:00.000Z', endIso: '2026-05-01T00:00:00.000Z', source: 'calendar-month' as const, label: 'Apr' };
      const before = {
        stats: JSON.stringify(h.getStats()),
        costByDay: JSON.stringify(h.getCostByDay(3650)),
        costByModel: JSON.stringify(h.getCostByModel()),
        usage: JSON.stringify(h.getUsageSummary(usageOpts)),
      };

      // A real, completed, costly pipeline_step row — exactly what the runner writes.
      insertCompleted(h, {
        sessionId: parent, taskText: 'step-1', modelTier: 'balanced', modelId: 'claude-sonnet-4-6',
        runType: 'pipeline_step', spawnParentId: parent, spawnDepth: 1,
      }, 0.05, '2026-04-10T12:00:05.000Z');

      const after = {
        stats: JSON.stringify(h.getStats()),
        costByDay: JSON.stringify(h.getCostByDay(3650)),
        costByModel: JSON.stringify(h.getCostByModel()),
        usage: JSON.stringify(h.getUsageSummary(usageOpts)),
      };

      expect(after.stats).toBe(before.stats);
      expect(after.costByDay).toBe(before.costByDay);
      expect(after.costByModel).toBe(before.costByModel);
      expect(after.usage).toBe(before.usage); // the GET /api/usage/summary billing surface
      h.close();
    });

    it('getSessionToolCalls excludes a pipeline_step row even when its session_id collides with a chat session', () => {
      const h = createHistory();
      const chat = h.insertRun({ sessionId: 'thread-1', taskText: 'turn', modelTier: 'balanced', modelId: 'm' });
      h.insertToolCall({ runId: chat, toolName: 'bash', inputJson: '{"command":"ls"}', outputJson: 'ok', durationMs: 1, sequenceOrder: 0 });
      // Worst case: a pipeline_step row sharing the chat session_id. The run_type
      // filter (not session_id) is what keeps its REPLAYED calls out of capture.
      const step = h.insertRun({ sessionId: 'thread-1', taskText: 'step', modelTier: 'balanced', modelId: 'm', runType: 'pipeline_step', spawnParentId: 'p', spawnDepth: 1 });
      h.insertToolCall({ runId: step, toolName: 'http', inputJson: '{"url":"x"}', outputJson: 'ok', durationMs: 1, sequenceOrder: 0 });

      expect(h.getSessionToolCalls('thread-1').map(c => c.tool_name)).toEqual(['bash']);
      h.close();
    });

    it('a step\'s tool calls ARE queryable under its own pipeline_step run id (run-detail view)', () => {
      const h = createHistory();
      const step = h.insertRun({ taskText: 'step', modelTier: 'balanced', modelId: 'm', runType: 'pipeline_step', spawnParentId: 'p', spawnDepth: 1 });
      h.insertToolCall({ runId: step, toolName: 'bash', inputJson: '{"command":"echo hi"}', outputJson: 'hi', durationMs: 5, sequenceOrder: 0 });
      h.insertToolCall({ runId: step, toolName: 'write_file', inputJson: '{"path":"/tmp/x"}', outputJson: '', durationMs: 3, sequenceOrder: 1 });

      const calls = h.getRunToolCalls(step);
      expect(calls.map(c => c.tool_name)).toEqual(['bash', 'write_file']);
      h.close();
    });

    it('does NOT surface as a phantom thread in getThreadAggregates (its non-empty run-id session would otherwise leak)', () => {
      const h = createHistory();
      const chat = h.insertRun({ sessionId: 'thread-1', taskText: 'turn', modelTier: 'balanced', modelId: 'm' });
      h.updateRun(chat, { costUsd: 0.01, status: 'completed' });
      const step = h.insertRun({ sessionId: 'pipeline-run-99', taskText: 'step', modelTier: 'balanced', modelId: 'm', runType: 'pipeline_step', spawnParentId: 'pipeline-run-99', spawnDepth: 1 });
      h.updateRun(step, { costUsd: 0.05, status: 'completed' });

      const threads = h.getThreadAggregates();
      expect(threads.map(t => t.sessionId)).toEqual(['thread-1']); // not 'pipeline-run-99'
      h.close();
    });

    it('getToolCallCountSince counts a pipeline_step call — the rate limit sees every recorded call', () => {
      // This used to assert the opposite, on the stated grounds that a workflow
      // step's calls were "unrecorded, so uncounted" and counting them would
      // retroactively tighten the limit. The premise was wrong: they WERE
      // recorded a second time, by the process-global `lynox:tool:end`
      // subscriber, onto whatever run the listening Session had open. The
      // exclusion was therefore not keeping step calls out of the count — it was
      // cancelling a double count.
      //
      // With the duplicate write gone, keeping the exclusion would have left
      // every workflow step's calls counted by nothing at all — a rate limit
      // silently un-enforced for a whole execution path. The two are one change.
      const h = createHistory();
      const chat = h.insertRun({ sessionId: 's', taskText: 't', modelTier: 'balanced', modelId: 'm' });
      h.insertToolCall({ runId: chat, toolName: 'http', inputJson: '{}', outputJson: 'ok', durationMs: 1, sequenceOrder: 0 });
      const step = h.insertRun({ taskText: 'step', modelTier: 'balanced', modelId: 'm', runType: 'pipeline_step', spawnParentId: 'p', spawnDepth: 1 });
      h.insertToolCall({ runId: step, toolName: 'http', inputJson: '{}', outputJson: 'ok', durationMs: 1, sequenceOrder: 0 });

      expect(h.getToolCallCountSince('http', 24)).toBe(2);
      h.close();
    });

    it('a spawned child\'s calls count toward the rate limit from the child\'s own run', () => {
      // The enforcement half of moving a child's calls onto its own row. A
      // spawn fan-out is exactly the shape that can outrun a limit — twenty
      // children issuing http_request in parallel — so the count must follow the
      // calls to wherever they are now attributed. A child run is `single`, not
      // `pipeline_step`, and is joined like any other.
      const h = createHistory();
      const parent = h.insertRun({ sessionId: 's', taskText: 't', modelTier: 'balanced', modelId: 'm' });
      h.insertToolCall({ runId: parent, toolName: 'http_request', inputJson: '{}', outputJson: 'ok', durationMs: 1, sequenceOrder: 0 });
      for (let i = 0; i < 5; i++) {
        const child = h.insertRun({ sessionId: 's', taskText: `child ${i}`, modelTier: 'fast', modelId: 'm', runType: 'single', spawnParentId: parent, spawnDepth: 1 });
        h.insertToolCall({ runId: child, toolName: 'http_request', inputJson: '{}', outputJson: 'ok', durationMs: 1, sequenceOrder: 0 });
      }

      expect(h.getToolCallCountSince('http_request', 24), 'the parent call plus all five children').toBe(6);
      h.close();
    });

    it('getRecentRuns hides pipeline_step from the general list, but an explicit session filter drills into them', () => {
      const h = createHistory();
      const chat = h.insertRun({ sessionId: 'thread-1', taskText: 'turn', modelTier: 'balanced', modelId: 'm' });
      h.updateRun(chat, { status: 'completed' });
      const step = h.insertRun({ sessionId: 'pipeline-run-1', taskText: 'step', modelTier: 'balanced', modelId: 'm', runType: 'pipeline_step', spawnParentId: 'pipeline-run-1', spawnDepth: 1 });
      h.updateRun(step, { status: 'completed' });

      const general = h.getRecentRuns(20);
      expect(general.map(r => r.id)).toContain(chat);
      expect(general.map(r => r.id)).not.toContain(step);

      // Run-detail drill-down by the pipeline run id still returns the step rows.
      const drill = h.getRecentRuns(20, 0, { sessionId: 'pipeline-run-1' });
      expect(drill.map(r => r.id)).toEqual([step]);
      h.close();
    });
  });

  /**
   * A delegated turn bills across several rows: the parent run plus one per
   * spawned child (and their children). The per-message cost line needs that
   * sum, so it does NOT understate a delegated answer — a measured thread
   * showed $0.38 for a turn that actually billed $0.4532.
   *
   * Reads `runs.spawn_parent_id` (written when the child row is inserted, on
   * the same path that later records its cost) rather than the `run_spawns`
   * table, which a separate subscription fills.
   */
  describe('getDescendantCostUsd', () => {
    it('sums every descendant, at any depth, but never the run itself', () => {
      const h = createHistory();
      // Cost and a terminal status are written together by every real writer
      // (spawn.ts / session.ts), and the aggregate excludes `running` rows.
      const parent = h.insertRun({ taskText: 'parent', modelTier: 'balanced', modelId: 'mistral-medium-2604' });
      h.updateRun(parent, { costUsd: 0.3834, status: 'completed' });

      const child = h.insertRun({
        taskText: 'deep review', modelTier: 'deep', modelId: 'glm-5p2',
        spawnParentId: parent, spawnDepth: 1,
      });
      h.updateRun(child, { costUsd: 0.0698, status: 'completed' });

      const grandchild = h.insertRun({
        taskText: 'nested', modelTier: 'fast', modelId: 'ministral-8b-2512',
        spawnParentId: child, spawnDepth: 2,
      });
      h.updateRun(grandchild, { costUsd: 0.01, status: 'completed' });

      expect(h.getDescendantCostUsd(parent)).toBeCloseTo(0.0798, 6);
      // The child's own subtree, and a leaf with nothing under it.
      expect(h.getDescendantCostUsd(child)).toBeCloseTo(0.01, 6);
      expect(h.getDescendantCostUsd(grandchild)).toBe(0);
      h.close();
    });

    it('returns 0 for a run that delegated nothing', () => {
      const h = createHistory();
      const solo = h.insertRun({ taskText: 'solo', modelTier: 'balanced', modelId: 'claude-sonnet-4-6' });
      h.updateRun(solo, { costUsd: 0.12, status: 'completed' });
      expect(h.getDescendantCostUsd(solo)).toBe(0);
      h.close();
    });

    /**
     * The house invariant for every spend aggregate in this file, stated at
     * `getThreadTotals`: a `pipeline_step` must NEVER move one, and an in-flight
     * row is not spend yet. Neither is reachable from today's writers, but this
     * is the fifth aggregate over `cost_usd` and the first four all carry the
     * guards — an aggregate that quietly omits them is one writer away from
     * moving money.
     */
    it('excludes pipeline_step and still-running descendants, like every other spend aggregate', () => {
      const h = createHistory();
      const parent = h.insertRun({ taskText: 'parent', modelTier: 'balanced', modelId: 'm' });

      const done = h.insertRun({
        taskText: 'settled child', modelTier: 'deep', modelId: 'm',
        spawnParentId: parent, spawnDepth: 1,
      });
      h.updateRun(done, { costUsd: 0.07, status: 'completed' });

      // Still running: cost written but no terminal status.
      const inflight = h.insertRun({
        taskText: 'in flight', modelTier: 'fast', modelId: 'm',
        spawnParentId: parent, spawnDepth: 1,
      });
      h.updateRun(inflight, { costUsd: 0.05 });

      const step = h.insertRun({
        taskText: 'pipeline step', modelTier: 'fast', modelId: 'm',
        spawnParentId: parent, spawnDepth: 1, runType: 'pipeline_step',
      });
      h.updateRun(step, { costUsd: 0.11, status: 'completed' });

      // Only the settled, non-pipeline child counts — not 0.23.
      expect(h.getDescendantCostUsd(parent)).toBeCloseTo(0.07, 6);
      h.close();
    });

    it('ignores a sibling run that shares no spawn parent', () => {
      const h = createHistory();
      const parent = h.insertRun({ taskText: 'p', modelTier: 'balanced', modelId: 'm' });
      const unrelated = h.insertRun({ taskText: 'other turn', modelTier: 'balanced', modelId: 'm' });
      h.updateRun(unrelated, { costUsd: 9.99, status: 'completed' });
      expect(h.getDescendantCostUsd(parent)).toBe(0);
      h.close();
    });
  });
  /**
   * v71: what a run's footer counts. A request to an API with a cost is on the row of the call
   * that sent it, and a sub-agent's calls are on the sub-agent's own run, so the count walks the
   * spawn tree from the run itself down, at any status: a request a failed child sent went out.
   */
  describe('getApiCallsOfRun', () => {
    function call(h: RunHistory, runId: string, seq: number, apiCost?: CallApiCost): void {
      h.insertToolCall({ runId, toolName: 'http_request', inputJson: '{}', outputJson: '', durationMs: 1, sequenceOrder: seq, ...(apiCost !== undefined ? { apiCost } : {}) });
    }

    it('counts the run and every descendant, and sums the amounts known', () => {
      const h = createHistory();
      const parent = h.insertRun({ taskText: 'parent', modelTier: 'balanced', modelId: 'm' });
      call(h, parent, 0, { usd: 0.09, source: 'response' });
      call(h, parent, 1); // a call that sent no API request
      const child = h.insertRun({ taskText: 'child', modelTier: 'fast', modelId: 'm', spawnParentId: parent, spawnDepth: 1 });
      h.updateRun(child, { status: 'failed' });
      call(h, child, 0, { usd: 0.012, source: 'response' });
      const grandchild = h.insertRun({ taskText: 'grandchild', modelTier: 'fast', modelId: 'm', spawnParentId: child, spawnDepth: 2 });
      call(h, grandchild, 0, { usd: 0.09, source: 'response' });
      call(h, grandchild, 1, { usd: 0.09, source: 'response' });

      const sum = h.getApiCallsOfRun(parent);
      expect(sum.calls).toBe(4);
      expect(sum.usd).toBeCloseTo(0.282, 9);
      expect(sum).toMatchObject({ estimated: false, unpriced: 0 });
      // A child's own subtree only.
      expect(h.getApiCallsOfRun(child).calls).toBe(3);
      h.close();
    });

    it('says when an amount is a profile rate, and how many calls had none', () => {
      const h = createHistory();
      const run = h.insertRun({ taskText: 'run', modelTier: 'balanced', modelId: 'm' });
      call(h, run, 0, { usd: 0.09, source: 'response' });
      call(h, run, 1, { usd: 0.001, source: 'profile' });
      call(h, run, 2, { usd: null, source: 'none' });
      const sum = h.getApiCallsOfRun(run);
      expect(sum.calls).toBe(3);
      expect(sum.usd).toBeCloseTo(0.091, 9);
      expect(sum.estimated).toBe(true);
      expect(sum.unpriced).toBe(1);
      h.close();
    });

    it('is zero for a run that sent none', () => {
      const h = createHistory();
      const run = h.insertRun({ taskText: 'run', modelTier: 'balanced', modelId: 'm' });
      call(h, run, 0);
      expect(h.getApiCallsOfRun(run)).toEqual({ calls: 0, usd: 0, estimated: false, unpriced: 0 });
      h.close();
    });

    /**
     * v72: a workflow the chat's turn started. Its steps are `pipeline_step` runs under the
     * pipeline run, which names the chat run that started it; a nested workflow names the same
     * chat run, a workflow a sub-agent started names the sub-agent's run, and one a step's agent
     * started names the step's run.
     */
    it('counts the calls of the steps of every workflow the run or its sub-agents started, and no other', () => {
      const h = createHistory();
      const chat = h.insertRun({ taskText: 'chat', modelTier: 'balanced', modelId: 'm' });
      const step = (pipelineId: string): string =>
        h.insertRun({ sessionId: pipelineId, taskText: 'step', modelTier: '', modelId: '', runType: 'pipeline_step', spawnParentId: pipelineId, spawnDepth: 1 });
      const pipeline = (id: string, startedByRunId?: string, parentRunId?: string): void =>
        h.insertPipelineRun({ id, manifestName: 'wf', status: 'completed', manifestJson: '{}', ...(startedByRunId !== undefined ? { startedByRunId } : {}), ...(parentRunId !== undefined ? { parentRunId } : {}) });

      pipeline('wf-chat', chat);
      const chatStep = step('wf-chat');
      call(h, chatStep, 0, { usd: 0.05, source: 'response' });
      // A workflow nested in it (`parent_run_id`) carries the chat's run too.
      pipeline('wf-nested', chat, 'wf-chat');
      call(h, step('wf-nested'), 0, { usd: 0.02, source: 'profile' });
      // A workflow a step's agent started itself names the step's run.
      pipeline('wf-from-step', chatStep);
      call(h, step('wf-from-step'), 0, { usd: 0.04, source: 'response' });
      // A sub-agent that started a workflow: its own run is in the tree.
      const child = h.insertRun({ taskText: 'child', modelTier: 'fast', modelId: 'm', spawnParentId: chat, spawnDepth: 1 });
      pipeline('wf-child', child);
      const childStep = step('wf-child');
      call(h, childStep, 0, { usd: 0.01, source: 'response' });
      // A step's own sub-agent.
      const stepChild = h.insertRun({ taskText: 'step child', modelTier: 'fast', modelId: 'm', spawnParentId: childStep, spawnDepth: 2 });
      call(h, stepChild, 0, { usd: 0.03, source: 'response' });
      // Not this chat's: a workflow another run started, and one no chat started.
      const other = h.insertRun({ taskText: 'other chat', modelTier: 'balanced', modelId: 'm' });
      pipeline('wf-other', other);
      call(h, step('wf-other'), 0, { usd: 7, source: 'response' });
      pipeline('wf-schedule');
      call(h, step('wf-schedule'), 0, { usd: 9, source: 'response' });

      const sum = h.getApiCallsOfRun(chat);
      expect(sum.calls).toBe(5);
      expect(sum.usd).toBeCloseTo(0.15, 9);
      expect(sum.estimated).toBe(true);
      expect(h.getApiCallsOfRun(other).calls).toBe(1);
      h.close();
    });

    it('stores the cost on the row, and refuses a negative amount or an unknown source', () => {
      const h = createHistory();
      const run = h.insertRun({ taskText: 'run', modelTier: 'balanced', modelId: 'm' });
      call(h, run, 0, { usd: 0.09, source: 'response' });
      const row = h.getDb().prepare('SELECT api_cost_usd, api_cost_source FROM run_tool_calls WHERE run_id = ?').get(run);
      expect(row).toEqual({ api_cost_usd: 0.09, api_cost_source: 'response' });
      expect(() => call(h, run, 1, { usd: -0.01, source: 'response' })).toThrow(/CHECK/);
      expect(() => call(h, run, 2, { usd: 0.01, source: 'model' as never })).toThrow(/CHECK/);
      h.close();
    });
  });

  describe('deleteAllData (GDPR Art. 17)', () => {
    it('empties a table added AFTER this method was written — the set comes from sqlite_master, not a list', () => {
      const h = createHistory();
      const db = h.getDb();
      // A stand-in for the next migration's table. A hand-maintained list would
      // have to be told about it; the enumeration must not need to be.
      db.exec("CREATE TABLE future_table (id TEXT PRIMARY KEY, note TEXT); INSERT INTO future_table VALUES ('r1', 'personal');");
      const runId = h.insertRun({ taskText: 'a prompt', modelTier: 'balanced', modelId: 'm' });
      h.updateRun(runId, { responseText: 'an answer' });

      h.deleteAllData();

      expect((db.prepare('SELECT COUNT(*) AS n FROM future_table').get() as { n: number }).n).toBe(0);
      expect(db.prepare('SELECT task_text, response_text FROM runs').all()).toEqual([]);
      h.close();
    });

    it('keeps exactly the migration ledger and the backfill marker, and puts the global scope back', () => {
      const h = createHistory();
      const db = h.getDb();
      const versionsBefore = (db.prepare('SELECT COUNT(*) AS n FROM schema_version').get() as { n: number }).n;
      const markerBefore = db.prepare('SELECT id, done FROM model_provenance_backfill_marker').all();
      expect(versionsBefore, 'fixture guard').toBeGreaterThan(0);
      expect(markerBefore, 'fixture guard').toHaveLength(1);
      db.prepare("INSERT INTO scopes (id, type, name, parent_id) VALUES ('ctx-1', 'context', 'A client', 'global')").run();

      h.deleteAllData();

      expect((db.prepare('SELECT COUNT(*) AS n FROM schema_version').get() as { n: number }).n).toBe(versionsBefore);
      expect(db.prepare('SELECT id, done FROM model_provenance_backfill_marker').all()).toEqual(markerBefore);
      // The user's scope is gone; the seeded one is back, so a new child scope's
      // foreign key still resolves.
      expect(db.prepare('SELECT id FROM scopes').all()).toEqual([{ id: 'global' }]);
      expect(() => db.prepare("INSERT INTO scopes (id, type, name, parent_id) VALUES ('ctx-2', 'context', 'B', 'global')").run()).not.toThrow();
      h.close();
    });
  });
});

describe('history.db v58 — who created a to-do', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs.length = 0; });

  it('adds an empty created_by to a populated tasks table, so every older to-do reads as the owner\'s', () => {
    // A v57 database: the current schema with v58's column and version taken back out.
    const dir = mkdtempSync(join(tmpdir(), 'lynox-mig58-'));
    dirs.push(dir);
    const path = join(dir, 'history.db');
    const before = new RunHistory(path);
    before.insertTask({ id: 'old1', title: 'kept' });
    before.getDb().exec(dropDeletedChatGuardDdl()); before.getDb().exec('ALTER TABLE deleted_threads DROP COLUMN cleanup_json; DELETE FROM schema_version WHERE version >= 58; DROP INDEX idx_runs_client_key; ALTER TABLE runs DROP COLUMN client_author; ALTER TABLE runs DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN author; ALTER TABLE run_tool_calls DROP COLUMN api_cost_source; DROP INDEX idx_pipeline_runs_started_by; ALTER TABLE pipeline_runs DROP COLUMN started_by_run_id; ALTER TABLE run_tool_calls DROP COLUMN api_cost_usd; ALTER TABLE tasks DROP COLUMN created_by; ALTER TABLE pending_prompts DROP COLUMN closed_reason; ALTER TABLE pending_prompts DROP COLUMN mandate_id; ALTER TABLE pipeline_runs DROP COLUMN workflow_grant_id; ALTER TABLE pipeline_runs DROP COLUMN started_via; ALTER TABLE pipeline_runs DROP COLUMN origin_thread_id; DROP INDEX IF EXISTS idx_run_tool_calls_connection_grant; ALTER TABLE run_tool_calls DROP COLUMN tool_use_id; ALTER TABLE run_tool_calls DROP COLUMN grant_id; ALTER TABLE pending_prompts DROP COLUMN answered_mandate_id; ALTER TABLE pending_prompts DROP COLUMN answered_by; ALTER TABLE run_tool_calls DROP COLUMN is_error; ALTER TABLE run_tool_calls DROP COLUMN contract_state; ALTER TABLE run_tool_calls DROP COLUMN contract_grant_id; ALTER TABLE run_tool_calls DROP COLUMN lift_grant_id; ALTER TABLE run_tool_calls DROP COLUMN lift_entry; ALTER TABLE run_tool_calls DROP COLUMN filing; ALTER TABLE run_tool_calls DROP COLUMN approval_id;');
    before.close();

    const after = new RunHistory(path);
    try {
      expect(after.getDb().prepare('SELECT id, title, created_by FROM tasks').get()).toEqual({ id: 'old1', title: 'kept', created_by: null });
      expect((after.getDb().prepare('SELECT MAX(version) v FROM schema_version').get() as { v: number }).v).toBe(84);
    } finally { after.close(); }
  });
});

describe('history.db v59 — why a question was closed', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs.length = 0; });

  it('adds an empty closed_reason to a populated pending_prompts table', () => {
    // A v58 database: the current schema with v59\'s column and version taken back out.
    const dir = mkdtempSync(join(tmpdir(), 'lynox-mig59-'));
    dirs.push(dir);
    const path = join(dir, 'history.db');
    const before = new RunHistory(path);
    before.getDb().prepare("INSERT INTO pending_prompts (id, session_id, prompt_type, question, expires_at) VALUES ('p-old', 's1', 'ask_user', 'q', '2099-01-01T00:00:00.000Z')").run();
    before.getDb().exec(dropDeletedChatGuardDdl()); before.getDb().exec('ALTER TABLE deleted_threads DROP COLUMN cleanup_json; DELETE FROM schema_version WHERE version >= 59; DROP INDEX idx_runs_client_key; ALTER TABLE runs DROP COLUMN client_author; ALTER TABLE runs DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN author; ALTER TABLE run_tool_calls DROP COLUMN api_cost_source; DROP INDEX idx_pipeline_runs_started_by; ALTER TABLE pipeline_runs DROP COLUMN started_by_run_id; ALTER TABLE run_tool_calls DROP COLUMN api_cost_usd; ALTER TABLE pending_prompts DROP COLUMN closed_reason; ALTER TABLE pending_prompts DROP COLUMN mandate_id; ALTER TABLE pipeline_runs DROP COLUMN workflow_grant_id; ALTER TABLE pipeline_runs DROP COLUMN started_via; ALTER TABLE pipeline_runs DROP COLUMN origin_thread_id; DROP INDEX IF EXISTS idx_run_tool_calls_connection_grant; ALTER TABLE run_tool_calls DROP COLUMN tool_use_id; ALTER TABLE run_tool_calls DROP COLUMN grant_id; ALTER TABLE pending_prompts DROP COLUMN answered_mandate_id; ALTER TABLE pending_prompts DROP COLUMN answered_by; ALTER TABLE run_tool_calls DROP COLUMN is_error; ALTER TABLE run_tool_calls DROP COLUMN contract_state; ALTER TABLE run_tool_calls DROP COLUMN contract_grant_id; ALTER TABLE run_tool_calls DROP COLUMN lift_grant_id; ALTER TABLE run_tool_calls DROP COLUMN lift_entry; ALTER TABLE run_tool_calls DROP COLUMN filing; ALTER TABLE run_tool_calls DROP COLUMN approval_id;');
    before.close();

    const after = new RunHistory(path);
    try {
      expect(after.getDb().prepare("SELECT id, status, closed_reason FROM pending_prompts WHERE id = 'p-old'").get()).toEqual({ id: 'p-old', status: 'pending', closed_reason: null });
      expect((after.getDb().prepare('SELECT MAX(version) v FROM schema_version').get() as { v: number }).v).toBe(84);
    } finally { after.close(); }
  });
});

describe('history.db v60 — which mandate asked a question', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs.length = 0; });

  it('adds an empty mandate_id to a populated pending_prompts table', () => {
    // A v59 database: the current schema with v60's column and version taken back out.
    const dir = mkdtempSync(join(tmpdir(), 'lynox-mig60-'));
    dirs.push(dir);
    const path = join(dir, 'history.db');
    const before = new RunHistory(path);
    before.getDb().prepare("INSERT INTO pending_prompts (id, session_id, prompt_type, question, expires_at, created_by) VALUES ('p-old', 's1', 'ask_user', 'q', '2099-01-01T00:00:00.000Z', 'mandate:old@example.org')").run();
    before.getDb().exec(dropDeletedChatGuardDdl()); before.getDb().exec('ALTER TABLE deleted_threads DROP COLUMN cleanup_json; DELETE FROM schema_version WHERE version >= 60; DROP INDEX idx_runs_client_key; ALTER TABLE runs DROP COLUMN client_author; ALTER TABLE runs DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN author; ALTER TABLE run_tool_calls DROP COLUMN api_cost_source; DROP INDEX idx_pipeline_runs_started_by; ALTER TABLE pipeline_runs DROP COLUMN started_by_run_id; ALTER TABLE run_tool_calls DROP COLUMN api_cost_usd; ALTER TABLE pending_prompts DROP COLUMN mandate_id; ALTER TABLE pipeline_runs DROP COLUMN workflow_grant_id; ALTER TABLE pipeline_runs DROP COLUMN started_via; ALTER TABLE pipeline_runs DROP COLUMN origin_thread_id; DROP INDEX IF EXISTS idx_run_tool_calls_connection_grant; ALTER TABLE run_tool_calls DROP COLUMN tool_use_id; ALTER TABLE run_tool_calls DROP COLUMN grant_id; ALTER TABLE pending_prompts DROP COLUMN answered_mandate_id; ALTER TABLE pending_prompts DROP COLUMN answered_by; ALTER TABLE run_tool_calls DROP COLUMN is_error; ALTER TABLE run_tool_calls DROP COLUMN contract_state; ALTER TABLE run_tool_calls DROP COLUMN contract_grant_id; ALTER TABLE run_tool_calls DROP COLUMN lift_grant_id; ALTER TABLE run_tool_calls DROP COLUMN lift_entry; ALTER TABLE run_tool_calls DROP COLUMN filing; ALTER TABLE run_tool_calls DROP COLUMN approval_id;');
    before.close();

    const after = new RunHistory(path);
    try {
      expect(after.getDb().prepare("SELECT id, status, created_by, mandate_id FROM pending_prompts WHERE id = 'p-old'").get())
        .toEqual({ id: 'p-old', status: 'pending', created_by: 'mandate:old@example.org', mandate_id: null });
      expect((after.getDb().prepare('SELECT MAX(version) v FROM schema_version').get() as { v: number }).v).toBe(84);
    } finally { after.close(); }
  });
});

describe('history.db v65 — the grant a call went out under', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs.length = 0; });

  /** A v64 database holding one stamped call: the current schema with v65 taken back out. */
  function v64(): string {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-mig65-'));
    dirs.push(dir);
    const path = join(dir, 'history.db');
    const before = new RunHistory(path);
    const runId = before.insertRun({ taskText: 't', modelTier: 'balanced', modelId: 'm' });
    before.getDb().prepare(`INSERT INTO run_tool_calls (id, run_id, tool_name, input_json, output_json, duration_ms, sequence_order, connection_id, connection_created_at)
      VALUES ('c-old', ?, 'http_request', '{}', '', 1, 0, 'shop', '2026-01-01 00:00:00')`).run(runId);
    before.getDb().exec(dropDeletedChatGuardDdl()); before.getDb().exec('ALTER TABLE deleted_threads DROP COLUMN cleanup_json; DELETE FROM schema_version WHERE version >= 65; DROP INDEX idx_runs_client_key; ALTER TABLE runs DROP COLUMN client_author; ALTER TABLE runs DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN author; ALTER TABLE run_tool_calls DROP COLUMN api_cost_source; DROP INDEX idx_pipeline_runs_started_by; ALTER TABLE pipeline_runs DROP COLUMN started_by_run_id; ALTER TABLE run_tool_calls DROP COLUMN api_cost_usd; DROP INDEX IF EXISTS idx_run_tool_calls_connection_grant; ALTER TABLE run_tool_calls DROP COLUMN tool_use_id; ALTER TABLE run_tool_calls DROP COLUMN grant_id; ALTER TABLE pending_prompts DROP COLUMN answered_mandate_id; ALTER TABLE pending_prompts DROP COLUMN answered_by; ALTER TABLE run_tool_calls DROP COLUMN is_error; ALTER TABLE run_tool_calls DROP COLUMN contract_state; ALTER TABLE run_tool_calls DROP COLUMN contract_grant_id; ALTER TABLE run_tool_calls DROP COLUMN lift_grant_id; ALTER TABLE run_tool_calls DROP COLUMN lift_entry; ALTER TABLE run_tool_calls DROP COLUMN filing; ALTER TABLE run_tool_calls DROP COLUMN approval_id;');
    before.close();
    return path;
  }

  it('adds an empty grant_id to stamped calls written before it, and the index on (connection_id, grant_id)', () => {
    const after = new RunHistory(v64());
    try {
      expect(after.getDb().prepare("SELECT connection_id, grant_id FROM run_tool_calls WHERE id = 'c-old'").get())
        .toEqual({ connection_id: 'shop', grant_id: null });
      const cols = (after.getDb().prepare("SELECT name FROM pragma_index_info('idx_run_tool_calls_connection_grant') ORDER BY seqno").all() as { name: string }[]).map((r) => r.name);
      expect(cols).toEqual(['connection_id', 'grant_id']);
      expect((after.getDb().prepare('SELECT MAX(version) v FROM schema_version').get() as { v: number }).v).toBe(84);
    } finally { after.close(); }
  });

  it('opens again without re-running it, and keeps a stamped grant (a restart)', () => {
    const path = v64();
    const first = new RunHistory(path);
    const runId = first.insertRun({ taskText: 't', modelTier: 'balanced', modelId: 'm' });
    first.insertToolCall({ runId, toolName: 'http_request', inputJson: '{}', outputJson: '', durationMs: 1, sequenceOrder: 0, connectionId: 'shop', grantId: 'g-1' });
    first.close();
    const second = new RunHistory(path);
    try {
      expect(second.getRunToolCalls(runId)[0]!.grant_id).toBe('g-1');
      expect((second.getDb().prepare('SELECT COUNT(*) n FROM schema_version WHERE version = 65').get() as { n: number }).n).toBe(1);
    } finally { second.close(); }
  });

  it('takes a call from code that predates it, which names no grant_id, as unknown (a downgrade)', () => {
    const db = new RunHistory(v64());
    try {
      const runId = db.insertRun({ taskText: 't', modelTier: 'balanced', modelId: 'm' });
      // The v64 INSERT, column for column.
      db.getDb().prepare(`INSERT INTO run_tool_calls (id, run_id, tool_name, input_json, output_json, duration_ms, sequence_order, connection_id, connection_created_at)
        VALUES ('c-down', ?, 'http_request', '{}', '', 1, 0, 'shop', NULL)`).run(runId);
      expect(db.getDb().prepare("SELECT grant_id FROM run_tool_calls WHERE id = 'c-down'").get()).toEqual({ grant_id: null });
    } finally { db.close(); }
  });
});

describe('history.db v66 — the tool_use block a call row records', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs.length = 0; });

  /** A v65 database holding one stamped call: the current schema with v66 taken back out. */
  function v65(): string {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-mig66-'));
    dirs.push(dir);
    const path = join(dir, 'history.db');
    const before = new RunHistory(path);
    const runId = before.insertRun({ taskText: 't', modelTier: 'balanced', modelId: 'm' });
    before.getDb().prepare(`INSERT INTO run_tool_calls (id, run_id, tool_name, input_json, output_json, duration_ms, sequence_order, connection_id, connection_created_at, grant_id)
      VALUES ('c-old', ?, 'http_request', '{}', '', 1, 0, 'shop', '2026-01-01 00:00:00', 'g-1')`).run(runId);
    before.getDb().exec(dropDeletedChatGuardDdl()); before.getDb().exec('ALTER TABLE deleted_threads DROP COLUMN cleanup_json; DELETE FROM schema_version WHERE version >= 66; DROP INDEX idx_runs_client_key; ALTER TABLE runs DROP COLUMN client_author; ALTER TABLE runs DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN author; ALTER TABLE run_tool_calls DROP COLUMN api_cost_source; DROP INDEX idx_pipeline_runs_started_by; ALTER TABLE pipeline_runs DROP COLUMN started_by_run_id; ALTER TABLE run_tool_calls DROP COLUMN api_cost_usd; ALTER TABLE run_tool_calls DROP COLUMN tool_use_id; ALTER TABLE pending_prompts DROP COLUMN answered_mandate_id; ALTER TABLE pending_prompts DROP COLUMN answered_by; ALTER TABLE run_tool_calls DROP COLUMN is_error; ALTER TABLE run_tool_calls DROP COLUMN contract_state; ALTER TABLE run_tool_calls DROP COLUMN contract_grant_id; ALTER TABLE run_tool_calls DROP COLUMN lift_grant_id; ALTER TABLE run_tool_calls DROP COLUMN lift_entry; ALTER TABLE run_tool_calls DROP COLUMN filing; ALTER TABLE run_tool_calls DROP COLUMN approval_id;');
    before.close();
    return path;
  }

  it('adds an empty tool_use_id to calls written before it and keeps their stamp (no backfill)', () => {
    const after = new RunHistory(v65());
    try {
      expect(after.getDb().prepare("SELECT connection_id, grant_id, tool_use_id FROM run_tool_calls WHERE id = 'c-old'").get())
        .toEqual({ connection_id: 'shop', grant_id: 'g-1', tool_use_id: null });
      expect((after.getDb().prepare('SELECT MAX(version) v FROM schema_version').get() as { v: number }).v).toBe(84);
    } finally { after.close(); }
  });

  it('opens again without re-running it, and keeps a recorded id (a restart)', () => {
    const path = v65();
    const first = new RunHistory(path);
    const runId = first.insertRun({ taskText: 't', modelTier: 'balanced', modelId: 'm' });
    first.insertToolCall({ runId, toolName: 'http_request', inputJson: '{}', outputJson: '', durationMs: 1, sequenceOrder: 0, toolUseId: 'tu-1' });
    first.close();
    const second = new RunHistory(path);
    try {
      expect(second.getRunToolCalls(runId)[0]!.tool_use_id).toBe('tu-1');
      expect((second.getDb().prepare('SELECT COUNT(*) n FROM schema_version WHERE version = 66').get() as { n: number }).n).toBe(1);
    } finally { second.close(); }
  });

  it('stores a call that names no tool_use id as NULL (the place is unknown)', () => {
    const db = new RunHistory(v65());
    try {
      const runId = db.insertRun({ taskText: 't', modelTier: 'balanced', modelId: 'm' });
      db.insertToolCall({ runId, toolName: 'bash', inputJson: '{}', outputJson: '', durationMs: 1, sequenceOrder: 0 });
      expect(db.getRunToolCalls(runId)[0]!.tool_use_id).toBeNull();
    } finally { db.close(); }
  });
});

describe('history.db v68 — who answered a question', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs.length = 0; });

  /** A v67 database holding one answered question: the current schema with v68 taken back out. */
  function v67(): string {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-mig67-'));
    dirs.push(dir);
    const path = join(dir, 'history.db');
    const before = new RunHistory(path);
    before.getDb().prepare(`INSERT INTO pending_prompts (id, session_id, prompt_type, question, answer, status, answered_at, expires_at)
      VALUES ('p-old', 's-1', 'ask_user', 'Which list?', 'B', 'answered', '2026-10-01 10:00:00', '2026-10-01 11:00:00')`).run();
    before.getDb().exec(dropDeletedChatGuardDdl()); before.getDb().exec('ALTER TABLE deleted_threads DROP COLUMN cleanup_json; DELETE FROM schema_version WHERE version >= 68; DROP INDEX idx_runs_client_key; ALTER TABLE runs DROP COLUMN client_author; ALTER TABLE runs DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN client_key; ALTER TABLE thread_messages DROP COLUMN author; ALTER TABLE run_tool_calls DROP COLUMN api_cost_source; DROP INDEX idx_pipeline_runs_started_by; ALTER TABLE pipeline_runs DROP COLUMN started_by_run_id; ALTER TABLE run_tool_calls DROP COLUMN api_cost_usd; ALTER TABLE pending_prompts DROP COLUMN answered_mandate_id; ALTER TABLE pending_prompts DROP COLUMN answered_by; ALTER TABLE run_tool_calls DROP COLUMN is_error; ALTER TABLE run_tool_calls DROP COLUMN contract_state; ALTER TABLE run_tool_calls DROP COLUMN contract_grant_id; ALTER TABLE run_tool_calls DROP COLUMN lift_grant_id; ALTER TABLE run_tool_calls DROP COLUMN lift_entry; ALTER TABLE run_tool_calls DROP COLUMN filing; ALTER TABLE run_tool_calls DROP COLUMN approval_id;');
    before.close();
    return path;
  }

  const cols = (db: RunHistory): Array<{ name: string; notnull: number; dflt_value: unknown }> =>
    db.getDb().prepare('PRAGMA table_info(pending_prompts)').all() as Array<{ name: string; notnull: number; dflt_value: unknown }>;

  it('exists on a fresh database, nullable and without a default', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-mig67-fresh-'));
    dirs.push(dir);
    const db = new RunHistory(join(dir, 'history.db'));
    try {
      for (const name of ['answered_by', 'answered_mandate_id']) {
        expect(cols(db).find((c) => c.name === name), name).toMatchObject({ notnull: 0, dflt_value: null });
      }
    } finally { db.close(); }
  });

  it('adds both columns empty to a question answered before it (no backfill) and keeps its answer', () => {
    const after = new RunHistory(v67());
    try {
      expect(after.getDb().prepare("SELECT answer, status, answered_by, answered_mandate_id FROM pending_prompts WHERE id = 'p-old'").get())
        .toEqual({ answer: 'B', status: 'answered', answered_by: null, answered_mandate_id: null });
      expect((after.getDb().prepare('SELECT MAX(version) v FROM schema_version').get() as { v: number }).v).toBe(84);
    } finally { after.close(); }
  });

  it('opens again without re-running it, and keeps who answered (a restart)', async () => {
    const path = v67();
    const first = new RunHistory(path);
    const { PromptStore } = await import('./prompt-store.js');
    const id = new PromptStore(first.getDb()).insertAskUser('s-2', 'Which list?');
    expect(new PromptStore(first.getDb()).answerUser(id, 'B', { kind: 'mandate', email: 'eva@example.invalid', mandateId: 'grant-1' })).toBe(true);
    first.close();
    const second = new RunHistory(path);
    try {
      expect(second.getDb().prepare('SELECT answered_by, answered_mandate_id FROM pending_prompts WHERE id = ?').get(id))
        .toEqual({ answered_by: 'mandate:eva@example.invalid', answered_mandate_id: 'grant-1' });
      expect((second.getDb().prepare('SELECT COUNT(*) n FROM schema_version WHERE version = 68').get() as { n: number }).n).toBe(1);
    } finally { second.close(); }
  });
});

describe('RunHistory.getPipelineRunWorkflows — the workflows above a run', () => {
  const dirs: string[] = [];
  const open: RunHistory[] = [];
  function history(): RunHistory {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-run-chain-'));
    dirs.push(dir);
    const h = new RunHistory(join(dir, 'h.db'));
    open.push(h);
    return h;
  }
  afterEach(() => {
    for (const h of open) { try { h.close(); } catch { /* already closed */ } }
    open.length = 0;
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    dirs.length = 0;
  });
  const run = (h: RunHistory, id: string, extra: { workflowId?: string; parentRunId?: string } = {}): void =>
    h.insertPipelineRun({ id, manifestName: id, status: 'completed', manifestJson: '{}', ...extra });

  it('names the workflow of the run at the top for a nested run and the run below it, and its own next to it', () => {
    const h = history();
    run(h, 'top', { workflowId: 'wf-top' });
    run(h, 'child', { parentRunId: 'top' });
    run(h, 'grandchild', { parentRunId: 'child', workflowId: 'wf-inner' });
    const got = h.getPipelineRunWorkflows(['top', 'child', 'grandchild']);
    expect(got.get('top')).toEqual(['wf-top']);
    expect(got.get('child')).toEqual(['wf-top']);
    expect(got.get('grandchild')).toEqual(['wf-inner', 'wf-top']);
  });

  it('has no entry for a chat id, nor for a run with no workflow above it', () => {
    const h = history();
    run(h, 'bare');
    run(h, 'bare-child', { parentRunId: 'bare' });
    const got = h.getPipelineRunWorkflows(['bare', 'bare-child', 'chat-1']);
    expect([...got.keys()]).toEqual([]);
  });

  it('reads an empty parent as none: such a run is the top and names its own workflow', () => {
    const h = history();
    run(h, 'empty-parent', { parentRunId: '', workflowId: 'wf-own' });
    expect(h.getPipelineRunWorkflows(['empty-parent']).get('empty-parent')).toEqual(['wf-own']);
  });

  it('answers null for a run whose parent is not recorded, and for a run below it', () => {
    const h = history();
    run(h, 'orphan', { parentRunId: 'gone', workflowId: 'wf-own' });
    run(h, 'below-orphan', { parentRunId: 'orphan' });
    const got = h.getPipelineRunWorkflows(['orphan', 'below-orphan']);
    expect(got.get('orphan')).toBeNull();
    expect(got.get('below-orphan')).toBeNull();
  });

  it('answers null for two runs that name each other as parent, and returns', () => {
    const h = history();
    run(h, 'a', { parentRunId: 'b', workflowId: 'wf-a' });
    run(h, 'b', { parentRunId: 'a' });
    const got = h.getPipelineRunWorkflows(['a', 'b']);
    expect(got.get('a')).toBeNull();
    expect(got.get('b')).toBeNull();
  });

  it('answers null for a chain of parents deeper than its limit, and the workflow for one at the limit', () => {
    const h = history();
    run(h, 'r0', { workflowId: 'wf-deep' });
    for (let i = 1; i <= PIPELINE_RUN_CHAIN_LIMIT + 1; i++) run(h, `r${i}`, { parentRunId: `r${i - 1}` });
    const got = h.getPipelineRunWorkflows([`r${PIPELINE_RUN_CHAIN_LIMIT}`, `r${PIPELINE_RUN_CHAIN_LIMIT + 1}`]);
    expect(got.get(`r${PIPELINE_RUN_CHAIN_LIMIT}`)).toEqual(['wf-deep']);
    expect(got.get(`r${PIPELINE_RUN_CHAIN_LIMIT + 1}`)).toBeNull();
  });

  it('keeps an index on the workflow of a pipeline run, and adds it to a database from before it', () => {
    const h = history();
    const indexes = (db: BetterSqlite3.Database): string[] => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'pipeline_runs'").all() as Array<{ name: string }>).map((r) => r.name);
    expect(indexes(h.getDb())).toContain('idx_pipeline_runs_workflow');
    const path = h.getDb().name;
    h.getDb().exec('DROP INDEX idx_pipeline_runs_workflow; ALTER TABLE deleted_threads DROP COLUMN cleanup_json; DELETE FROM schema_version WHERE version >= 80;');
    h.close();
    const again = new RunHistory(path);
    open.push(again);
    expect(indexes(again.getDb())).toContain('idx_pipeline_runs_workflow');
    expect((again.getDb().prepare('SELECT MAX(version) v FROM schema_version').get() as { v: number }).v).toBe(84);
  });
});

describe('history.db v79 — which run with no chat saved an artifact version', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs.length = 0; });
  const RUN = '6c1d3f0e-8a2b-4c5d-9e7f-0a1b2c3d4e5f';
  const fresh = (): { h: RunHistory; path: string } => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-artifact-run-'));
    dirs.push(dir);
    const path = join(dir, 'history.db');
    return { h: new RunHistory(path), path };
  };

  it('upgrades a v78 store: the table arrives empty, notes then hold, and a second start changes nothing', () => {
    const { h: before, path } = fresh();
    const run = before.insertRun({ sessionId: 'thread-a', taskText: 'kept', modelTier: 'sonnet', modelId: 'm' });
    before.getDb().exec('DROP INDEX idx_artifact_run_refs_run; DROP TABLE artifact_run_refs; ALTER TABLE deleted_threads DROP COLUMN cleanup_json; DELETE FROM schema_version WHERE version >= 79;');
    before.close();
    const raw = new BetterSqlite3(path);
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'artifact_run_refs'").get()).toBeUndefined();
    expect((raw.prepare('SELECT MAX(version) v FROM schema_version').get() as { v: number }).v).toBe(78);
    raw.close();

    const shape = (h: RunHistory): unknown => ({
      columns: (h.getDb().prepare("SELECT name FROM pragma_table_info('artifact_run_refs') ORDER BY cid").all() as Array<{ name: string }>).map((c) => c.name),
      index: h.getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_artifact_run_refs_run'").get(),
      rows: (h.getDb().prepare('SELECT COUNT(*) n FROM artifact_run_refs').get() as { n: number }).n,
      version: (h.getDb().prepare('SELECT MAX(version) v FROM schema_version').get() as { v: number }).v,
      versions: (h.getDb().prepare('SELECT COUNT(*) n FROM schema_version WHERE version = 79').get() as { n: number }).n,
      run: (h.getDb().prepare('SELECT task_text IS NOT NULL AS kept FROM runs WHERE id = ?').get(run) as { kept: number }).kept,
    });
    const after = new RunHistory(path);
    const first = shape(after);
    expect(first).toEqual({ columns: ['artifact_id', 'version', 'run_id', 'content_sha256', 'at'], index: { name: 'idx_artifact_run_refs_run' }, rows: 0, version: 84, versions: 1, run: 1 });
    expect(after.getArtifactRun('a1b2c3d4', 1, 'text')).toBeUndefined();
    after.close();
    const again = new RunHistory(path);
    try { expect(shape(again)).toEqual(first); } finally { again.close(); }
  });

  it('reads a note for its version and exact text only, and a save with no run clears it', () => {
    const { h } = fresh();
    try {
      h.recordArtifactRun('a1b2c3d4', 1, RUN, 'the text');
      expect(h.getArtifactRun('a1b2c3d4', 1, 'the text')).toBe(RUN);
      expect(h.getArtifactRun('a1b2c3d4', 2, 'the text')).toBeUndefined();
      expect(h.getArtifactRun('a1b2c3d4', 1, 'the text, edited')).toBeUndefined();
      expect(h.getArtifactRun('e5f6a7b8', 1, 'the text')).toBeUndefined();
      h.recordArtifactRun('a1b2c3d4', 1, undefined, 'the text');
      expect(h.getArtifactRun('a1b2c3d4', 1, 'the text')).toBeUndefined();
    } finally { h.close(); }
  });

  it('deleting a run deletes the notes of the runs it started, and no other', () => {
    const { h } = fresh();
    try {
      const parent = h.insertRun({ sessionId: 'thread-a', taskText: 'parent', modelTier: 'sonnet', modelId: 'm' });
      h.getDb().prepare(`INSERT INTO pipeline_runs (id, manifest_name, status, manifest_json, parent_run_id) VALUES (?, 'wf', 'completed', '{}', ?), ('wf-kept', 'wf', 'completed', '{}', NULL)`).run(RUN, parent);
      h.recordArtifactRun('a1b2c3d4', 1, RUN, 'by the nested run');
      h.recordArtifactRun('e5f6a7b8', 1, 'wf-kept', 'by another run');
      expect(h.deleteRun(parent)).toBe(true);
      expect(h.getArtifactRun('a1b2c3d4', 1, 'by the nested run')).toBeUndefined();
      expect(h.getArtifactRun('e5f6a7b8', 1, 'by another run')).toBe('wf-kept');
    } finally { h.close(); }
  });
});

describe('RunHistory without its workflow store', () => {
  it('reads every workflow as foreign when echoed into a chat, since it cannot tell', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-hist-'));
    const h = new RunHistory(join(dir, 'test.db'));
    try {
      expect(h.workflowReadsForeign('wf-any')).toBe(true);
    } finally { h.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
