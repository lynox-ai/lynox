/**
 * What the contained sinks erase, left out of every new backup and migration bundle
 * (`contained-copy.ts`). Real stores in a temp data dir: one contained chat and one contained bulk
 * run, one clean chat and one clean bulk run, in every store a sink deletes from. The backup and the
 * bundle carry nothing of the contained ones and everything of the clean ones, with the records
 * that the containers were contained.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { EngineDb, engineTextCodec } from './engine-db.js';
import { RunHistory } from './run-history.js';
import { AgentMemoryDb } from './agent-memory-db.js';
import { ThreadStore } from './thread-store.js';
import { PromptStore } from './prompt-store.js';
import { TriggerStore } from './trigger-store.js';
import { WorkflowStore } from './workflow-store.js';
import { KnowledgeStore } from './knowledge-store.js';
import { SubjectStore } from './subject-store.js';
import { MemoryGraphStore } from './memory-graph-store.js';
import { snapshotSqlite } from './sqlite-snapshot.js';
import { BackupManager } from './backup.js';
import { computeFileChecksum, verifyBackup } from './backup-verify.js';
import { decryptBuffer, deriveBackupKey } from './backup-crypto.js';
import { MigrationExporter } from './migration-export.js';
import { decryptChunk } from './migration-crypto.js';
import { _resetWorkspaceAccess } from './workspace-access.js';
import { ContainedSinkRegistry } from './contained-sinks.js';
import { eraseThreads, registerThreadContentSinks, threadErasureIds } from './thread-erasure.js';
import { registerStoreErasureSinks } from './store-erasure-sinks.js';
import { containedPlanRows, registerContainedGapSinks } from './contained-gap-sinks.js';
import { registerContainedKnowledgeSinks } from './contained-knowledge-sink.js';
import { recordErasedPlanIds, recordErasedWorkflowIds } from './erased-plans.js';
import { DATA_DIR_INVENTORY } from './data-dir-inventory.js';
import { Engine } from './engine.js';
import { reloadConfig } from './config.js';
import type { LynoxConfig } from '../types/index.js';
import {
  CONTAINED_COPY_TABLE, containedCopyGaps, containedLeftOutOf, copyEngine, liveStampedReportIds, notesKeptFor, stripContainedFromCopies, ledgersInDir, reportIdsInDir, type ContainedCopies,
} from './contained-copy.js';

/** Every value of a contained container carries this; no copy may hold it. */
const GONE = 'CONTAINED-';
/** Every value of a clean container carries this; every copy keeps it. */
const KEPT = 'CLEANVAL-';
const T1 = 'chat-in-store';
const T0 = 'chat-plain';
const B1 = 'bulk-in-store';
const B0 = 'bulk-plain';
const CONN = 'shop-1';
const LEDGER_S1 = 'merge-2026-12-01T00-00-00-000Z-aaa.json';
const LEDGER_S0 = 'merge-2026-12-01T00-00-00-000Z-bbb.json';

let dir = '';
let savedDataDir: string | undefined;
let savedVault: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-contained-copy-'));
  savedDataDir = process.env['LYNOX_DATA_DIR'];
  savedVault = process.env['LYNOX_VAULT_KEY'];
  delete process.env['LYNOX_VAULT_KEY'];
  _resetWorkspaceAccess();
});
afterEach(() => {
  if (savedDataDir === undefined) delete process.env['LYNOX_DATA_DIR']; else process.env['LYNOX_DATA_DIR'] = savedDataDir;
  if (savedVault === undefined) delete process.env['LYNOX_VAULT_KEY']; else process.env['LYNOX_VAULT_KEY'] = savedVault;
  _resetWorkspaceAccess();
  rmSync(dir, { recursive: true, force: true });
});

/** Inserts a row; the columns the schema requires and the call leaves out get a placeholder. */
function put(db: Database.Database, table: string, values: Record<string, string | number | null>): void {
  const cols = db.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string; notnull: number; dflt_value: unknown; pk: number; type: string }>;
  const row: Record<string, string | number | null> = { ...values };
  for (const c of cols) {
    if (row[c.name] !== undefined || c.notnull === 0 || c.dflt_value !== null) continue;
    row[c.name] = /INT|REAL/i.test(c.type) ? 0 : 'x';
  }
  const names = Object.keys(row);
  db.prepare(`INSERT INTO "${table}" (${names.map((n) => `"${n}"`).join(', ')}) VALUES (${names.map(() => '?').join(', ')})`).run(...names.map((n) => row[n]!));
}

/** The values of one container, tagged with `tag` (GONE or KEPT). */
interface Seed {
  thread: string;
  bulk: string;
  run: string;
  pipeline: string;
  tag: string;
  suffix: string;
}

const SEEDS: readonly Seed[] = [
  { thread: T1, bulk: B1, run: 'run-in-store', pipeline: 'pipe-in-store', tag: GONE, suffix: '1' },
  { thread: T0, bulk: B0, run: 'run-plain', pipeline: 'pipe-plain', tag: KEPT, suffix: '0' },
];

/** history.db at `path`: per seed a chat with a message, a run, a workflow run, a debug capture, a question; the contained chat's record. */
function seedHistory(path: string): void {
  const h = new RunHistory(path);
  try {
    const db = h.getDb();
    const threads = new ThreadStore(db);
    for (const s of SEEDS) {
      threads.createThread(s.thread, { title: `${s.tag}title` });
      put(db, 'thread_messages', { thread_id: s.thread, seq: 0, role: 'user', content_json: JSON.stringify(`${s.tag}message`) });
      put(db, 'runs', { id: s.run, session_id: s.thread, task_text: `${s.tag}task`, response_text: `${s.tag}answer` });
      put(db, 'pipeline_runs', { id: s.pipeline, origin_thread_id: s.thread, manifest_name: 'wf', status: 'done', manifest_json: JSON.stringify(`${s.tag}manifest`) });
      put(db, 'wire_snapshots', { run_id: s.run, turn_index: 0, user_message: `${s.tag}wire`, captured_at: 1 });
      put(db, 'pending_prompts', { id: `q-${s.suffix}`, session_id: s.thread, prompt_type: 'ask_user', question: `${s.tag}question`, expires_at: 9_999_999_999_999 });
    }
    put(db, 'contained_threads', { thread_id: T1, kind: 'api', connection_id: CONN, first_at: '2026-12-01' });
  } finally {
    h.close();
  }
}

/** engine.db at `path`: per seed a bulk run with a target, a probe and a trigger, audit rows, a mail, a plan and a workflow, an entry, a subject, a memory copy; `contained` for the contained ones. */
function seedEngine(path: string): void {
  const e = new EngineDb(path, '');
  try {
    const db = e.getDb();
    for (const s of SEEDS) {
      put(db, 'bulk_runs', { id: s.bulk, rule_hash: `${s.tag}rule`, target_system: 'shop', undo: 'none', phase: 'planned' });
      put(db, 'bulk_targets', { run_id: s.bulk, seq: 0, target_key: `${s.tag}target`, change: 'update' });
      put(db, 'bulk_host_probes', { host: `${s.tag}host`, method: 'GET', kind: 'k', run_id: s.bulk, confirmed_at: '2026-12-01' });
      put(db, 'triggers', { id: `bulk-${s.bulk}`, title: `${s.tag}bulk-trigger` });
      put(db, 'audit_log', { run_id: s.run, ts: '2026-12-01', actor_kind: 'agent', action: `${s.tag}audit-run`, phase: 'done', correlation_id: `c-run-${s.suffix}` });
      put(db, 'audit_log', { run_id: s.bulk, ts: '2026-12-01', actor_kind: 'agent', action: `${s.tag}audit-bulk`, phase: 'done', correlation_id: `c-bulk-${s.suffix}` });
      put(db, 'approval_entries', {
        id: `mail-${s.suffix}`, kind: 'mail_send', payload_json: JSON.stringify(`${s.tag}mail`), origin_json: JSON.stringify({ threadId: s.thread }),
        dedup_key: `d-${s.suffix}`, checksum: 'c', binding: 'unkeyed', status: 'pending', created_at: '2026-12-01', expires_at: '2099-01-01',
      });
      // A mail a run of the chat's plan queued: only its plan names it.
      put(db, 'approval_entries', {
        id: `mail-plan-${s.suffix}`, kind: 'mail_send', payload_json: JSON.stringify(`${s.tag}plan-mail`), origin_json: JSON.stringify({ triggerId: `plan-${s.suffix}` }),
        dedup_key: `dp-${s.suffix}`, checksum: 'c', binding: 'unkeyed', status: 'pending', created_at: '2026-12-01', expires_at: '2099-01-01',
      });
      put(db, 'workflows', { id: `wf-${s.suffix}`, name: `${s.tag}workflow`, definition_json: '{}', created_from_chat: 1 });
      put(db, 'content_chats', { kind: 'workflow', row_id: `wf-${s.suffix}`, thread_id: s.thread });
      put(db, 'triggers', { id: `plan-${s.suffix}`, title: `${s.tag}plan`, created_from_chat: 1 });
      put(db, 'content_chats', { kind: 'trigger', row_id: `plan-${s.suffix}`, thread_id: s.thread });
      put(db, 'knowledge_entries', { id: `k-${s.suffix}`, text: `${s.tag}fact`, source_thread_id: s.thread });
      put(db, 'entry_sources', { entry_id: `k-${s.suffix}`, thread_id: s.thread, text: `${s.tag}fact` });
      put(db, 'subjects', { id: `subj-${s.suffix}`, kind: 'organization', name: `${s.tag}subject` });
      put(db, 'subject_mints', { subject_id: `subj-${s.suffix}`, thread_id: s.thread });
      put(db, 'memories', { id: `mem-${s.suffix}`, text: `${s.tag}memory-copy`, namespace: 'knowledge', scope_type: 'global', scope_id: '' });
      put(db, 'memory_subjects', { memory_id: `mem-${s.suffix}`, subject_id: `subj-${s.suffix}` });
    }
    put(db, 'contained', { container_kind: 'thread', container_id: T1, kind: 'api', connection_id: CONN, first_at: '2026-12-01' });
    put(db, 'contained', { container_kind: 'bulk_run', container_id: B1, kind: 'api', connection_id: CONN, first_at: '2026-12-01' });
  } finally {
    e.close();
  }
}

