/**
 * The containment record (`containment.ts`, engine.db v40): its table on a fresh and on an
 * upgraded database, written once and never changed, read fail-closed; a bulk run contained in
 * the transaction that inserts it, from its planning chat or from the run it undoes; and the
 * memory guards and the end-of-turn capture that read it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { BulkLedger, type PlannedTarget } from './bulk-ledger.js';
import { runBulkEffect, type TargetWriter } from './bulk-apply.js';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { Containment, ContainedRunTargetError, chatIsContained, containedRefusal, containedThreadStates, threadIsContained } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import { createToolContext } from './tool-context.js';
import { bulkPlanTool, bulkPlanAnswer } from '../tools/builtin/bulk.js';

const CP_ENV = {
  LYNOX_MANAGED_CONTROL_PLANE_URL: 'https://cp.example.invalid',
  LYNOX_MANAGED_INSTANCE_ID: 'inst-1',
  LYNOX_HTTP_SECRET: 's',
};

let dir: string;
let engineDb: EngineDb;
let containment: Containment;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-contained-'));
  engineDb = new EngineDb(join(dir, 'engine.db'), '');
  containment = new Containment(engineDb.getDb(), null);
});
afterEach(() => {
  engineDb.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const rows = (db: Database.Database = engineDb.getDb()): { container_kind: string; container_id: string; kind: string; connection_id: string }[] =>
  db.prepare('SELECT container_kind, container_id, kind, connection_id FROM contained ORDER BY container_kind, container_id, connection_id').all() as never;

describe('the contained table (v40)', () => {
  it('exists on a fresh database', () => {
    expect(rows()).toEqual([]);
    containment.contain({ kind: 'thread', id: 't1' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
    expect(rows()).toEqual([{ container_kind: 'thread', container_id: 't1', kind: 'api', connection_id: 'shop-acme' }]);
  });

  it('is created on a database upgraded from v39, which keeps its rows', () => {
    const path = join(dir, 'old.db');
    new EngineDb(path, '').close();
    const raw = new Database(path);
    raw.exec(`ALTER TABLE keyword_cards DROP COLUMN candidates_json; ALTER TABLE keyword_cards DROP COLUMN rounds_json; ALTER TABLE keyword_cards DROP COLUMN fanout_json; DROP INDEX IF EXISTS idx_bulk_runs_planning_thread; ALTER TABLE bulk_runs DROP COLUMN planning_thread_id; DROP INDEX IF EXISTS idx_bulk_runs_created_by; DROP TABLE IF EXISTS planner_origin; ALTER TABLE bulk_runs DROP COLUMN target_collection_id; ALTER TABLE triggers DROP COLUMN last_agent_run_id; ALTER TABLE inbound_events DROP COLUMN limit_kind; ALTER TABLE bulk_targets DROP COLUMN target_image_shared; ALTER TABLE bulk_targets DROP COLUMN target_parent; ALTER TABLE bulk_targets DROP COLUMN target_image_of; ALTER TABLE bulk_targets DROP COLUMN target_image_n; ALTER TABLE bulk_runs DROP COLUMN judge_model; ALTER TABLE bulk_targets DROP COLUMN unwritten_fields; ALTER TABLE bulk_targets DROP COLUMN target_handle; ALTER TABLE triggers DROP COLUMN confirmed_hosts; ALTER TABLE triggers DROP COLUMN created_from_chat; ALTER TABLE workflows DROP COLUMN created_from_chat; ALTER TABLE workflows DROP COLUMN created_untrusted; ALTER TABLE bulk_targets DROP COLUMN unsourced_ack; ALTER TABLE bulk_targets DROP COLUMN source_numbers; ALTER TABLE bulk_runs DROP COLUMN metafield_types; ALTER TABLE bulk_runs DROP COLUMN purged_at; ALTER TABLE bulk_runs DROP COLUMN list_form; ALTER TABLE bulk_runs DROP COLUMN started_at; ALTER TABLE bulk_targets DROP COLUMN markup_key_hmac; ALTER TABLE bulk_targets DROP COLUMN markup_values; ALTER TABLE bulk_host_probes DROP COLUMN target_measured; ALTER TABLE audit_log DROP COLUMN target_named; ALTER TABLE triggers DROP COLUMN text_by_mandate_id; ALTER TABLE bulk_targets DROP COLUMN seen_at; ALTER TABLE bulk_runs DROP COLUMN first_approved_max; ALTER TABLE bulk_runs DROP COLUMN seen_confirmed_at; ALTER TABLE triggers DROP COLUMN text_by; ALTER TABLE bulk_runs DROP COLUMN markup_rule_version; ALTER TABLE bulk_runs DROP COLUMN stop_requested_at; ALTER TABLE bulk_runs DROP COLUMN planner_untrusted; ALTER TABLE bulk_runs DROP COLUMN planner_grants; ALTER TABLE bulk_targets DROP COLUMN before_grants; ALTER TABLE bulk_targets DROP COLUMN write_grants; ALTER TABLE triggers DROP COLUMN last_run_member_notes; ALTER TABLE bulk_runs DROP COLUMN phase_before_undo; DROP INDEX IF EXISTS idx_bulk_runs_superseded; ALTER TABLE bulk_runs DROP COLUMN superseded_by; ALTER TABLE triggers DROP COLUMN last_escalation_chat_kind; ALTER TABLE triggers DROP COLUMN last_escalation_thread_id; ALTER TABLE triggers DROP COLUMN last_escalation_case; ALTER TABLE bulk_targets DROP COLUMN refusal_detail; ALTER TABLE bulk_targets DROP COLUMN target_title; DROP INDEX IF EXISTS idx_rel_origin_memory; ALTER TABLE relationships DROP COLUMN origin_memory_id; ALTER TABLE triggers DROP COLUMN last_run_cause; DELETE FROM schema_version WHERE version >= 40; DROP INDEX IF EXISTS idx_audit_log_poll_fold; DROP INDEX IF EXISTS idx_audit_log_ts; ALTER TABLE audit_log DROP COLUMN poll_last; ALTER TABLE audit_log DROP COLUMN poll_count; ALTER TABLE bulk_targets DROP COLUMN link_domain; ALTER TABLE bulk_targets DROP COLUMN context_secret_field; ALTER TABLE bulk_targets DROP COLUMN context; ALTER TABLE bulk_targets DROP COLUMN host_rewrote; ALTER TABLE bulk_targets DROP COLUMN shop_added_markup; ALTER TABLE bulk_targets DROP COLUMN deselected_at; ALTER TABLE triggers DROP COLUMN paused_db_at; ALTER TABLE triggers DROP COLUMN covered_created_by; ALTER TABLE triggers DROP COLUMN covered_created_id; ALTER TABLE triggers DROP COLUMN covered_created_at; ALTER TABLE triggers DROP COLUMN covered_edited_by; ALTER TABLE triggers DROP COLUMN covered_edited_id; ALTER TABLE triggers DROP COLUMN covered_edited_at; ALTER TABLE triggers DROP COLUMN covered_at; ALTER TABLE workflows DROP COLUMN covered_created_by; ALTER TABLE workflows DROP COLUMN covered_created_id; ALTER TABLE workflows DROP COLUMN covered_created_at; ALTER TABLE workflows DROP COLUMN covered_edited_by; ALTER TABLE workflows DROP COLUMN covered_edited_id; ALTER TABLE workflows DROP COLUMN covered_edited_at; ALTER TABLE workflows DROP COLUMN covered_at; ALTER TABLE bulk_runs DROP COLUMN start_domains; ALTER TABLE triggers DROP COLUMN paused_at; ALTER TABLE triggers DROP COLUMN paused_due_at; ALTER TABLE triggers DROP COLUMN paused_for; ALTER TABLE triggers DROP COLUMN pause_noticed_at; DROP INDEX IF EXISTS idx_audit_log_plan_run; ALTER TABLE audit_log DROP COLUMN trail_form; ALTER TABLE audit_log DROP COLUMN plan_run; ALTER TABLE bulk_targets DROP COLUMN unknown_sends; ALTER TABLE bulk_runs DROP COLUMN list_last_id; ALTER TABLE triggers DROP COLUMN stamp_connections; DROP TABLE connection_records; DROP INDEX IF EXISTS idx_connections_trail_id; ALTER TABLE connections DROP COLUMN trail_id; ALTER TABLE connections DROP COLUMN first_grant_id; DROP TABLE approval_entries; DROP INDEX idx_triggers_route_token; ALTER TABLE triggers DROP COLUMN route_token_hash; DROP TABLE inbound_events; ALTER TABLE triggers DROP COLUMN created_mandate_id; ALTER TABLE triggers DROP COLUMN mandate_editor; ALTER TABLE triggers DROP COLUMN mandate_editor_id; ALTER TABLE triggers DROP COLUMN mandate_edited_at; ALTER TABLE workflows DROP COLUMN created_by; ALTER TABLE workflows DROP COLUMN created_mandate_id; ALTER TABLE workflows DROP COLUMN mandate_editor; ALTER TABLE workflows DROP COLUMN mandate_editor_id; ALTER TABLE workflows DROP COLUMN mandate_edited_at; ALTER TABLE bulk_runs DROP COLUMN unsent_tracked; ALTER TABLE bulk_targets DROP COLUMN found_unsent; ALTER TABLE bulk_targets DROP COLUMN read_connection_id; ALTER TABLE bulk_targets DROP COLUMN read_grant_id; ALTER TABLE bulk_targets DROP COLUMN write_connection_id; ALTER TABLE bulk_targets DROP COLUMN write_grant_id; ALTER TABLE bulk_runs DROP COLUMN first_connection_id; ALTER TABLE bulk_runs DROP COLUMN first_grant_id; DROP TRIGGER contained_written_once; DROP TABLE contained;
      INSERT INTO exact_marker (id, first_ok_at) VALUES (1, '2026-10-01 00:00:00');`);
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE name = 'contained'").get()).toBeUndefined();
    raw.close();
    const e = new EngineDb(path, '');
    try {
      expect((e.getDb().prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number }).v).toBe(117);
      expect(e.exactMarkerSet()).toBe(true);
      const c = new Containment(e.getDb(), null);
      c.contain({ kind: 'bulk_run', id: 'r1' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
      expect(c.isContained({ bulkRunId: 'r1' })).toBe(true);
      expect(() => e.getDb().prepare("UPDATE contained SET connection_id = 'x'").run()).toThrow(/written once/);
    } finally {
      e.close();
    }
  });

  it('keeps the first stamp: a second contain is no new row, and no UPDATE gets through', () => {
    containment.contain({ kind: 'thread', id: 't1' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
    // Backdated around the trigger, as an old row would be: the trigger is dropped and put back.
    const db = engineDb.getDb();
    db.exec("DROP TRIGGER contained_written_once; UPDATE contained SET first_at = '2026-01-01 00:00:00'; CREATE TRIGGER contained_written_once BEFORE UPDATE ON contained BEGIN SELECT RAISE(ABORT, 'contained rows are written once'); END;");
    containment.contain({ kind: 'thread', id: 't1' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
    expect(db.prepare('SELECT COUNT(*) AS n FROM contained').get()).toEqual({ n: 1 });
    expect(db.prepare('SELECT first_at FROM contained').get()).toEqual({ first_at: '2026-01-01 00:00:00' });
    expect(() => db.prepare("UPDATE contained SET first_at = datetime('now')").run()).toThrow(/written once/);
    expect(() => db.prepare("UPDATE contained SET container_id = 't2'").run()).toThrow(/written once/);
    // A second connection of the same thread is a row of its own.
    containment.contain({ kind: 'thread', id: 't1' }, { kind: 'api', connectionId: 'shop-other' }, 'acme.myshopify.com');
    expect(rows().map((r) => r.connection_id)).toEqual(['shop-acme', 'shop-other']);
  });

  it('the store has no way to remove or change a contained row, no source file updates a row, and only the erasure\'s scrub deletes a host row', () => {
    expect(Object.getOwnPropertyNames(Containment.prototype).sort()).toEqual(['attachRefusal', 'canContain', 'constructor', 'contain', 'containFromStamp', 'containFromThread', 'containedThreadIds', 'containedThreadsFor', 'engine', 'erasing', 'holds', 'holdsStamp', 'isContained', 'markOpen', 'namesConnection', 'scrubStoreHost', 'threadConnections', 'threadStates', 'writerStamp']);
    const SRC = fileURLToPath(new URL('..', import.meta.url));
    const sources = (d: string): string[] => readdirSync(d).flatMap((n) => {
      const p = join(d, n);
      return statSync(p).isDirectory() ? sources(p) : n.endsWith('.ts') && !n.endsWith('.test.ts') ? [p] : [];
    });
    const writers = sources(SRC)
      .filter((p) => /\b(DELETE\s+FROM|UPDATE|INSERT\s+(OR\s+\w+\s+)?INTO)\s+contained\b/i.test(readFileSync(p, 'utf-8')))
      .map((p) => relative(SRC, p).replace(/\\/g, '/'));
    // Only the module itself writes the table, and only by INSERT.
    expect(writers).toEqual(['core/containment.ts']);
    const own = readFileSync(join(SRC, 'core/containment.ts'), 'utf-8');
    expect(own).not.toMatch(/\b(DELETE\s+FROM|UPDATE)\s+contained\b/i);
    // The hosts beside it (v98): written by INSERT, here and by the migration that gave the rows
    // from before it theirs. One DELETE, in the erasure's scrub alone, which leaves each container
    // of the connection with the erased host as its only host row, the unknown host removed too;
    // never an UPDATE.
    const hostWriters = sources(SRC)
      .filter((p) => /\b(DELETE\s+FROM|UPDATE|INSERT\s+(OR\s+\w+\s+)?INTO)\s+contained_store_host\b/i.test(readFileSync(p, 'utf-8')))
      .map((p) => relative(SRC, p).replace(/\\/g, '/'))
      .sort();
    expect(hostWriters).toEqual(['core/containment.ts', 'core/engine-db.ts']);
    for (const f of hostWriters) expect(readFileSync(join(SRC, f), 'utf-8')).not.toMatch(/\bUPDATE\s+contained_store_host\b/i);
    expect(readFileSync(join(SRC, 'core/engine-db.ts'), 'utf-8')).not.toMatch(/\bDELETE\s+FROM\s+contained_store_host\b/i);
    const deletes = [...own.matchAll(/\bDELETE\s+FROM\s+contained_store_host\b/gi)].map((m) => m.index);
    expect(deletes).toHaveLength(1);
    const scrubAt = own.indexOf('async scrubStoreHost(');
    const scrubEnd = own.indexOf('private markOpen(', scrubAt);
    expect(scrubAt).toBeGreaterThan(-1);
    expect(deletes[0]).toBeGreaterThan(scrubAt);
    expect(deletes[0]).toBeLessThan(scrubEnd);
    // history.db's copy (`history-markers.ts`): written by INSERT in that module alone.
    const mirrorWriters = sources(SRC)
      .filter((p) => /\b(DELETE\s+FROM|UPDATE|INSERT\s+(OR\s+\w+\s+)?INTO)\s+(contained_threads|exact_marker_mirror)\b/i.test(readFileSync(p, 'utf-8')))
      .map((p) => relative(SRC, p).replace(/\\/g, '/'));
    expect(mirrorWriters).toEqual(['core/history-markers.ts']);
    expect(readFileSync(join(SRC, 'core/history-markers.ts'), 'utf-8')).not.toMatch(/\b(DELETE\s+FROM|UPDATE)\s+(contained_threads|exact_marker_mirror)\b/i);
  });
});

describe('isContained reads fail-closed', () => {
  it('a thread or a run with a row is contained, one without is not (control)', () => {
    containment.contain({ kind: 'thread', id: 't1' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
    containment.contain({ kind: 'bulk_run', id: 'r1' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
    expect(containment.isContained({ threadId: 't1' })).toBe(true);
    expect(containment.isContained({ bulkRunId: 'r1' })).toBe(true);
    expect(containment.isContained({ threadId: 't2' })).toBe(false);
    expect(containment.isContained({ bulkRunId: 'r2' })).toBe(false);
    // The kinds do not cross: a run id is not a thread id.
    expect(containment.isContained({ threadId: 'r1' })).toBe(false);
    expect(containment.isContained({ threadId: 't2', bulkRunId: 'r1' })).toBe(true);
  });

  it('no key is contained', () => {
    expect(containment.isContained({})).toBe(true);
    expect(containment.isContained({ threadId: '', bulkRunId: '' })).toBe(true);
  });

  it('a store that throws is contained', () => {
    const throwing = new Containment({ prepare: () => { throw new Error('disk I/O error'); } } as never, null);
    expect(throwing.isContained({ threadId: 't2' })).toBe(true);
    // A closed database too.
    const e = new EngineDb(join(dir, 'closed.db'), '');
    const c = new Containment(e.getDb(), null);
    e.close();
    expect(c.isContained({ threadId: 't2' })).toBe(true);
  });

  it('without a store: contained on a provisioned instance, not elsewhere', () => {
    expect(threadIsContained(null, 't1')).toBe(false);
    for (const [k, v] of Object.entries(CP_ENV)) vi.stubEnv(k, v);
    expect(threadIsContained(null, 't1')).toBe(true);
  });

  it('without a store: contained on a provisioned instance whose control-plane env is incomplete', () => {
    // A billing tier marks the instance provisioned; no control-plane URL or secret this boot.
    vi.stubEnv('LYNOX_BILLING_TIER', 'managed');
    expect(threadIsContained(null, 't1')).toBe(true);
  });
});

describe('threadStates tells a record from a failed read', () => {
  const sorted = (s: Set<string>): string[] => [...s].sort();
  const throwingDb = { prepare: () => { throw new Error('disk I/O error'); } } as never;

  it('a read that works: recorded threads contained, nothing unknown', () => {
    containment.contain({ kind: 'thread', id: 't1' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
    const s = containment.threadStates(['t1', 't2']);
    expect(sorted(s.contained)).toEqual(['t1']);
    expect(sorted(s.unknown)).toEqual([]);
  });

  it('a read that throws: every thread unknown, but one the history copy names stays contained', () => {
    const mirror = { has: (id: string) => id === 't1', threadIds: (ids: readonly string[]) => ids.filter((id) => id === 't1') };
    const s = new Containment(throwingDb, mirror as never).threadStates(['t1', 't2', 't3']);
    expect(sorted(s.contained)).toEqual(['t1']);
    expect(sorted(s.unknown)).toEqual(['t2', 't3']);
    expect(sorted(new Containment(throwingDb, null).threadStates(['t2']).unknown)).toEqual(['t2']);
  });

  it('a history copy whose read throws: a thread engine.db records stays known, any other is unknown', () => {
    containment.contain({ kind: 'thread', id: 't1' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
    const throwingMirror = { has: () => { throw new Error('x'); }, threadIds: () => { throw new Error('x'); } };
    const s = new Containment(engineDb.getDb(), throwingMirror as never).threadStates(['t1', 't2']);
    expect(sorted(s.contained)).toEqual(['t1']);
    expect(sorted(s.unknown)).toEqual(['t2']);
    // Enforced as contained, as isContained has it.
    const c = new Containment(engineDb.getDb(), throwingMirror as never);
    expect(c.containedThreadIds(['t2']).has('t2')).toBe(true);
    expect(c.isContained({ threadId: 't2' })).toBe(true);
    // No engine.db and an unreadable copy: unknown on a self-hosted instance too.
    expect(sorted(new Containment(null, throwingMirror as never).threadStates(['t2']).unknown)).toEqual(['t2']);
  });

  it('no engine.db: unknown on a provisioned instance, clear elsewhere', () => {
    expect(sorted(new Containment(null, null).threadStates(['t2']).unknown)).toEqual([]);
    vi.stubEnv('LYNOX_BILLING_TIER', 'managed');
    expect(sorted(new Containment(null, null).threadStates(['t2']).unknown)).toEqual(['t2']);
  });

  it('an empty id is contained, not unknown, as the refusals have it', () => {
    const s = new Containment(throwingDb, null).threadStates(['', 't2']);
    expect(sorted(s.contained)).toEqual(['']);
    expect(sorted(s.unknown)).toEqual(['t2']);
  });

  it('no store: unknown on a provisioned instance, clear elsewhere', () => {
    expect(sorted(containedThreadStates(null, ['t1']).unknown)).toEqual([]);
    expect(sorted(containedThreadStates(null, ['t1']).contained)).toEqual([]);
    vi.stubEnv('LYNOX_BILLING_TIER', 'managed');
    expect(sorted(containedThreadStates(null, ['t1']).unknown)).toEqual(['t1']);
  });

  it('enforcement is the union: containedThreadIds holds both, in every branch', () => {
    containment.contain({ kind: 'thread', id: 't1' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
    const stores = [containment, new Containment(throwingDb, null), new Containment(null, null)];
    for (const tier of [undefined, 'managed']) {
      if (tier !== undefined) vi.stubEnv('LYNOX_BILLING_TIER', tier);
      for (const c of stores) {
        const ids = ['t1', 't2', ''];
        const { contained, unknown } = c.threadStates(ids);
        expect(sorted(c.containedThreadIds(ids))).toEqual(sorted(new Set([...contained, ...unknown])));
        for (const id of ['t1', 't2']) expect(c.isContained({ threadId: id })).toBe(contained.has(id) || unknown.has(id));
      }
    }
  });
});

function agentIn(thread: { current?: string; origin?: string }, store: Containment | null = containment): never {
  const toolContext = createToolContext({});
  toolContext.containment = store;
  return { currentThreadId: thread.current, originThreadId: thread.origin, toolContext, principal: OWNER_PRINCIPAL } as never;
}

describe('the memory guards read the record', () => {
  it('refuse in a contained chat and in a child spawned from it, and not in another chat (control)', async () => {
    containment.contain({ kind: 'thread', id: 't1' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
    expect(containedRefusal(agentIn({ current: 't1' }))).toMatch(/^Not stored: this chat has read data through a store connection/);
    // A spawn_agent child or a workflow step: no thread of its own, the chat it runs for.
    expect(containedRefusal(agentIn({ origin: 't1' }))).not.toBeNull();
    expect(containedRefusal(agentIn({ current: 't2' }))).toBeNull();
    expect(containedRefusal(agentIn({}))).toBeNull();
    expect(chatIsContained(agentIn({ current: 't1' }))).toBe(true);
  });

  it('a store that throws refuses', () => {
    const throwing = new Containment({ prepare: () => { throw new Error('disk I/O error'); } } as never, null);
    // The same answer stands for a record that cannot be read, so it does not claim the chat read the store.
    expect(containedRefusal(agentIn({ current: 't2' }, throwing))).toMatch(/^Not stored: this chat has read data through a store connection, or this engine cannot read whether it has, /);
  });

  it('remember, memory_store and memory_update answer with it before they look at anything else', async () => {
    const { rememberTool, memoryBlockEditTool } = await import('../tools/builtin/knowledge.js');
    const { memoryStoreTool, memoryUpdateTool } = await import('../tools/builtin/memory.js');
    containment.contain({ kind: 'thread', id: 't1' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
    // The thread's private flag is off: the guard reads the containment record, not the flag.
    const threadStore = { getThread: () => ({ skip_extraction: 0 }) };
    for (const thread of [{ current: 't1' }, { origin: 't1' }]) {
      const agent = agentIn(thread) as unknown as { toolContext: { threadStore: unknown } };
      agent.toolContext.threadStore = threadStore;
      const answers = await Promise.all([
        rememberTool.handler({ text: 'x' } as never, agent as never),
        memoryBlockEditTool.handler({ block: 'profile', mode: 'append', new_text: 'x' } as never, agent as never),
        memoryStoreTool.handler({ namespace: 'knowledge', content: 'x' } as never, agent as never),
        memoryUpdateTool.handler({ namespace: 'knowledge', old_content: 'x', new_content: 'y' } as never, agent as never),
      ]);
      for (const a of answers) expect(a).toMatch(/^Not stored: this chat has read data through a store connection/);
    }
    // Control: another chat gets past the guard to the next check.
    const other = agentIn({ current: 't2' }) as unknown as { toolContext: { threadStore: unknown } };
    other.toolContext.threadStore = threadStore;
    expect(await rememberTool.handler({ text: 'x' } as never, other as never)).toBe('Durable memory is not enabled for this agent.');
  });

  it('every caller of privateThreadRefusal asks containedRefusal first, in the same expression', () => {
    const SRC = fileURLToPath(new URL('..', import.meta.url));
    let calls = 0;
    for (const f of ['tools/builtin/memory.ts', 'tools/builtin/knowledge.ts']) {
      for (const line of readFileSync(join(SRC, f), 'utf-8').split('\n')) {
        if (!/privateThreadRefusal\(agent\)/.test(line) || /^\s*(import|\*|\/\/)/.test(line)) continue;
        calls++;
        expect(line, `${f}: ${line.trim()}`).toMatch(/containedRefusal\(agent\) \?\? privateThreadRefusal\(agent\)/);
      }
    }
    expect(calls).toBe(5);
  });
});

describe('a bulk run is contained at its insert', () => {
  let ledger: BulkLedger;
  let mirrorDb: Database.Database;
  /** With history.db's copy: a chat contained here first gets the host the funnel checked. */
  let chats: Containment;
  beforeEach(() => {
    mirrorDb = new Database(':memory:');
    mirrorDb.exec(HISTORY_MARKERS_DDL);
    const mirror = new ContainmentMirror(mirrorDb);
    chats = new Containment(engineDb.getDb(), mirror);
    ledger = new BulkLedger(engineDb, mirror);
  });
  afterEach(() => { mirrorDb.close(); });

  const ACME = 'acme.myshopify.com';
  const X = { kind: 'api', connectionId: 'shop-acme' } as const;
  const targets = (): PlannedTarget[] => [0, 1].map((i) => ({ key: `k${String(i)}`, before: { absent: false, value: `v${String(i)}` }, after: `w${String(i)}` }));
  const external = (planningThread: string, host: string = ACME) => ledger.recordExternalPlan({
    createdBy: planningThread, planningThread, principal: OWNER_PRINCIPAL, host,
    targets: [{ key: `https://${host}/admin/api/2025-10/products/1.json`, after: { status: 'draft' } }],
    contract: { version: 1, grants: [] } as never,
  });
  const hostRows = (): unknown[] => engineDb.getDb()
    .prepare('SELECT container_kind, container_id, kind, connection_id, host FROM contained_store_host ORDER BY container_kind, container_id, connection_id, host').all();
  const runCount = (): unknown => engineDb.getDb().prepare('SELECT COUNT(*) AS n FROM bulk_runs').get();

  it('planned in a chat contained for its store: contained for that connection at that host, in one transaction with the run', () => {
    chats.contain({ kind: 'thread', id: 't1' }, X, ACME);
    const out = external('t1');
    if (!out.ok) throw new Error(out.reason);
    const id = out.status.id;
    expect(rows().filter((r) => r.container_kind === 'bulk_run')).toEqual([{ container_kind: 'bulk_run', container_id: id, kind: 'api', connection_id: 'shop-acme' }]);
    expect(hostRows().filter((r) => (r as { container_kind: string }).container_kind === 'bulk_run'))
      .toEqual([{ container_kind: 'bulk_run', container_id: id, kind: 'api', connection_id: 'shop-acme', host: ACME }]);
    // Control: a run planned in another chat is not contained.
    const free = ledger.recordDryRun({ createdBy: 't2', planningThread: 't2', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem', targets: targets() });
    expect(containment.isContained({ bulkRunId: free.id })).toBe(false);
  });

  it.each([
    ['the workspace', 'target', (): unknown => ledger.recordDryRun({ createdBy: 't1', planningThread: 't1', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem', targets: targets() })],
    ['a data store', 'target', (): unknown => ledger.recordDryRun({ createdBy: 't1', planningThread: 't1', principal: OWNER_PRINCIPAL, targetSystem: 'data_store', scope: 'mem', targets: targets(), targetCollection: 'c' })],
    ['another store host', 'target', (): unknown => external('t1', 'other.myshopify.com')],
  ])('the target lock refuses a plan of a contained chat into %s, and nothing of it stays', (_what, cause, plan) => {
    chats.contain({ kind: 'thread', id: 't1' }, X, ACME);
    let thrown: unknown;
    try { plan(); } catch (err) { thrown = err; }
    expect(thrown).toBeInstanceOf(ContainedRunTargetError);
    expect((thrown as ContainedRunTargetError).targetCause).toBe(cause);
    expect(runCount()).toEqual({ n: 0 });
    expect(rows().filter((r) => r.container_kind === 'bulk_run')).toEqual([]);
    expect(hostRows().filter((r) => (r as { container_kind: string }).container_kind === 'bulk_run')).toEqual([]);
  });

  it('refuses a plan of a chat contained for two connections, or at the host this engine does not know', () => {
    chats.contain({ kind: 'thread', id: 't2' }, X, ACME);
    chats.contain({ kind: 'thread', id: 't2' }, { kind: 'api', connectionId: 'shop-other' }, ACME);
    expect(() => external('t2')).toThrow(expect.objectContaining({ targetCause: 'connections' }) as Error);
    // A chat at the unknown host alone (one of before hosts were recorded) feeds no run.
    engineDb.getDb().prepare("INSERT INTO contained VALUES ('thread', 't3', 'api', 'shop-acme', datetime('now'))").run();
    engineDb.getDb().prepare("INSERT INTO contained_store_host VALUES ('thread', 't3', 'api', 'shop-acme', '?', datetime('now'))").run();
    expect(() => external('t3')).toThrow(expect.objectContaining({ targetCause: 'unknown_host' }) as Error);
    expect(runCount()).toEqual({ n: 0 });
  });

  it('a containment that cannot be read plans no run at all', () => {
    engineDb.getDb().exec('DROP TRIGGER contained_written_once; DROP TABLE contained;');
    expect(() => ledger.recordDryRun({ createdBy: 't1', planningThread: 't1', principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem', targets: targets() })).toThrow();
    expect(runCount()).toEqual({ n: 0 });
  });

  it('the list plans too', () => {
    chats.contain({ kind: 'thread', id: 't1' }, X, ACME);
    const out = ledger.recordExternalListPlan({
      createdBy: 't1', planningThread: 't1', principal: OWNER_PRINCIPAL, host: ACME,
      source: { form: 'shopify_products', after: { status: 'draft' } } as never,
      readContract: { version: 1, grants: [] } as never,
    });
    if (!out.ok) throw new Error(out.reason);
    expect(containment.isContained({ bulkRunId: out.status.id })).toBe(true);
    expect(() => ledger.recordExternalListPlan({
      createdBy: 't1', planningThread: 't1', principal: OWNER_PRINCIPAL, host: 'other.myshopify.com',
      source: { form: 'shopify_products', after: { status: 'draft' } } as never,
      readContract: { version: 1, grants: [] } as never,
    })).toThrow(ContainedRunTargetError);
  });

  it('bulk_plan from a spawned child, which has no thread of its own and plans with created_by NULL, contains the run through the chat it runs for', async () => {
    const HOST = 'shop.commerce.example';
    chats.contain({ kind: 'thread', id: 't1' }, X, HOST);
    const toolContext = createToolContext({});
    toolContext.containment = chats;
    toolContext.bulkLedger = ledger;
    const child = { currentThreadId: undefined, originThreadId: 't1', toolContext, principal: OWNER_PRINCIPAL };
    const answer = await bulkPlanAnswer({
      // The list form the planner knows today, at the host the chat read.
      target_system: 'http', target_host: HOST,
      source_list: { path: '/wp-json/wc/v3/products', after: { status: 'draft' } },
    }, child as never);
    expect(answer).toMatch(/^List dry run recorded/);
    const run = engineDb.getDb().prepare('SELECT id, created_by FROM bulk_runs').get() as { id: string; created_by: string | null };
    expect(run.created_by).toBeNull();
    expect(containment.isContained({ bulkRunId: run.id })).toBe(true);
  });

  it('bulk_plan answers a plan the lock refuses with its own refusal, and records nothing', async () => {
    chats.contain({ kind: 'thread', id: 't1' }, X, 'shop.commerce.example');
    const toolContext = createToolContext({});
    toolContext.containment = chats;
    toolContext.bulkLedger = ledger;
    const child = { currentThreadId: undefined, originThreadId: 't1', toolContext, principal: OWNER_PRINCIPAL };
    const answer = await bulkPlanAnswer({
      target_system: 'http', target_host: 'other.commerce.example',
      source_list: { path: '/wp-json/wc/v3/products', after: { status: 'draft' } },
    }, child as never);
    expect(answer).toMatch(/^Error: Not planned: this plan holds data a store chat read/);
    expect(runCount()).toEqual({ n: 0 });
  });

  it('an undo run inherits its source run\'s containment and hosts; an undo of an uncontained run is not contained (control)', async () => {
    const undoOf = async (containAt: string | null): Promise<{ runId: string; undoId: string }> => {
      const state = new Map<string, string>([['k0', 'v0'], ['k1', 'v1']]);
      const runId = ledger.recordDryRun({ createdBy: undefined, planningThread: undefined, principal: OWNER_PRINCIPAL, targetSystem: 'workspace', scope: 'mem', targets: targets() }).id;
      const approved = ledger.approve(runId, { checksum: ledger.computeChecksum(runId)!, maxTargets: 2 });
      if (!approved.ok) throw new Error(approved.reason);
      const writer: TargetWriter = {
        read: async (k) => ({ absent: false, value: state.get(k)! }),
        write: async (k, a) => { state.set(k, a.absent ? '' : String(a.value)); return 'ok'; },
      };
      await runBulkEffect(runId, 'bulk_apply', { ledger, trailFor: () => null, writerFor: () => writer });
      // Contained after it wrote, as an attach would contain it: what the undo copies.
      if (containAt !== null) containment.contain({ kind: 'bulk_run', id: runId }, X, containAt);
      const undo = ledger.planUndo(runId);
      if (!undo.ok) throw new Error(undo.reason);
      return { runId, undoId: undo.status.id };
    };
    const contained = await undoOf(ACME);
    expect(containment.isContained({ bulkRunId: contained.runId })).toBe(true);
    expect(rows().filter((r) => r.container_id === contained.undoId)).toEqual([
      { container_kind: 'bulk_run', container_id: contained.undoId, kind: 'api', connection_id: 'shop-acme' },
    ]);
    expect(hostRows().filter((r) => (r as { container_id: string }).container_id === contained.undoId)).toEqual([
      { container_kind: 'bulk_run', container_id: contained.undoId, kind: 'api', connection_id: 'shop-acme', host: ACME },
    ]);
    const free = await undoOf(null);
    expect(containment.isContained({ bulkRunId: free.undoId })).toBe(false);
  });
});

describe('the end-of-turn capture reads the record', () => {
  it('stands down in a chat a spawned child contained, with the chat agent\'s own flag off', async () => {
    const { Agent } = await import('./agent.js');
    const toolContext = createToolContext({});
    toolContext.containment = containment;
    const parent = Object.create(Agent.prototype) as { skipMemoryExtraction: boolean; currentThreadId: string; toolContext: unknown; memory: unknown; isInternalRun: boolean };
    parent.skipMemoryExtraction = false;
    parent.currentThreadId = 't1';
    parent.toolContext = toolContext;
    parent.memory = {};
    parent.isInternalRun = false;
    const gate = (): unknown => (parent as unknown as { _captureGate(): { suppressed: string | null } })._captureGate().suppressed;
    expect(gate()).toBeNull();
    // The child's request contains the chat it was spawned from: the parent's thread.
    containment.contain({ kind: 'thread', id: 't1' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
    expect(parent.skipMemoryExtraction).toBe(false);
    expect(gate()).toBe('extraction_off');
  });

  it('the legacy extraction reads the record when it returns, not when it starts', async () => {
    const { Agent } = await import('./agent.js');
    const maybeUpdate = vi.fn().mockResolvedValue(undefined);
    const agent = new Agent({ name: 'test', model: 'claude-sonnet-4-6', systemPrompt: 'SYS' });
    const inner = agent as unknown as { memory: unknown; toolContext: Record<string, unknown>; _captureAtTurnEnd(t: string): void };
    inner.memory = { maybeUpdate };
    inner.toolContext = { ...createToolContext({}), containment };
    agent.currentThreadId = 't1';
    inner._captureAtTurnEnd('a business fact');
    expect(maybeUpdate).toHaveBeenCalledTimes(1);
    const cancelled = maybeUpdate.mock.calls[0]?.[4] as () => boolean;
    expect(cancelled()).toBe(false);
    // A spawned child's request contains the chat while the extraction is out.
    containment.contain({ kind: 'thread', id: 't1' }, { kind: 'api', connectionId: 'shop-acme' }, 'acme.myshopify.com');
    expect(agent.skipMemoryExtraction).toBe(false);
    expect(cancelled()).toBe(true);
  });
});
