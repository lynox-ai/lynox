/**
 * Census of the engine.db tables a contained chat or run can leave rows in, held to the contained
 * sink registry (`contained-sinks.ts`). history.db has its own census (`connection-erasure.test.ts`:
 * every table and text column to the blanked or kept lists); this one is engine.db's.
 *
 * A table counts when a column carries a chat, run, session or container key: by its name
 * (`KEY_COLUMN`), or named in `KEYS_BY_VALUE` where the name does not show it. Each such table is
 * held either to the sinks that reach its rows, which the engine must register, or to a reason it
 * holds no content of a contained chat. A new table with such a key fails until someone decides
 * which. The census is by column NAME: a key under another name is not seen until it is added to
 * `KEYS_BY_VALUE`, and it does not check what a sink erases, only that the sink is registered.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EngineDb } from './engine-db.js';
import { Engine } from './engine.js';
import { reloadConfig } from './config.js';
import type { LynoxConfig } from '../types/index.js';

const KEY_COLUMN = /(^|_)(thread|run|session|container)(_id)?$/;

/** Keys a column name does not show: the table, the column, and what the column holds. */
const KEYS_BY_VALUE: Record<string, { column: string; holds: string }> = {
  threads: { column: 'id', holds: 'the chat id' },
  bulk_runs: { column: 'id', holds: 'the bulk run id' },
  approval_entries: { column: 'origin_json', holds: 'the run, root run, chat and plan the entry came from' },
  connection_records: { column: 'runs_active_json', holds: 'the runs still going at the record\'s first sweep, or [] as a mark that it was reported' },
  containment_erasures: { column: 'containers_json', holds: 'the chat and bulk run ids the erasure covers' },
  onboarding_flags: { column: 'value', holds: 'the onboarding chat id under knowledge_done' },
};

type Held = { readonly sinks: readonly string[]; readonly how: string } | { readonly reason: string };

/** Every engine.db table with such a key: the sinks that reach its rows, or why none needs to. */
const HELD: Record<string, Held> = {
  approval_entries: { sinks: ['approvals'], how: 'deletes the queued entries whose origin names an erased run, chat or plan' },
  artifacts: { reason: 'nothing writes this table: a report is a file of the artifact store, which artifacts-stamped erases' },
  audit_log: { sinks: ['audit-requests'], how: 'deletes the rows of the erased runs and bulk runs' },
  bulk_host_probes: { sinks: ['bulk-runs'], how: 'deletes the probes of the erased bulk runs' },
  bulk_runs: { sinks: ['bulk-runs'], how: 'deletes the erased bulk runs' },
  bulk_targets: { sinks: ['bulk-runs'], how: 'its rows go with their bulk run (ON DELETE CASCADE)' },
  contained: { reason: 'the ids-only record of which containers were contained: the erasure reads its ids from here and keeps it' },
  contained_store_host: { reason: 'the same record with the store host: ids, the connection and the host, no chat content' },
  containment_erasures: { reason: "the erasure's own record: the ids it covers and its steps, no chat content" },
  connection_records: { reason: "a connection erasure's own record: the ids of the runs it waits on, no chat content" },
  content_chats: { sinks: ['contained-plans'], how: 'its rows go with the plans and workflows one of the chats made and only they wrote; the links of a kept plan or workflow stay, and hide its words from every reader but the owner' },
  entry_sources: { sinks: ['memory-source', 'contained-knowledge'], how: 'marked as from a deleted chat; on a connection erasure the sources of the chats are removed' },
  inbound_events: { reason: 'webhook deliveries keyed by their trigger: run_id names the run a delivery started, and the delivered values are cleared by retention' },
  keyword_cards: { sinks: ['keyword-cards'], how: 'deletes the cards the chats proposed' },
  knowledge_entries: { sinks: ['memory-source', 'contained-knowledge'], how: 'marked as from a deleted chat; on a connection erasure rewritten to another source or deleted' },
  memories: { sinks: ['contained-knowledge'], how: 'the knowledge layer purges the memories the chats wrote' },
  onboarding_flags: { reason: 'the onboarding chat by id only' },
  pending_prompts: { reason: 'the questions live in history.db: the question store is opened only there, nothing writes this copy' },
  planner_origin: { reason: 'two chat ids and a time, written once' },
  subject_mints: { sinks: ['contained-knowledge', 'contained-subjects'], how: 'the mints of the chats are recorded, then reaped with the subjects they created' },
  thread_messages: { reason: 'the chats live in history.db: the chat store is opened only there, nothing writes this copy' },
  threads: { reason: 'the chats live in history.db: the chat store is opened only there, nothing writes this copy' },
  triggers: { sinks: ['bulk-triggers', 'contained-plans'], how: 'removes the triggers of the erased bulk runs and the plans one of the chats made and only they wrote; a kept plan stays, its words hidden from every reader but the owner' },
  workflows: { sinks: ['contained-plans'], how: 'removes the workflows one of the chats made and only they wrote, found through content_chats; a kept workflow stays, its words hidden from every reader but the owner' },
};