/** agent-memory.db at `path`: per seed one memory of its chat, with an entity only it mentions. */
function seedAgentMemory(path: string): void {
  const a = new AgentMemoryDb(path);
  try {
    const db = (a as unknown as { db: Database.Database }).db;
    for (const s of SEEDS) {
      put(db, 'memories', { id: `mem-${s.suffix}`, text: `${s.tag}memory`, namespace: 'knowledge', scope_type: 'global', scope_id: '', created_at: '2026-12-01', updated_at: '2026-12-01', source_thread_id: s.thread });
      put(db, 'entities', { id: `ent-${s.suffix}`, canonical_name: `${s.tag}entity`, entity_type: 'organization', scope_type: 'global', scope_id: '', first_seen_at: '2026-12-01', last_seen_at: '2026-12-01' });
      put(db, 'mentions', { memory_id: `mem-${s.suffix}`, entity_id: `ent-${s.suffix}`, created_at: '2026-12-01' });
    }
  } finally {
    a.close();
  }
}

/** A data dir with every store seeded and one merge record per subject. */
function seededDir(): string {
  const src = join(dir, 'src');
  mkdirSync(join(src, 'sweeps'), { recursive: true });
  seedHistory(join(src, 'history.db'));
  seedEngine(join(src, 'engine.db'));
  seedAgentMemory(join(src, 'agent-memory.db'));
  writeFileSync(join(src, 'sweeps', LEDGER_S1), JSON.stringify({ kept: 'subj-1', name: `${GONE}ledger` }));
  writeFileSync(join(src, 'sweeps', LEDGER_S0), JSON.stringify({ kept: 'subj-0', name: `${KEPT}ledger` }));
  process.env['LYNOX_DATA_DIR'] = src;
  return src;
}

const count = (db: Database.Database, sql: string, ...args: string[]): number => (db.prepare(sql).get(...args) as { n: number }).n;

/** What a stripped copy of the three stores must and must not hold, read from the files' bytes and their rows. */
function expectStripped(stores: { engine: Buffer; history: Buffer; agentMemory: Buffer }): void {
  for (const [name, bytes] of Object.entries(stores)) {
    expect(bytes.includes(GONE), `${name} holds a value of a contained container`).toBe(false);
    expect(bytes.includes(KEPT), `${name} lost the clean values`).toBe(true);
  }
  const open = (bytes: Buffer): Database.Database => new Database(bytes);
  const h = open(stores.history);
  try {
    expect(count(h, 'SELECT COUNT(*) AS n FROM threads WHERE id = ?', T1)).toBe(0);
    expect(count(h, 'SELECT COUNT(*) AS n FROM threads WHERE id = ?', T0)).toBe(1);
    expect(count(h, 'SELECT COUNT(*) AS n FROM thread_messages WHERE thread_id = ?', T1)).toBe(0);
    expect(count(h, 'SELECT COUNT(*) AS n FROM pending_prompts WHERE session_id = ?', T1)).toBe(0);
    expect(count(h, 'SELECT COUNT(*) AS n FROM wire_snapshots WHERE run_id = ?', 'run-in-store')).toBe(0);
    // The record that the chat was contained stays.
    expect(count(h, 'SELECT COUNT(*) AS n FROM contained_threads WHERE thread_id = ?', T1)).toBe(1);
  } finally {
    h.close();
  }
  const e = open(stores.engine);
  try {
    expect(count(e, 'SELECT COUNT(*) AS n FROM bulk_runs WHERE id = ?', B1)).toBe(0);
    expect(count(e, 'SELECT COUNT(*) AS n FROM bulk_runs WHERE id = ?', B0)).toBe(1);
    expect(count(e, 'SELECT COUNT(*) AS n FROM bulk_targets WHERE run_id = ?', B1)).toBe(0);
    expect(count(e, "SELECT COUNT(*) AS n FROM subjects WHERE id = 'subj-1'")).toBe(0);
    expect(count(e, "SELECT COUNT(*) AS n FROM subjects WHERE id = 'subj-0'")).toBe(1);
    expect(count(e, "SELECT COUNT(*) AS n FROM approval_entries WHERE id = 'mail-plan-1'")).toBe(0);
    expect(count(e, "SELECT COUNT(*) AS n FROM approval_entries WHERE id = 'mail-plan-0'")).toBe(1);
    expect(count(e, 'SELECT COUNT(*) AS n FROM contained')).toBe(2);
  } finally {
    e.close();
  }
}

