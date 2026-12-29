import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { EngineDb } from './engine-db.js';
import { RunHistory } from './run-history.js';
import { AgentMemoryDb } from './agent-memory-db.js';
import { MailStateDb } from '../integrations/mail/state.js';
import { EXPORT_TABLES, type ExportedStore } from './export-tables.js';
import { DATA_DIR_INVENTORY } from './data-dir-inventory.js';
import { CONTAINER_KEYS, addCarriedIds, type CarriedIds } from './export-archive.js';

/** A column name that may hold the id of a chat or a list job. */
const ID_LIKE = /thread|session|chat|bulk|run(_id)?$/i;

const RUN = 'the id of a run, named in the runs list of the archive';
const TIME = 'a time, not an id';

/** Every id-like exported column that does not name a chat or a list job, and what it holds. */
const NOT_CONTAINER_KEYS: Readonly<Record<string, string>> = {
  'engine.db knowledge_entries.source_run_id': RUN,
  'engine.db knowledge_entries.source_thread_deleted_at': TIME,
  'engine.db entry_sources.run_id': RUN,
  'engine.db entry_sources.thread_deleted_at': TIME,
  'engine.db memories.source_run_id': RUN,
  'engine.db artifacts.created_in_run_id': RUN,
  'engine.db workflows.source_run_id': RUN,
  'engine.db workflows.created_from_chat': 'a flag, not an id',
  'engine.db triggers.last_run_id': RUN,
  'engine.db triggers.created_from_chat': 'a flag, not an id',
  'engine.db triggers.last_escalation_chat_kind': 'a kind of chat, not an id',
  'engine.db bulk_runs.source_run_id': RUN,
  'engine.db inbound_events.run_id': 'the run a delivery started, named in the runs list of the archive',
  'engine.db audit_log.plan_run': 'the key a plan shares with its rows, not a list job',
  'history.db run_tool_calls.run_id': RUN,
  'history.db run_spawns.parent_run_id': RUN,
  'history.db run_spawns.child_run_id': RUN,
  'history.db wire_snapshots.run_id': RUN,
  'history.db pipeline_runs.parent_run_id': RUN,
  'history.db pipeline_runs.started_by_run_id': RUN,
  'history.db pipeline_step_results.pipeline_run_id': 'a workflow run, named in the workflow_runs list of the archive',
  'history.db processes.source_run_id': RUN,
  'history.db advisor_suggestions.run_id': RUN,
  'history.db compaction_events.run_id': RUN,
  'history.db pending_prompts.hand_run': RUN,
  'history.db pre_approval_sets.run_id': RUN,
  'history.db pre_approval_events.run_id': RUN,
  'history.db security_events.run_id': RUN,
  'history.db artifact_run_refs.run_id': RUN,
  'agent-memory.db memories.source_run_id': RUN,
  'agent-memory.db memories.source_thread_deleted_at': TIME,
  'mail-state.db inbox_items.thread_key': 'a mail thread, not a chat',
  'mail-state.db inbox_thread_messages.thread_key': 'a mail thread, not a chat',
  'mail-state.db mail_followups.thread_key': 'a mail thread, not a chat',
  'mail-state.db inbox_rules.run_id': RUN,
  'mail-state.db inbox_user_action_log.bulk_id': 'one action over many mails, not a list job',
};

/** The stores whose schema this test builds; datastore.db holds only the owner's own tables. */
const CENSUS_STORES = ['engine.db', 'history.db', 'agent-memory.db', 'mail-state.db'] as const;

describe('the columns the archive reads "still carried" from', () => {
  let dir = '';
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ''; });

  function schemas(): Map<string, Database.Database> {
    dir = mkdtempSync(join(tmpdir(), 'lynox-archive-keys-'));
    new EngineDb(join(dir, 'engine.db')).close();
    new RunHistory(join(dir, 'history.db'), null).close();
    new AgentMemoryDb(join(dir, 'agent-memory.db')).close();
    new MailStateDb({ path: join(dir, 'mail-state.db') }).close();
    return new Map(CENSUS_STORES.map((s) => [s, new Database(join(dir, s), { readonly: true })]));
  }

  it('covers every exported store that is not the owner\'s own tables', () => {
    const exported = DATA_DIR_INVENTORY.filter((e) => e.kind === 'sqlite' && e.export.by === 'include').map((e) => e.name);
    expect(exported.filter((s) => s !== 'datastore.db').sort()).toEqual([...CENSUS_STORES].sort());
  });

  it('names every exported column that may hold a chat or list job id, as a key or as something else', () => {
    const dbs = schemas();
    const unexplained: string[] = [];
    const seen = new Set<string>();
    try {
      for (const store of CENSUS_STORES) {
        const db = dbs.get(store)!;
        for (const table of Object.keys(EXPORT_TABLES[store as ExportedStore].include)) {
          const cols = (db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>).map((c) => c.name);
          const keys = CONTAINER_KEYS[store]?.[table];
          const keyed = new Set([...(keys?.thread ?? []), ...(keys?.bulk_run ?? [])]);
          for (const col of cols) {
            const name = `${store} ${table}.${col}`;
            if (keyed.has(col)) { seen.add(name); continue; }
            if (!ID_LIKE.test(col)) continue;
            if (NOT_CONTAINER_KEYS[name] === undefined) unexplained.push(name);
            else seen.add(name);
          }
        }
      }
    } finally {
      for (const db of dbs.values()) db.close();
    }
    expect(unexplained).toEqual([]);
    // Each declared key and each explanation names a column that exists and is exported.
    const declared = [
      ...Object.entries(CONTAINER_KEYS).flatMap(([store, tables]) => Object.entries(tables).flatMap(([table, k]) => [...(k.thread ?? []), ...(k.bulk_run ?? [])].map((c) => `${store} ${table}.${c}`))),
      ...Object.keys(NOT_CONTAINER_KEYS),
    ];
    expect(declared.filter((d) => !seen.has(d))).toEqual([]);
  });

  it('reads a carried id from every declared key column', () => {
    const dbs = schemas();
    for (const db of dbs.values()) db.close();
    for (const store of CENSUS_STORES) {
      const tables = CONTAINER_KEYS[store];
      if (tables === undefined) continue;
      for (const [table, k] of Object.entries(tables)) {
        for (const [kind, col] of [...(k.thread ?? []).map((c) => ['thread', c] as const), ...(k.bulk_run ?? []).map((c) => ['bulk_run', c] as const)]) {
          // One row with only this column set, in a table with the declared columns and no other.
          const mem = new Database(':memory:');
          const all = [...new Set([...(k.thread ?? []), ...(k.bulk_run ?? [])])];
          mem.exec(`CREATE TABLE "${table}" (${all.map((c) => `"${c}" TEXT`).join(', ')})`);
          mem.prepare(`INSERT INTO "${table}" ("${col}") VALUES ('x-${col}')`).run();
          const into: CarriedIds = { threads: new Set(), bulkRuns: new Set() };
          addCarriedIds(mem, store, into);
          mem.close();
          expect({ store, table, col, ids: [...(kind === 'thread' ? into.threads : into.bulkRuns)] }).toEqual({ store, table, col, ids: [`x-${col}`] });
        }
      }
    }
  });

  it('fails a read rather than reading nothing when a declared column is missing', () => {
    const mem = new Database(':memory:');
    mem.exec('CREATE TABLE bulk_host_probes (host TEXT)');
    expect(() => addCarriedIds(mem, 'engine.db', { threads: new Set(), bulkRuns: new Set() })).toThrow();
    mem.close();
  });
});