let dir: string;
let tables: Record<string, string[]>;
let registered: readonly string[];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'contained-sink-census-'));
  const db = new EngineDb(join(dir, 'engine.db'), '');
  const raw = db.getDb();
  const names = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((r) => r.name);
  tables = Object.fromEntries(names.map((t) => [t, (raw.prepare(`PRAGMA table_info("${t}")`).all() as Array<{ name: string }>).map((c) => c.name)]));
  db.close();
  // The sinks as the engine registers them, without starting it.
  const prev = process.env['LYNOX_DATA_DIR'];
  process.env['LYNOX_DATA_DIR'] = dir;
  reloadConfig();
  try {
    registered = new Engine({} as LynoxConfig).getContainedSinks().names();
  } finally {
    if (prev === undefined) delete process.env['LYNOX_DATA_DIR']; else process.env['LYNOX_DATA_DIR'] = prev;
    reloadConfig();
  }
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The tables of `tables` with a chat, run, session or container key, and the key columns. */
function keyedTables(of: Record<string, string[]>, byValue: typeof KEYS_BY_VALUE): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [t, cols] of Object.entries(of)) {
    const keys = cols.filter((c) => KEY_COLUMN.test(c));
    const extra = byValue[t];
    if (extra !== undefined && cols.includes(extra.column)) keys.push(extra.column);
    if (keys.length > 0) out[t] = keys;
  }
  return out;
}

describe('engine.db tables against the contained sink registry', () => {
  it('reads a key by its column name, and one named by value', () => {
    expect(keyedTables({ a: ['id', 'thread_id'], b: ['source_run_id', 'note'], c: ['session_id'], d: ['container_id'], e: ['plan_run'], f: ['id', 'title'], g: ['threads_seen', 'runner'] }, {}))
      .toEqual({ a: ['thread_id'], b: ['source_run_id'], c: ['session_id'], d: ['container_id'], e: ['plan_run'] });
    expect(keyedTables({ f: ['id', 'value'] }, { f: { column: 'value', holds: '' } })).toEqual({ f: ['value'] });
  });

  it('every column named by value is in its table', () => {
    const missing = Object.entries(KEYS_BY_VALUE).filter(([t, k]) => !(tables[t] ?? []).includes(k.column)).map(([t, k]) => `${t}.${k.column}`);
    expect(missing, 'a column KEYS_BY_VALUE names is gone: name where its key moved').toEqual([]);
  });

  it('every table with such a key is held to a sink or a reason, and nothing else is', () => {
    expect(Object.keys(HELD).sort(), 'a table with a chat, run, session or container key is not held: name the sink that reaches it, or why none needs to')
      .toEqual(Object.keys(keyedTables(tables, KEYS_BY_VALUE)).sort());
  });

  it('every sink a table is held to is registered by the engine', () => {
    const unregistered = Object.entries(HELD).flatMap(([t, h]) => ('sinks' in h ? h.sinks.filter((s) => !registered.includes(s)).map((s) => `${t}: ${s}`) : []));
    expect(registered.length).toBeGreaterThan(0);
    expect(unregistered, 'a table is held to a sink the engine does not register').toEqual([]);
  });

  it('every entry says how its sinks reach the rows, or why none needs to', () => {
    const empty = Object.entries(HELD).filter(([, h]) => ('sinks' in h ? h.sinks.length === 0 || h.how.trim() === '' : h.reason.trim() === '')).map(([t]) => t);
    expect(empty).toEqual([]);
  });
});