describe('a backup carries nothing of a contained chat or bulk run', () => {
  const plain = (path: string, name: string, key: string | null): Buffer => {
    const raw = readFileSync(join(path, name));
    return key === null ? raw : decryptBuffer(raw, deriveBackupKey(key), name);
  };

  for (const key of [null, 'a-vault-key-for-the-contained-copy-test'] as const) {
    it(`${key === null ? 'unencrypted' : 'encrypted'}: the clean rows and the records of what was contained stay; the manifest describes the stripped files and verifies`, async () => {
      const src = seededDir();
      const backupDir = join(dir, 'backups');
      const result = await new BackupManager(src, { backupDir, retentionDays: 30, encrypt: key !== null }, key).createBackup();
      expect(result.error).toBeUndefined();
      expect(result.success).toBe(true);
      expectStripped({ engine: plain(result.path, 'engine.db', key), history: plain(result.path, 'history.db', key), agentMemory: plain(result.path, 'agent-memory.db', key) });
      // The merge record of the contained chat's subject is left out, the other one stays.
      expect(existsSync(join(result.path, 'sweeps', LEDGER_S1))).toBe(false);
      expect(existsSync(join(result.path, 'sweeps', LEDGER_S0))).toBe(true);
      // S2: the manifest names exactly the files there are, with the checksums they have now.
      const manifest = JSON.parse(readFileSync(join(result.path, 'manifest.json'), 'utf-8')) as typeof result.manifest;
      const files = manifest.files.filter((f) => f.type !== 'directory');
      expect(files.map((f) => f.path)).not.toContain(`sweeps/${LEDGER_S1}`);
      for (const f of files) expect(computeFileChecksum(join(result.path, f.path)), f.path).toBe(f.checksum_sha256);
      expect(verifyBackup(result.path, key === null ? files : files.map((f) => ({ ...f, type: 'file' as const })), join(dir, 'check')).valid).toBe(true);
      expect(manifest.coverage?.contained_left_out).toEqual({ threads: 1, bulk_runs: 1, rows: expect.any(Number) as number, files: 1 });
      expect(result.contained_left_out?.threads).toBe(1);
      // The live stores are as they were.
      const live = new Database(join(src, 'history.db'), { readonly: true });
      try { expect(count(live, 'SELECT COUNT(*) AS n FROM threads WHERE id = ?', T1)).toBe(1); } finally { live.close(); }
    });
  }

  it('a data dir without contained containers records nothing', async () => {
    const src = join(dir, 'src');
    mkdirSync(src, { recursive: true });
    new EngineDb(join(src, 'engine.db'), '').close();
    new RunHistory(join(src, 'history.db')).close();
    process.env['LYNOX_DATA_DIR'] = src;
    const result = await new BackupManager(src, { backupDir: join(dir, 'backups'), retentionDays: 30, encrypt: false }, null).createBackup();
    expect(result.success).toBe(true);
    expect(result.manifest.coverage).toBeUndefined();
    expect(result.contained_left_out).toBeUndefined();
  });

  it('S1: the backup before an update and the backup before a restore go through the strip', async () => {
    const src = seededDir();
    const backupDir = join(dir, 'backups');
    const key = 'a-vault-key-for-the-contained-copy-test';
    const manager = new BackupManager(src, { backupDir, retentionDays: 30, encrypt: false }, key);
    const before = await manager.backupBeforeUpdate('0.0.1');
    expect(before.success).toBe(true);
    expect(readFileSync(join(before.path, 'history.db')).includes(GONE)).toBe(false);
    const restored = await manager.restoreBackup(before.path);
    expect(restored.error).toBeUndefined();
    expect(restored.pre_restore_backup_path).not.toBe('');
    for (const store of ['engine.db', 'history.db', 'agent-memory.db']) {
      expect(readFileSync(join(restored.pre_restore_backup_path, store)).includes(GONE), store).toBe(false);
    }
  });

  it('a chat contained between the copy of engine.db and the copy of history.db is in neither', async () => {
    const src = seededDir();
    // A third chat, not contained when engine.db is copied, with an entry in engine.db.
    const h = new RunHistory(join(src, 'history.db'));
    new ThreadStore(h.getDb()).createThread('chat-late', { title: `${GONE}late-title` });
    h.close();
    const e = new EngineDb(join(src, 'engine.db'), '');
    put(e.getDb(), 'knowledge_entries', { id: 'k-late', text: `${GONE}late-fact`, source_thread_id: 'chat-late' });
    e.close();
    class Between extends BackupManager {
      protected override stripStampedCopy(copyPath: string, store: 'datastore.db' | 'engine.db'): ReturnType<BackupManager['stripStampedCopy']> {
        const left = super.stripStampedCopy(copyPath, store);
        if (store === 'engine.db') {
          const liveEngine = new Database(join(src, 'engine.db'));
          put(liveEngine, 'contained', { container_kind: 'thread', container_id: 'chat-late', kind: 'api', connection_id: CONN, first_at: '2026-12-02' });
          liveEngine.close();
          // history.db's own record of it follows only later, after its copy.
        }
        return left;
      }
    }
    const result = await new Between(src, { backupDir: join(dir, 'backups'), retentionDays: 30, encrypt: false }, null).createBackup();
    expect(result.success).toBe(true);
    const engineCopy = readFileSync(join(result.path, 'engine.db'));
    // Copied before the mark: the copy of engine.db does not record the chat as contained.
    const ec = new Database(engineCopy);
    try { expect(count(ec, "SELECT COUNT(*) AS n FROM contained WHERE container_id = 'chat-late'")).toBe(0); } finally { ec.close(); }
    expect(engineCopy.includes(`${GONE}late-fact`)).toBe(false);
    expect(readFileSync(join(result.path, 'history.db')).includes(`${GONE}late-title`)).toBe(false);
  });

  it('a chat only the copy of engine.db still records as contained is left out of every copy', async () => {
    const src = seededDir();
    // A third chat, contained when engine.db is copied, with an entry in engine.db.
    const h = new RunHistory(join(src, 'history.db'));
    new ThreadStore(h.getDb()).createThread('chat-copy-only', { title: `${GONE}copy-only-title` });
    h.close();
    const e = new EngineDb(join(src, 'engine.db'), '');
    put(e.getDb(), 'knowledge_entries', { id: 'k-copy-only', text: `${GONE}copy-only-fact`, source_thread_id: 'chat-copy-only' });
    put(e.getDb(), 'contained', { container_kind: 'thread', container_id: 'chat-copy-only', kind: 'api', connection_id: 'shop-2', first_at: '2026-12-01' });
    e.close();
    class LiveForgets extends BackupManager {
      protected override stripStampedCopy(copyPath: string, store: 'datastore.db' | 'engine.db'): ReturnType<BackupManager['stripStampedCopy']> {
        const left = super.stripStampedCopy(copyPath, store);
        if (store === 'engine.db') {
          // After the copy, the live engine.db no longer records the chat; history.db never did.
          const liveEngine = new Database(join(src, 'engine.db'));
          liveEngine.prepare("DELETE FROM contained WHERE container_id = 'chat-copy-only'").run();
          liveEngine.close();
        }
        return left;
      }
    }
    const result = await new LiveForgets(src, { backupDir: join(dir, 'backups'), retentionDays: 30, encrypt: false }, null).createBackup();
    expect(result.success).toBe(true);
    const engineCopy = readFileSync(join(result.path, 'engine.db'));
    // Copied before the live record went: the copy still names the chat as contained.
    const ec = new Database(engineCopy);
    try { expect(count(ec, "SELECT COUNT(*) AS n FROM contained WHERE container_id = 'chat-copy-only'")).toBe(1); } finally { ec.close(); }
    expect(engineCopy.includes(`${GONE}copy-only-fact`)).toBe(false);
    expect(readFileSync(join(result.path, 'history.db')).includes(`${GONE}copy-only-title`)).toBe(false);
  });

  it('a run the live history.db loses after the copy is still left out of the copy', async () => {
    const src = seededDir();
    // A store copied after history.db, to reach the moment between.
    const ds = new Database(join(src, 'datastore.db'));
    ds.exec('CREATE TABLE ds_collections (name TEXT)');
    ds.close();
    class AfterHistory extends BackupManager {
      protected override stripStampedCopy(copyPath: string, store: 'datastore.db' | 'engine.db'): ReturnType<BackupManager['stripStampedCopy']> {
        if (store === 'datastore.db') {
          // Retention takes the contained chat's run with its capture, and the chat no longer reaches it live.
          const live = new Database(join(src, 'history.db'));
          live.prepare("DELETE FROM wire_snapshots WHERE run_id = 'run-in-store'").run();
          live.prepare("DELETE FROM runs WHERE id = 'run-in-store'").run();
          live.close();
        }
        return super.stripStampedCopy(copyPath, store);
      }
    }
    const result = await new AfterHistory(src, { backupDir: join(dir, 'backups'), retentionDays: 30, encrypt: false }, null).createBackup();
    expect(result.success).toBe(true);
    const copy = readFileSync(join(result.path, 'history.db'));
    expect(copy.includes(`${GONE}wire`)).toBe(false);
    expect(copy.includes(`${GONE}task`)).toBe(false);
    // Found in the copy only: its debug capture is deleted there, not only blanked with the run.
    const h = new Database(copy);
    try { expect(count(h, "SELECT COUNT(*) AS n FROM wire_snapshots WHERE run_id = 'run-in-store'")).toBe(0); } finally { h.close(); }
  });

  it('fails, and keeps no backup, when the ids cannot be derived from the copy', async () => {
    const src = seededDir();
    const ds = new Database(join(src, 'datastore.db'));
    ds.exec('CREATE TABLE ds_collections (name TEXT)');
    ds.close();
    class BrokenCopy extends BackupManager {
      protected override stripStampedCopy(copyPath: string, store: 'datastore.db' | 'engine.db'): ReturnType<BackupManager['stripStampedCopy']> {
        if (store === 'datastore.db') {
          // The copy of history.db, taken just before, loses the table the derivation reads.
          const copy = new Database(join(dirname(copyPath), 'history.db'));
          copy.pragma('journal_mode = DELETE');
          copy.pragma('foreign_keys = OFF');
          copy.exec('DROP TABLE pipeline_runs');
          copy.close();
        }
        return super.stripStampedCopy(copyPath, store);
      }
    }
    const backupDir = join(dir, 'backups');
    const result = await new BrokenCopy(src, { backupDir, retentionDays: 30, encrypt: false }, null).createBackup();
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/pipeline_runs/);
    expect(readdirSync(backupDir)).toEqual([]);
  });

  // Not JSON, JSON that is a list where the record is an object, or a list of ids that holds a
  // value other than a string: none of them reads as a record.
  for (const [what, record] of [
    ['not JSON', { containers_json: 'not json' }],
    ['a list for the containers', { containers_json: '[]', derived_json: '{}' }],
    ['a list for the derived ids', { containers_json: '{}', derived_json: '["run-x"]' }],
    ['a number among the contained chats', { containers_json: '{"threads":["chat-old",7]}', derived_json: '{}' }],
    ['a null among the derived runs', { containers_json: '{}', derived_json: '{"runs":[null]}' }],
  ] as const) {
    it(`fails, and keeps no backup, when the live record of an erasure does not read (${what})`, async () => {
      const src = seededDir();
      const e = new Database(join(src, 'engine.db'));
      put(e, 'containment_erasures', { id: 'er-1', kind: 'api', connection_id: 'shop-old', cause: 'owner_remove', phase: 'marked', phase_no: 0, state: 'failed', marked_at: '2026-12-01', deadline: '2026-12-31', ...record });
      e.close();
      const backupDir = join(dir, 'backups');
      // An open erasure refuses the backup before any copy, so the strip is not reached at all.
      const refused = await new BackupManager(src, { backupDir, retentionDays: 30, encrypt: false }, null).createBackup();
      expect(refused.success).toBe(false);
      expect(refused.code).toBe('store_erasure_open');
      expect(existsSync(backupDir) ? readdirSync(backupDir) : []).toEqual([]);
      // Past that refusal (the erasure record seam held fixed), the strip still fails on the record by itself.
      class PastRefusal extends BackupManager {
        protected override storeErasureSeen(): string | null { return 'seen'; }
      }
      const result = await new PastRefusal(src, { backupDir, retentionDays: 30, encrypt: false }, null).createBackup();
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/containment_erasures/);
      expect(readdirSync(backupDir)).toEqual([]);
    });

    it(`fails, and keeps no backup, when the record of a released erasure does not read (${what})`, async () => {
      const src = seededDir();
      const e = new Database(join(src, 'engine.db'));
      put(e, 'containment_erasures', { id: 'er-1', kind: 'api', connection_id: 'shop-old', cause: 'owner_remove', phase: 'marked', phase_no: 0, state: 'failed', marked_at: '2026-12-01', deadline: '2026-12-31', released_at: '2026-12-02', ...record });
      e.close();
      const backupDir = join(dir, 'backups');
      // Released, nothing refuses the backup: the strip itself fails on the record, with no seam.
      const result = await new BackupManager(src, { backupDir, retentionDays: 30, encrypt: false }, null).createBackup();
      expect(result.success).toBe(false);
      expect(result.code).toBeUndefined();
      expect(result.error).toMatch(/containment_erasures/);
      expect(existsSync(backupDir) ? readdirSync(backupDir) : []).toEqual([]);
    });
  }

  it('S4: fails, and keeps no backup, when a merge record in the copy cannot be read', async () => {
    const src = seededDir();
    // Named as a merge record, but a folder: it cannot be read as one, and may hold anything.
    const odd = join(src, 'sweeps', 'merge-2026-12-01T00-00-00-000Z-ccc.json');
    mkdirSync(odd);
    writeFileSync(join(odd, 'inner.json'), JSON.stringify({ name: `${GONE}inner` }));
    const backupDir = join(dir, 'backups');
    const result = await new BackupManager(src, { backupDir, retentionDays: 30, encrypt: false }, null).createBackup();
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/merge record/);
    expect(readdirSync(backupDir)).toEqual([]);
  });
});

describe('a migration bundle carries nothing of a contained chat or bulk run', () => {
  const KEY = Buffer.alloc(32, 7);
  const VAULT = 'a-src-vault-key-for-the-contained-copy';

  function imageOf(result: ReturnType<MigrationExporter['export']>, name: string): Buffer {
    const parts = result.manifest.chunks
      .filter((c) => c.name === name || c.name.startsWith(`${name}:part`))
      .sort((a, b) => a.seq - b.seq)
      .map((c) => decryptChunk(result.chunks.find((x) => x.seq === c.seq)!, KEY, result.manifest.manifestHash));
    expect(parts.length, name).toBeGreaterThan(0);
    return Buffer.concat(parts);
  }

  it('sends stripped images and the merge records of clean subjects only, and counts what went', () => {
    const src = seededDir();
    const result = new MigrationExporter({ lynoxDir: src, vaultKey: VAULT }).export(KEY);
    expectStripped({ engine: imageOf(result, 'engine.db'), history: imageOf(result, 'history.db'), agentMemory: imageOf(result, 'agent-memory.db') });
    const sweeps = imageOf(result, 'sweeps').toString('utf-8');
    expect(sweeps.includes(GONE)).toBe(false);
    expect(sweeps.includes(KEPT)).toBe(true);
    expect(result.containedLeftOut).toEqual({ threads: 1, bulk_runs: 1, rows: expect.any(Number) as number, files: 1 });
    expect(readdirSync(src).filter((n) => n.includes('migration-tmp'))).toEqual([]);
  });

  it('a chat contained between the copy of engine.db and the copy of history.db is in neither', () => {
    const src = seededDir();
    const h = new RunHistory(join(src, 'history.db'));
    new ThreadStore(h.getDb()).createThread('chat-late', { title: `${GONE}late-title` });
    h.close();
    const e = new EngineDb(join(src, 'engine.db'), '');
    put(e.getDb(), 'knowledge_entries', { id: 'k-late', text: `${GONE}late-fact`, source_thread_id: 'chat-late' });
    e.close();
    class Between extends MigrationExporter {
      protected override stripStampedCopy(copyPath: string, store: 'datastore.db' | 'engine.db'): ReturnType<MigrationExporter['stripStampedCopy']> {
        const left = super.stripStampedCopy(copyPath, store);
        if (store === 'engine.db') {
          const liveEngine = new Database(join(src, 'engine.db'));
          put(liveEngine, 'contained', { container_kind: 'thread', container_id: 'chat-late', kind: 'api', connection_id: CONN, first_at: '2026-12-02' });
          liveEngine.close();
        }
        return left;
      }
    }
    const result = new Between({ lynoxDir: src, vaultKey: VAULT }).export(KEY);
    expect(imageOf(result, 'engine.db').includes(`${GONE}late-fact`)).toBe(false);
    expect(imageOf(result, 'history.db').includes(`${GONE}late-title`)).toBe(false);
  });

  it('stops, and leaves no snapshot behind, when the ids cannot be derived from the copy', () => {
    const src = seededDir();
    const ds = new Database(join(src, 'datastore.db'));
    ds.exec('CREATE TABLE ds_collections (name TEXT)');
    ds.close();
    class BrokenCopy extends MigrationExporter {
      protected override stripStampedCopy(copyPath: string, store: 'datastore.db' | 'engine.db'): ReturnType<MigrationExporter['stripStampedCopy']> {
        if (store === 'datastore.db') {
          const copy = new Database(join(src, 'history.db.migration-tmp'));
          copy.pragma('journal_mode = DELETE');
          copy.pragma('foreign_keys = OFF');
          copy.exec('DROP TABLE pipeline_runs');
          copy.close();
        }
        return super.stripStampedCopy(copyPath, store);
      }
    }
    expect(() => new BrokenCopy({ lynoxDir: src, vaultKey: VAULT }).export(KEY)).toThrow(/pipeline_runs/);
    expect(readdirSync(src).filter((n) => n.includes('migration-tmp'))).toEqual([]);
  });
});

describe('an encrypted engine.db: the seeded profile line of a contained chat is not in the copy', { timeout: 30_000 }, () => {
  const VAULT = 'a-vault-key-for-the-encrypted-profile-test';
  const BUNDLE_KEY = Buffer.alloc(32, 9);
  const LINE_GONE = `${GONE}seeded profile line`;
  const LINE_KEPT = `${KEPT}seeded profile line`;

  /** The seeded dir, plus two encrypted entries, one per chat, each seeded into the encrypted `profile` block. */
  function encryptedDir(): string {
    const src = seededDir();
    const e = new EngineDb(join(src, 'engine.db'), VAULT);
    try {
      const db = e.getDb();
      put(db, 'knowledge_entries', { id: 'k-enc-1', text: e.enc(LINE_GONE), source_thread_id: T1 });
      put(db, 'knowledge_entries', { id: 'k-enc-0', text: e.enc(LINE_KEPT), source_thread_id: T0 });
      const knowledge = new KnowledgeStore(e, new SubjectStore(e));
      knowledge.setBlockContent('profile', `${LINE_GONE}\n${LINE_KEPT}`);
      knowledge.recordProfileSeed('k-enc-1');
      knowledge.recordProfileSeed('k-enc-0');
      expect(db.prepare("SELECT content FROM memory_blocks WHERE id = 'profile'").pluck().get()).toMatch(/^enc:/);
    } finally {
      e.close();
    }
    return src;
  }

  /** The `profile` block of an engine.db image, decrypted with the vault key. */
  function profileOf(image: Buffer): string {
    const path = join(dir, `profile-${String(Math.random()).slice(2)}.db`);
    writeFileSync(path, image);
    const db = new Database(path, { readonly: true });
    try {
      const stored = db.prepare("SELECT content FROM memory_blocks WHERE id = 'profile'").pluck().get() as string;
      const r = engineTextCodec(VAULT).decStrict(stored);
      if (!r.ok) throw new Error('profile block does not decrypt');
      expect(count(db, "SELECT COUNT(*) AS n FROM profile_seeds WHERE entry_id = 'k-enc-1'")).toBe(0);
      expect(count(db, "SELECT COUNT(*) AS n FROM profile_seeds WHERE entry_id = 'k-enc-0'")).toBe(1);
      return r.text;
    } finally {
      db.close();
    }
  }

  it('backup: the line is gone from the decrypted block, the clean seeded line stays', async () => {
    const src = encryptedDir();
    const result = await new BackupManager(src, { backupDir: join(dir, 'backups'), retentionDays: 30, encrypt: true }, VAULT).createBackup();
    expect(result.error).toBeUndefined();
    const profile = profileOf(decryptBuffer(readFileSync(join(result.path, 'engine.db')), deriveBackupKey(VAULT), 'engine.db'));
    expect(profile).not.toContain(LINE_GONE);
    expect(profile).toContain(LINE_KEPT);
  });

  it('migration: the line is gone from the decrypted block, the clean seeded line stays', () => {
    const src = encryptedDir();
    const result = new MigrationExporter({ lynoxDir: src, vaultKey: VAULT }).export(BUNDLE_KEY);
    const parts = result.manifest.chunks
      .filter((c) => c.name === 'engine.db' || c.name.startsWith('engine.db:part'))
      .sort((a, b) => a.seq - b.seq)
      .map((c) => decryptChunk(result.chunks.find((x) => x.seq === c.seq)!, BUNDLE_KEY, result.manifest.manifestHash));
    const profile = profileOf(Buffer.concat(parts));
    expect(profile).not.toContain(LINE_GONE);
    expect(profile).toContain(LINE_KEPT);
  });

  it('encrypted, but no vault key: the backup fails and none is kept', async () => {
    const src = encryptedDir();
    const backupDir = join(dir, 'backups');
    const result = await new BackupManager(src, { backupDir, retentionDays: 30, encrypt: false }, null).createBackup();
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/cannot be decrypted/);
    expect(readdirSync(backupDir)).toEqual([]);
  });

  it('a wrong vault key: the backup fails and none is kept', async () => {
    const src = encryptedDir();
    const backupDir = join(dir, 'backups');
    const result = await new BackupManager(src, { backupDir, retentionDays: 30, encrypt: true }, 'a-different-vault-key').createBackup();
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/cannot be decrypted/);
    expect(readdirSync(backupDir)).toEqual([]);
  });
});

describe('a copy of history.db keeps the run notes of the clean reports it carries only', { timeout: 30_000 }, () => {
  const STAMPED = 'aaaa1111';
  const CLEAN = 'bbbb2222';
  const NOFILE = 'cccc3333';
  const BUNDLE_KEY = Buffer.alloc(32, 5);

  /**
   * A data dir (seeded with contained containers, or with none) where a run without a chat saved a
   * stamped report and a clean one: the stamped one in artifacts-contained, the clean one in artifacts/.
   */
  function withReportNotes(opts: { contained: boolean }): string {
    const src = opts.contained ? seededDir() : join(dir, 'src');
    mkdirSync(src, { recursive: true });
    const h = new RunHistory(join(src, 'history.db'));
    try {
      h.recordArtifactRun(STAMPED, 1, 'run-without-chat', `${GONE}stamped report`);
      h.recordArtifactRun(CLEAN, 1, 'run-without-chat', `${KEPT}clean report`);
    } finally {
      h.close();
    }
    if (!opts.contained) new EngineDb(join(src, 'engine.db'), '').close();
    mkdirSync(join(src, 'artifacts-contained'), { recursive: true });
    writeFileSync(join(src, 'artifacts-contained', 'index.json'), JSON.stringify([{ id: STAMPED, title: 't', type: 'markdown', version: 1 }]));
    mkdirSync(join(src, 'artifacts'), { recursive: true });
    writeFileSync(join(src, 'artifacts', 'index.json'), JSON.stringify([{ id: CLEAN, title: 'c', type: 'markdown', version: 1 }]));
    writeFileSync(join(src, 'artifacts', `${CLEAN}.html`), `${KEPT}clean report`);
    return src;
  }
  const notesOf = (db: Database.Database): string[] => (db.prepare('SELECT artifact_id AS id FROM artifact_run_refs ORDER BY artifact_id').all() as Array<{ id: string }>).map((r) => r.id);
  const notesIn = (path: string): string[] => {
    const db = new Database(path, { readonly: true });
    try { return notesOf(db); } finally { db.close(); }
  };
  const notesInImage = (image: Buffer): string[] => {
    const db = new Database(image);
    try { return notesOf(db); } finally { db.close(); }
  };
  function historyImage(result: ReturnType<MigrationExporter['export']>): Buffer {
    const parts = result.manifest.chunks
      .filter((c) => c.name === 'history.db' || c.name.startsWith('history.db:part'))
      .sort((a, b) => a.seq - b.seq)
      .map((c) => decryptChunk(result.chunks.find((x) => x.seq === c.seq)!, BUNDLE_KEY, result.manifest.manifestHash));
    return Buffer.concat(parts);
  }

  for (const contained of [true, false]) {
    const where = contained ? 'with contained containers' : 'without any contained container';
    it(`backup, ${where}: the stamped report's note is left out, the clean report's note stays, the live notes are untouched`, async () => {
      const src = withReportNotes({ contained });
      const result = await new BackupManager(src, { backupDir: join(dir, 'backups'), retentionDays: 30, encrypt: false }, null).createBackup();
      expect(result.error).toBeUndefined();
      expect(notesIn(join(result.path, 'history.db'))).toEqual([CLEAN]);
      expect(notesIn(join(src, 'history.db'))).toEqual([STAMPED, CLEAN]);
      // The manifest describes the file as it is now.
      const entry = result.manifest.files.find((f) => f.path === 'history.db');
      expect(entry?.checksum_sha256).toBe(computeFileChecksum(join(result.path, 'history.db')));
    });

    it(`bundle, ${where}: the stamped report's note is left out, the clean report's note stays`, () => {
      const src = withReportNotes({ contained });
      const result = new MigrationExporter({ lynoxDir: src, vaultKey: 'a-src-vault-key-for-the-report-notes' }).export(BUNDLE_KEY);
      expect(notesInImage(historyImage(result))).toEqual([CLEAN]);
    });
  }

  it('a stamped report the live stamped index loses between the copy of history.db and the strip is still left out', async () => {
    const src = withReportNotes({ contained: true });
    class Between extends BackupManager {
      protected override stripStampedCopy(copyPath: string, store: 'datastore.db' | 'engine.db'): ReturnType<BackupManager['stripStampedCopy']> {
        // After history.db is copied: the live erasure of the connection takes the report out of its index.
        writeFileSync(join(src, 'artifacts-contained', 'index.json'), '[]');
        return super.stripStampedCopy(copyPath, store);
      }
    }
    const result = await new Between(src, { backupDir: join(dir, 'backups'), retentionDays: 30, encrypt: false }, null).createBackup();
    expect(result.error).toBeUndefined();
    expect(notesIn(join(result.path, 'history.db'))).toEqual([CLEAN]);
  });

  it('a data dir without contained containers and without a note to leave out is copied byte for byte', async () => {
    const src = join(dir, 'src');
    mkdirSync(join(src, 'artifacts'), { recursive: true });
    const h = new RunHistory(join(src, 'history.db'));
    try { h.recordArtifactRun(CLEAN, 1, 'run-without-chat', `${KEPT}clean report`); } finally { h.close(); }
    new EngineDb(join(src, 'engine.db'), '').close();
    writeFileSync(join(src, 'artifacts', 'index.json'), JSON.stringify([{ id: CLEAN, title: 'c', type: 'markdown', version: 1 }]));
    class Unstripped extends BackupManager {
      copied: Buffer | null = null;
      protected override stripContainedCopies(tmpDir: string): ReturnType<BackupManager['stripContainedCopies']> {
        this.copied = readFileSync(join(tmpDir, 'history.db'));
        return super.stripContainedCopies(tmpDir);
      }
    }
    const manager = new Unstripped(src, { backupDir: join(dir, 'backups'), retentionDays: 30, encrypt: false }, null);
    const result = await manager.createBackup();
    expect(result.error).toBeUndefined();
    expect(result.contained_left_out).toBeUndefined();
    expect(manager.copied).not.toBeNull();
    expect(readFileSync(join(result.path, 'history.db')).equals(manager.copied!)).toBe(true);
  });

  for (const [what, index] of [['does not read', '{not json'], ['is not a list', JSON.stringify({ id: NOFILE })]] as const) {
    it(`backup succeeds when the index of the copied reports ${what}: the note of the report without a file goes, the one with a file stays`, async () => {
      const src = withReportNotes({ contained: false });
      const h = new RunHistory(join(src, 'history.db'));
      try { h.recordArtifactRun(NOFILE, 1, 'run-without-chat', `${KEPT}report without a file`); } finally { h.close(); }
      writeFileSync(join(src, 'artifacts', 'index.json'), index);
      const result = await new BackupManager(src, { backupDir: join(dir, 'backups'), retentionDays: 30, encrypt: false }, null).createBackup();
      expect(result.error).toBeUndefined();
      expect(notesIn(join(result.path, 'history.db'))).toEqual([CLEAN]);
    });

    it(`bundle when the index of the reports ${what}: no note stays`, () => {
      const src = withReportNotes({ contained: false });
      writeFileSync(join(src, 'artifacts', 'index.json'), index);
      const result = new MigrationExporter({ lynoxDir: src, vaultKey: 'a-src-vault-key-for-the-report-notes' }).export(BUNDLE_KEY);
      expect(notesInImage(historyImage(result))).toEqual([]);
    });
  }

  it('bundle without artifacts/: no note stays', () => {
    const src = withReportNotes({ contained: false });
    rmSync(join(src, 'artifacts'), { recursive: true });
    const result = new MigrationExporter({ lynoxDir: src, vaultKey: 'a-src-vault-key-for-the-report-notes' }).export(BUNDLE_KEY);
    expect(notesInImage(historyImage(result))).toEqual([]);
  });

  // An id in both roots: the store never takes such a file or entry in as clean (artifact-store.ts).
  for (const contained of [true, false]) {
    const where = contained ? 'with contained containers' : 'without any contained container';
    for (const [how, put] of [
      ['a file artifacts/<id>.html', (src: string): void => { writeFileSync(join(src, 'artifacts', `${STAMPED}.html`), 'x'); }],
      ['an entry in the clean index', (src: string): void => {
        writeFileSync(join(src, 'artifacts', 'index.json'), JSON.stringify([{ id: CLEAN, title: 'c', type: 'markdown', version: 1 }, { id: STAMPED, title: 's', type: 'markdown', version: 1 }]));
      }],
    ] as const) {
      it(`backup, ${where}: a stamped id that artifacts/ also names by ${how} keeps no note`, async () => {
        const src = withReportNotes({ contained });
        put(src);
        const result = await new BackupManager(src, { backupDir: join(dir, 'backups'), retentionDays: 30, encrypt: false }, null).createBackup();
        expect(result.error).toBeUndefined();
        expect(notesIn(join(result.path, 'history.db'))).toEqual([CLEAN]);
      });

      it(`bundle, ${where}: a stamped id that artifacts/ also names by ${how} keeps no note`, () => {
        const src = withReportNotes({ contained });
        put(src);
        const result = new MigrationExporter({ lynoxDir: src, vaultKey: 'a-src-vault-key-for-the-report-notes' }).export(BUNDLE_KEY);
        expect(notesInImage(historyImage(result))).toEqual([CLEAN]);
      });
    }
  }

  for (const [what, damage] of [
    ['does not read', (src: string): void => { writeFileSync(join(src, 'artifacts-contained', 'index.json'), '{not json'); }],
    ['is not a list', (src: string): void => { writeFileSync(join(src, 'artifacts-contained', 'index.json'), JSON.stringify({ id: STAMPED })); }],
    ['is a link', (src: string): void => {
      rmSync(join(src, 'artifacts-contained', 'index.json'));
      symlinkSync(join(dir, 'nowhere.json'), join(src, 'artifacts-contained', 'index.json'));
    }],
  ] as const) {
    it(`the live stamped index ${what}: backup and bundle succeed and keep no note`, async () => {
      const src = withReportNotes({ contained: false });
      damage(src);
      const result = await new BackupManager(src, { backupDir: join(dir, 'backups'), retentionDays: 30, encrypt: false }, null).createBackup();
      expect(result.error).toBeUndefined();
      expect(notesIn(join(result.path, 'history.db'))).toEqual([]);
      const bundle = new MigrationExporter({ lynoxDir: src, vaultKey: 'a-src-vault-key-for-the-report-notes' }).export(BUNDLE_KEY);
      expect(notesInImage(historyImage(bundle))).toEqual([]);
    });
  }

  it('without a live stamped directory nothing is taken off: the clean note stays', async () => {
    const src = withReportNotes({ contained: false });
    rmSync(join(src, 'artifacts-contained'), { recursive: true });
    const result = await new BackupManager(src, { backupDir: join(dir, 'backups'), retentionDays: 30, encrypt: false }, null).createBackup();
    expect(result.error).toBeUndefined();
    expect(notesIn(join(result.path, 'history.db'))).toEqual([CLEAN]);
    expect(liveStampedReportIds(join(src, 'artifacts-contained'))).toEqual([]);
  });

  it('the kept notes: carried minus stamped, none when the stamped ids cannot be read', () => {
    expect(notesKeptFor([CLEAN, STAMPED], [STAMPED])).toEqual([CLEAN]);
    expect(notesKeptFor([CLEAN], [])).toEqual([CLEAN]);
    expect(notesKeptFor([CLEAN], 'unreadable')).toEqual([]);
  });

  it('reads the copied reports with lstat: a link where the folder, the index or the versions are throws, absent is absent', () => {
    const at = join(dir, 'reports');
    expect(reportIdsInDir(at)).toEqual([]);
    mkdirSync(join(at, 'versions'), { recursive: true });
    writeFileSync(join(at, `${CLEAN}.html`), 'x');
    writeFileSync(join(at, 'versions', `${STAMPED}.v2.html`), 'x');
    expect(reportIdsInDir(at).sort()).toEqual([STAMPED, CLEAN].sort());
    // A dangling link as the index.
    symlinkSync(join(dir, 'nowhere.json'), join(at, 'index.json'));
    expect(() => reportIdsInDir(at)).toThrow(/index of a directory of reports is not a plain file/);
    rmSync(join(at, 'index.json'));
    // A link to a folder as versions/.
    rmSync(join(at, 'versions'), { recursive: true });
    mkdirSync(join(dir, 'elsewhere'));
    symlinkSync(join(dir, 'elsewhere'), join(at, 'versions'));
    expect(() => reportIdsInDir(at)).toThrow(/versions of a directory of reports are not a directory/);
    // A link to a folder as the folder itself.
    symlinkSync(at, join(dir, 'reports-link'));
    expect(() => reportIdsInDir(join(dir, 'reports-link'))).toThrow(/A directory of reports is not a directory/);
  });

  it('the table names both parts for the sink', () => {
    expect(CONTAINED_COPY_TABLE['artifacts-stamped']?.mode).toBe('excluded-by-inventory-and-delete');
    expect(CONTAINED_COPY_TABLE['artifacts-stamped']?.inventory).toEqual(['artifacts-contained']);
  });
});

describe('the restore result and the migration answer carry what a backup left out of contained data', { timeout: 30_000 }, () => {
  const VAULT = 'a-vault-key-for-the-contained-restore-test';
  async function backupAndRestore(restoreKey: string): Promise<{ created: Awaited<ReturnType<BackupManager['createBackup']>>; restored: Awaited<ReturnType<BackupManager['restoreBackup']>>; backupDir: string }> {
    const src = seededDir();
    const backupDir = join(dir, 'backups');
    const created = await new BackupManager(src, { backupDir, retentionDays: 30, encrypt: false }, VAULT).createBackup();
    expect(created.success).toBe(true);
    const target = join(dir, 'target');
    mkdirSync(join(target, 'memory'), { recursive: true });
    writeFileSync(join(target, 'config.json'), '{}');
    process.env['LYNOX_DATA_DIR'] = target;
    _resetWorkspaceAccess();
    const restored = await new BackupManager(target, { backupDir, retentionDays: 30, encrypt: false }, restoreKey)
      .restoreBackup(created.path, restoreKey === VAULT ? undefined : { allowUnverified: true });
    return { created, restored, backupDir };
  }

  it('carries the counts of the restored backup into the restore result, and the list shows them', async () => {
    const { created, restored, backupDir } = await backupAndRestore(VAULT);
    expect(restored.success).toBe(true);
    expect(restored.contained_left_out).toEqual(created.contained_left_out);
    expect(restored.contained_left_out?.threads).toBe(1);
    const listed = new BackupManager(join(dir, 'target'), { backupDir, retentionDays: 30, encrypt: false }, VAULT).listBackups()
      .find((b) => b.backup_id === basename(created.path));
    expect(listed?.provenance).toBe('verified');
    expect(listed?.coverage?.contained_left_out).toEqual(created.contained_left_out);
  });

  it('does not carry the counts of a backup whose origin is not verified', async () => {
    const { restored } = await backupAndRestore('another-vault-key-for-the-contained-restore');
    expect(restored.success).toBe(true);
    expect(restored.provenance ?? 'mismatch').not.toBe('verified');
    expect(restored.contained_left_out).toBeUndefined();
  });

  it.each([
    [{ contained_left_out: { threads: 1, bulk_runs: 0, rows: 3, files: 0 } }, { threads: 1, bulk_runs: 0, rows: 3, files: 0 }],
    [{ contained_left_out: { threads: 0, bulk_runs: 0, rows: 0, files: 0 } }, null],
    [{ contained_left_out: { threads: -1, bulk_runs: 0, rows: 3, files: 0 } }, null],
    [{ contained_left_out: { threads: 1, bulk_runs: 0, rows: 3 } }, null],
    [{ contained_left_out: { threads: '1', bulk_runs: 0, rows: 3, files: 0 } }, null],
    [{ contained_left_out: [1, 0, 3, 0] }, null],
    [{}, null],
    [null, null],
  ])('reads the counts from coverage %j', (coverage, expected) => {
    expect(containedLeftOutOf(coverage)).toEqual(expected);
  });
});

describe('copyEngine throws with the name of a member it does not provide', () => {
  it('a member the copy does not provide throws with its name, the provided ones work', () => {
    const db = new Database(':memory:');
    try {
      const ce = copyEngine(db, engineTextCodec(null));
      expect(ce.getDb()).toBe(db);
      expect(ce.dec('plain')).toBe('plain');
      expect(() => ce.hashIsKeyed).toThrow(/EngineDb\.hashIsKeyed/);
      expect(() => ce.keyedHash(['x'])).toThrow(/EngineDb\.keyedHash/);
      expect(() => ce.close()).toThrow(/EngineDb\.close/);
    } finally {
      db.close();
    }
  });
});

describe('S3: per sink, what the sink erases live is not in the copy', () => {
  /** Every row of every table, as text, per table. */
  function rowsOf(db: Database.Database): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>).map((r) => r.name);
    for (const t of tables) out.set(t, new Set((db.prepare(`SELECT * FROM "${t}"`).all() as unknown[]).map((r) => JSON.stringify(r))));
    return out;
  }

  it('runs the registered sinks on the live stores and the strip on copies of them, on the same data', async () => {
    const src = seededDir();
    const copies = join(dir, 'copies');
    mkdirSync(join(copies, 'sweeps'), { recursive: true });
    for (const store of ['engine.db', 'history.db', 'agent-memory.db']) snapshotSqlite(join(src, store), join(copies, store));
    for (const name of readdirSync(join(src, 'sweeps'))) writeFileSync(join(copies, 'sweeps', name), readFileSync(join(src, 'sweeps', name)));
    const live = { engine: join(src, 'engine.db'), history: join(src, 'history.db'), vaultKey: null, stampedArtifacts: join(src, 'artifacts-contained') };
    const at: ContainedCopies = { engine: join(copies, 'engine.db'), history: join(copies, 'history.db'), agentMemory: join(copies, 'agent-memory.db'), sweeps: ledgersInDir(join(copies, 'sweeps')), carriedReports: [] };
    stripContainedFromCopies(at, live);

    // The live erasure, through the sinks as the engine registers them, on the same stores.
    const engineDb = new EngineDb(live.engine, '');
    const history = new RunHistory(live.history);
    const memory = new AgentMemoryDb(join(src, 'agent-memory.db'));
    try {
      const subjects = new SubjectStore(engineDb);
      const knowledge = new KnowledgeStore(engineDb, subjects);
      // Taken once the stores are open: the knowledge store writes its own marker when it opens.
      const before = { engine: rowsOf(engineDb.getDb()), history: rowsOf(history.getDb()), memory: rowsOf((memory as unknown as { db: Database.Database }).db) };
      const threads = new ThreadStore(history.getDb());
      const graph = new MemoryGraphStore(engineDb);
      const layer = {
        markThreadDeleted: (t: string) => memory.markThreadDeleted(t),
        // As KnowledgeLayer.purgeThread: the engine.db copies first, then the memories.
        purgeThread: (t: string) => { graph.purgeMemories(memory.getMemoryIdsByThread(t)); return memory.purgeByThread(t); },
        getDb: () => memory,
      };
      const registry = new ContainedSinkRegistry();
      registerThreadContentSinks(registry, {
        knowledgeLayer: () => layer, durableStore: () => Promise.resolve(knowledge), threadStore: () => threads, promptStore: () => new PromptStore(history.getDb()),
      });
      registerStoreErasureSinks(registry, { triggers: () => new TriggerStore(engineDb), bulkLedger: () => null });
      registerContainedGapSinks(registry, {
        triggers: () => new TriggerStore(engineDb),
        workflows: () => { const w = new WorkflowStore(engineDb); const reads = history.workflowRunReads(); return { removeExact: (id: string) => w.removeExact(id, reads) }; },
      });
      registerContainedKnowledgeSinks(registry, {
        durableStore: () => Promise.resolve(knowledge), knowledgeLayer: () => layer, threadStore: () => threads,
        recordStore: () => ({ hasRecordsForSubject: () => false }), sweepsDir: () => join(src, 'sweeps'),
      });
      // The erasure records the plans and workflows before it deletes them.
      const plans = containedPlanRows(engineDb.getDb(), [T1]);
      recordErasedPlanIds(engineDb.getDb(), 'er-1', plans.planIds);
      recordErasedWorkflowIds(engineDb.getDb(), 'er-1', plans.only.filter((r) => r.kind === 'workflow').map((r) => r.id));
      const result = await eraseThreads(registry, { history: history.getDb(), engine: engineDb.getDb() }, {
        kind: 'api', connectionId: CONN, containerIds: threadErasureIds(history.getDb(), [T1], [B1]),
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.sinks.filter((s) => s.state !== 'done').map((s) => s.name)).toEqual([]);

      const after = { engine: rowsOf(engineDb.getDb()), history: rowsOf(history.getDb()), memory: rowsOf((memory as unknown as { db: Database.Database }).db) };
      const copyRows = (name: string): Map<string, Set<string>> => {
        const db = new Database(join(copies, name), { readonly: true });
        try { return rowsOf(db); } finally { db.close(); }
      };
      const inCopy = { engine: copyRows('engine.db'), history: copyRows('history.db'), memory: copyRows('agent-memory.db') };
      const leaked: string[] = [];
      let erasedLive = 0;
      for (const store of ['engine', 'history', 'memory'] as const) {
        for (const [table, rows] of before[store]) {
          const kept = after[store].get(table) ?? new Set<string>();
          for (const row of rows) {
            if (kept.has(row)) continue;
            erasedLive++;
            if (inCopy[store].get(table)?.has(row) === true) leaked.push(`${store}.${table}: ${row.slice(0, 120)}`);
          }
        }
      }
      // The live sinks did erase: rows of every store went or changed.
      expect(erasedLive).toBeGreaterThan(10);
      // The mail a run of the chat's plan queued is among what went live, so the comparison covers it.
      const mailOfPlan = (rows: Set<string> | undefined): boolean => [...(rows ?? [])].some((r) => r.includes('"mail-plan-1"'));
      expect(mailOfPlan(before.engine.get('approval_entries'))).toBe(true);
      expect(mailOfPlan(after.engine.get('approval_entries'))).toBe(false);
      expect(leaked).toEqual([]);
      // And the merge record the live sink removed is not in the copy.
      expect(existsSync(join(src, 'sweeps', LEDGER_S1))).toBe(false);
      expect(existsSync(join(copies, 'sweeps', LEDGER_S1))).toBe(false);
      expect(existsSync(join(copies, 'sweeps', LEDGER_S0))).toBe(true);
    } finally {
      memory.close();
      history.close();
      engineDb.close();
    }
  });
});

describe('the strip table against the engine\'s sink registry', () => {
  let registered: readonly string[] = [];
  beforeEach(() => {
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

  it('has an entry for every registered sink and none for any other', () => {
    expect(registered.length).toBeGreaterThan(0);
    expect(Object.keys(CONTAINED_COPY_TABLE).sort()).toEqual([...registered].sort());
    expect(containedCopyGaps(registered)).toEqual([]);
  });

  it('each entry left to the inventory names rows a backup and a migration do not carry', () => {
    for (const [name, entry] of Object.entries(CONTAINED_COPY_TABLE)) {
      if (entry.mode !== 'excluded-by-inventory' && entry.mode !== 'excluded-by-inventory-and-delete') continue;
      expect(entry.inventory?.length ?? 0, name).toBeGreaterThan(0);
      for (const row of entry.inventory ?? []) {
        const at = DATA_DIR_INVENTORY.find((e) => e.name === row);
        expect(at, `${name}: ${row}`).toBeDefined();
        expect([at?.backup, at?.migrate], `${name}: ${row}`).toEqual([false, false]);
      }
    }
  });

  it('names a sink without an entry, an entry for no sink, and an inventory row a copy carries', () => {
    expect(containedCopyGaps([...registered, 'a-new-sink'])).toEqual(['sink a-new-sink has no entry']);
    expect(containedCopyGaps(registered.filter((n) => n !== 'threads'))).toEqual(['entry threads names no sink']);
    const carried = { ...CONTAINED_COPY_TABLE, 'wire-sink-files': { mode: 'excluded-by-inventory' as const, how: 'x', inventory: ['engine.db'] } };
    expect(containedCopyGaps(registered, carried)).toEqual(['entry wire-sink-files: inventory row engine.db is carried by a backup or a migration']);
    const unnamed = { ...CONTAINED_COPY_TABLE, 'wire-sink-files': { mode: 'excluded-by-inventory' as const, how: 'x' } };
    expect(containedCopyGaps(registered, unnamed)).toEqual(['entry wire-sink-files names no inventory row']);
    const mixedUnnamed = { ...CONTAINED_COPY_TABLE, 'artifacts-stamped': { mode: 'excluded-by-inventory-and-delete' as const, how: 'x' } };
    expect(containedCopyGaps(registered, mixedUnnamed)).toEqual(['entry artifacts-stamped names no inventory row']);
    const mixedCarried = { ...CONTAINED_COPY_TABLE, 'artifacts-stamped': { mode: 'excluded-by-inventory-and-delete' as const, how: 'x', inventory: ['history.db'] } };
    expect(containedCopyGaps(registered, mixedCarried)).toEqual(['entry artifacts-stamped: inventory row history.db is carried by a backup or a migration']);
  });
});

describe('S1: every way a backup or a bundle is made goes through the strip', () => {
  const ROOT = join(dirname(new URL(import.meta.url).pathname), '..');
  const source = (rel: string): string => readFileSync(join(ROOT, rel), 'utf-8');
  /** Every non-test source file under src/: TypeScript and JavaScript in any of their module forms. */
  function sources(at: string = ROOT): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) out.push(...sources(path));
      else if (/\.[mc]?[jt]sx?$/.test(entry.name) && !/\.test\.[mc]?[jt]sx?$/.test(entry.name)) out.push(path);
    }
    return out;
  }
  /** The body of a method, from its signature to the next method at the same indent. */
  function body(text: string, signature: string): string {
    const start = text.indexOf(signature);
    expect(start, signature).toBeGreaterThanOrEqual(0);
    const next = text.slice(start + signature.length).search(/\n {2}(private |protected |async |[a-zA-Z_]+\()/);
    return text.slice(start, next < 0 ? undefined : start + signature.length + next);
  }

  /**
   * Every file that takes a SQLite snapshot of a store, and why. A new one fails here until it is
   * listed: through the strip, or why not.
   */
  const SNAPSHOT_SITES: Record<string, string> = {
    'core/sqlite-snapshot.ts': 'defines snapshotSqlite',
    'core/backup.ts': 'through the strip: BackupManager._createBackup, which every backup calls',
    'core/migration-export.ts': 'through the strip: MigrationExporter.export',
    'core/export-archive.ts': 'not through the strip: the owner\'s own data export (Art. 15/20), handed to the owner, who reads the contained chats in lynox anyway; the inventory includes artifacts-contained in it for the same reason. While a store connection\'s erasure has not finished, its copies get what that erasure removes (eraseExactlyOnCopies)',
    'server/http-api.ts': 'not through the strip: the owner\'s data export (GET /api/export) reads its knowledge blocks from copies of engine.db and agent-memory.db that got what a store connection\'s erasure that has not finished removes (eraseExactlyOnCopies); the copies go when the export is answered',
  };

  it('lists every file that takes a snapshot of a store', () => {
    const found = sources().filter((p) => /\bsnapshotSqlite\(/.test(readFileSync(p, 'utf-8'))).map((p) => p.slice(ROOT.length + 1)).sort();
    expect(found).toEqual(Object.keys(SNAPSHOT_SITES).sort());
  });

  /**
   * Every file outside sqlite-snapshot.ts that spells out a raw `VACUUM [schema] INTO` in its code,
   * and why. Such a copy does not go through snapshotSqlite, so the census above does not see it; a
   * new one fails here until it is listed: a copy of a store that goes through the strip, or why it
   * makes neither a backup nor a bundle. The scan reads text: a statement assembled from parts
   * (`'VACUUM ' + 'INTO ?'`, a constant for the verb, a template with the verb or INTO as a value) is
   * not seen.
   */
  const RAW_VACUUM_SITES: Record<string, string> = {
    'core/migration-rekey.ts': 'an inbound copy (import), no backup and no bundle: reencryptImage writes the re-encrypted store of the bundle into a temporary folder under the scratch directory, reads it back as the store to restore and removes the folder',
  };

  /**
   * The code of `text` without its comments, line by line. A block comment is one that opens at the
   * start of a line (after blanks); it is cut up to its `*\/`, and what follows on that line is code.
   * A `/*` later in a line is left as it is, so one inside a string (`'*\/*'`, `'**\/*.db'`) swallows
   * nothing; a block comment opened after code on a line is read as code, which errs loud. A line
   * starting with `//` is dropped.
   */
  function codeOf(text: string): string {
    const out: string[] = [];
    let inBlock = false;
    for (const raw of text.split('\n')) {
      let line = raw;
      if (inBlock) {
        const end = line.indexOf('*/');
        if (end < 0) continue;
        line = line.slice(end + 2);
        inBlock = false;
      }
      for (let open = /^\s*\/\*/.exec(line); open !== null; open = /^\s*\/\*/.exec(line)) {
        const end = line.indexOf('*/', open[0].length);
        if (end < 0) {
          inBlock = true;
          line = '';
          break;
        }
        line = line.slice(end + 2);
      }
      if (!/^\s*\/\//.test(line)) out.push(line);
    }
    return out.join('\n');
  }

  /** Blanks, line breaks or an SQL comment between the words of the statement. */
  const SQL_GAP = String.raw`(?:\s|\/\*[^\n]*?\*\/)+`;
  /** SQLite's `VACUUM [schema-name] INTO`: the name bare, quoted in any of its four ways, or a template value. */
  const RAW_VACUUM = new RegExp(String.raw`\bVACUUM(?:${SQL_GAP}(?:\w+|"[^"]*"|'[^']*'|\x60[^\x60]*\x60|\[[^\]]*\]|\$\{[^}]*\}))?${SQL_GAP}INTO\b`, 'i');

  /** Whether the code of `text` spells out `VACUUM [schema] INTO`. */
  function runsRawVacuum(text: string): boolean {
    return RAW_VACUUM.test(codeOf(text));
  }

  it('lists every file outside sqlite-snapshot.ts that spells out a raw VACUUM INTO, each with its reason', () => {
    const found = sources()
      .map((p) => p.slice(ROOT.length + 1))
      .filter((rel) => rel !== 'core/sqlite-snapshot.ts' && runsRawVacuum(source(rel)))
      .sort();
    expect(found).toEqual(Object.keys(RAW_VACUUM_SITES).sort());
    for (const [site, reason] of Object.entries(RAW_VACUUM_SITES)) expect(reason.trim().length, site).toBeGreaterThan(0);
  });

  it('the raw VACUUM INTO detector sees a call in code and none in a comment', () => {
    expect(runsRawVacuum("db.prepare('VACUUM INTO ?').run(out);")).toBe(true);
    expect(runsRawVacuum('db.exec(`vacuum  into \'/tmp/x.db\'`);')).toBe(true);
    expect(runsRawVacuum('/** A `VACUUM INTO` copy. */\nconst a = 1;')).toBe(false);
    expect(runsRawVacuum('  // VACUUM INTO keeps them\nconst a = 1;')).toBe(false);
    expect(runsRawVacuum('/**\n * A `VACUUM INTO` copy.\n */\nconst a = 1;')).toBe(false);
    expect(runsRawVacuum('db.exec("VACUUM main INTO ?");')).toBe(true);
    expect(runsRawVacuum("db.exec('VACUUM \"main\" INTO ?');")).toBe(true);
    expect(runsRawVacuum("db.exec('VACUUM [main] INTO ?');")).toBe(true);
    expect(runsRawVacuum("const accept = '*/*';\ndb.prepare('VACUUM INTO ?').run(out); // */")).toBe(true);
    expect(runsRawVacuum("const glob = '**/*.db';\ndb.prepare('VACUUM INTO ?').run(out);\nconst end = '*/';")).toBe(true);
    expect(runsRawVacuum("/* note */ db.exec('VACUUM INTO ?');")).toBe(true);
    expect(runsRawVacuum("/** a */ /* b */ db.prepare('VACUUM INTO ?').run(o);")).toBe(true);
    expect(runsRawVacuum("/**\n * a\n */ db.exec('VACUUM INTO ?');")).toBe(true);
    expect(runsRawVacuum("  *rows() { db.exec('VACUUM INTO ?'); }")).toBe(true);
    expect(runsRawVacuum('const n = 2\n  * db.exec("VACUUM INTO ?").changes;')).toBe(true);
    expect(runsRawVacuum("db.exec(\"VACUUM 'main' INTO ?\");")).toBe(true);
    expect(runsRawVacuum('db.exec(`VACUUM ${schema} INTO ?`);')).toBe(true);
    expect(runsRawVacuum("db.exec('VACUUM /* x */ INTO ?');")).toBe(true);
    expect(runsRawVacuum("db.exec('VACUUM/*x*/main/*y*/INTO ?');")).toBe(true);
    expect(runsRawVacuum('/* a\n VACUUM INTO\n b */\nconst a = 1;')).toBe(false);
    expect(runsRawVacuum('db.exec(`VACUUM\n  INTO ?`);')).toBe(true);
    expect(runsRawVacuum(source('core/sqlite-snapshot.ts'))).toBe(true);
  });

  it('the backup strips after the last copy and before the checksums, the manifest, the encryption, the verification and the upload', () => {
    const create = body(source('core/backup.ts'), 'private async _createBackup(keepUnverified: boolean, seen: string): Promise<BackupResult> {');
    const at = (needle: string): number => {
      const i = create.indexOf(needle);
      expect(i, needle).toBeGreaterThanOrEqual(0);
      return i;
    };
    const strip = at('this.stripContainedCopies(tmpDir)');
    expect(strip).toBeGreaterThan(at('copyFileSync(srcFile, join(tmpDir, fileName))'));
    expect(strip).toBeGreaterThan(at('this.copyDirRecursive(srcDir, destDir)'));
    for (const later of ['this.fileEntry(tmpDir, entry.path', 'computeManifestChecksum(', 'encryptFile(', 'verifyBackup(', '.upload(finalDir']) expect(at(later), later).toBeGreaterThan(strip);
  });

  it('every other way to a backup calls createBackup on the manager', () => {
    const calls = sources().flatMap((p) => {
      const text = readFileSync(p, 'utf-8');
      return [...text.matchAll(/(\S*)createBackup\(/g)].map((m) => `${p.slice(ROOT.length + 1)}: ${m[1] ?? ''}`);
    });
    // The pre-update backup, the safety backup before a restore and the fresh backup before the
    // newest passes its age bound are in backup.ts; the nightly task and the route call the manager.
    expect(calls.sort()).toEqual([
      'core/backup.ts: _',
      'core/backup.ts: ',
      'core/backup.ts: this._',
      'core/backup.ts: this.',
      'core/backup.ts: this.',
      'core/backup.ts: this.',
      'core/worker-loop.ts: backupManager.',
      'server/http-api.ts: bm.',
    ].sort());
  });

  it('the bundle strips after the last copy and before any snapshot is read', () => {
    const exp = body(source('core/migration-export.ts'), 'export(transferKey: Buffer');
    const strip = exp.indexOf('this.stripContainedCopies(');
    expect(strip).toBeGreaterThan(exp.indexOf('this.snapshotToTemp(dbName)'));
    expect(strip).toBeGreaterThan(exp.indexOf('this.readSweeps()'));
    expect(strip).toBeLessThan(exp.indexOf('this.readSnapshot('));
    expect(strip).toBeLessThan(exp.indexOf('encryptChunk('));
  });
});
