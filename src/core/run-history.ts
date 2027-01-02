import type { UntrustedCause } from './untrusted-signals.js';
import Database from 'better-sqlite3';
import { basename, join, dirname } from 'node:path';
import { renameSync } from 'node:fs';
import { hkdfSync, randomBytes, randomUUID, createCipheriv, createHmac, createHash } from 'node:crypto';
import { sha256Short } from './utils.js';
import { getLynoxDir } from './config.js';
import { CRYPTO_ALGORITHM, CRYPTO_KEY_LENGTH, CRYPTO_IV_LENGTH, CRYPTO_TAG_LENGTH } from './crypto-constants.js';
import { ENCRYPTED_PREFIX, strictDecrypt, type StrictDecryptResult } from './strict-decrypt.js';
import { ensureDirSync } from './atomic-write.js';
import { SQLITE_BUSY_TIMEOUT_MS, corruptFileLeftInPlace, isCorruptionError, scrubFreedPages, zeroDeletedContent } from './sqlite-constants.js';
import type { CallApiCost, CallContract, CallFiled, GrantLift } from './call-connection.js';
import type { TaskRecord, TriggerRecord, TriggerStatus, TriggerSource, TriggerEffect, InlinePipelineStep, CapabilityContract, ReviewedGrantStamp, ModelTier, PlannedPipeline } from '../types/index.js';
import type { RecordedRunOf, RunRefusedLines } from '../types/pipeline.js';
import { workflowStampState, type WorkflowStampState } from './workflow-stamp.js';
import type { DeliveryDetail, DeliverySummary } from './notification-router.js';
import type { WireSnapshot } from './wire-capture.js';
import { WIRE_CAPTURE_RETENTION_MS, isWireCaptureClosed } from './wire-capture.js';
import { normalizeTier } from '../types/index.js';
import { isOwnerPrincipal, type RequestPrincipal } from './request-principal.js';
import { validateContractAgainstSteps } from '../orchestrator/contract-validation.js';
import * as analytics from './run-history-analytics.js';
import * as persistence from './run-history-persistence.js';
import type { EngineDb } from './engine-db.js';
import { WorkflowStore, type ContentMigrationCounts, type WorkflowAuthorship, type WorkflowGrantRow, type WorkflowRunReads } from './workflow-store.js';
import { migratePipelineBlob, CURRENT_PIPELINE_SCHEMA_VERSION } from './pipeline-schema-migration.js';
import { TriggerStore, type LostWait } from './trigger-store.js';
import type { ContentChatKind, WritingChats } from './content-chats.js';
import { TaskStore, taskRecordToRow } from './task-store.js';
import { HISTORY_MARKERS_DDL } from './history-markers.js';
import { deletedChatGuardDdl, dropDeletedChatGuardDdl } from './deleted-chat-guard.js';
import { findHiddenChar, findHiddenInName, hiddenCharRefusal } from './hidden-text.js';
import { stepIdIssue } from '../orchestrator/step-id.js';
import { templateRefIssue } from '../orchestrator/template-refs.js';

const HISTORY_HKDF_INFO = 'lynox-history-encryption';

/** The key history.db's encrypted columns are stored under, derived from the vault key (see `deriveEngineEncKey`). */
export function deriveHistoryEncKey(vaultKey: string): Buffer {
  return Buffer.from(hkdfSync('sha256', vaultKey, 'lynox-history', HISTORY_HKDF_INFO, CRYPTO_KEY_LENGTH));
}

function getDefaultDbPath(): string {
  return join(getLynoxDir(), 'history.db');
}

export interface RunRecord {
  id: string;
  session_id: string;
  task_hash: string;
  task_text: string;
  response_text: string;
  model_tier: string;
  model_id: string;
  /** Provider this run executed on ('' on pre-v35 rows). */
  provider: string;
  prompt_hash: string;
  tokens_in: number;
  tokens_out: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
  cost_usd: number;
  tool_call_count: number;
  duration_ms: number;
  user_wait_ms: number;
  stop_reason: string;
  // 'aborted' = interrupted before completion (user stop / wall-clock backstop /
  // stale-run takeover) — distinct from 'failed' (a genuine error) so exports,
  // dashboards and the UI can show an intentional interruption as calm, not
  // scary. The `runs.status` column is a bare TEXT (no CHECK), so this is a pure
  // type widening with no schema migration.
  status: 'running' | 'completed' | 'failed' | 'aborted';
  run_type: 'single' | 'batch_parent' | 'batch_item' | 'pipeline_step';
  batch_parent_id: string | null;
  spawn_parent_id: string | null;
  spawn_depth: number;
  context_id: string;
  // Phase 0 of prd/usage-dashboard.md. Lets the dashboard split voice cost
  // from chat cost without re-purposing model_id. Null on pre-v28 rows =
  // treated as 'llm' by aggregation for back-compat.
  kind: 'llm' | 'voice_stt' | 'voice_tts' | null;
  // Generic usage counter whose meaning depends on `kind`:
  //   'llm'        → total tokens (in + out); historically 0, read tokens_in/out instead
  //   'voice_stt'  → seconds of input audio (0 until providers surface duration)
  //   'voice_tts'  → characters of synthesized text
  units: number;
  /**
   * Per-run context-cost composition snapshot (JSON). The `CompositionSnapshot`
   * from context-composition-probe.ts plus `cacheReadTokens`, captured ONCE at
   * run-end from the agent's final `messages[]` — the carried-context cost basis
   * for debugging where a heavy thread's billed size goes. NULL on pre-v36 rows
   * and runs that made no real API call. Pure byte-counts + tool NAMES + dup
   * bytes — no raw content/PII — so stored plaintext (SQL-analytics-friendly).
   */
  composition_json: string | null;
  /**
   * Structured raw error detail for a failed run (status/type/provider-body/
   * cause), distinct from `response_text` (the human-readable message). Lets a
   * debugger tell a 429 from a 400 from an overloaded_error. Encrypted at rest
   * like response_text; the debug-export whole-bundle scrub masks key shapes.
   * NULL on success + pre-v37 rows.
   */
  error_text: string | null;
  created_at: string;
}

/** One persisted context-compaction event (debug-export Tier 2). */
export interface CompactionEventRecord {
  id: string;
  session_id: string;
  /** The run during which compaction fired, if known. */
  run_id: string | null;
  /** 'auto' (≥90% safety net) | 'manual' (/compact, user-triggered). */
  trigger: string;
  /** Estimated occupancy tokens that TRIGGERED compaction (pre-summary). */
  occupancy_before: number;
  /** Estimated occupancy tokens after reset + summary injection. */
  occupancy_after: number;
  /** messages[] length before the reset. */
  messages_before: number;
  /** messages[] length after the summary injection. */
  messages_after: number;
  /** Characters in the generated summary (0 if the summary run failed). */
  summary_chars: number;
  created_at: string;
}

export interface ToolCallRecord {
  id: string;
  run_id: string;
  tool_name: string;
  input_json: string;
  output_json: string;
  duration_ms: number;
  sequence_order: number;
  /** v54: the connection the engine resolved for this call; NULL = unknown (see v54). */
  connection_id?: string | null | undefined;
  connection_created_at?: string | null | undefined;
  /** v65: the grant of that connection the call went out under; NULL = unknown (see v65). */
  grant_id?: string | null | undefined;
  /** v66: the id of the `tool_use` block this row records; NULL = place unknown (see v66). */
  tool_use_id?: string | null | undefined;
  /** v69: the call's outcome, 1 for an error; NULL on a row from before v69 (see v69). */
  is_error?: number | null | undefined;
  /** v69: where the call stood toward the run's contract (`CallContract.state`). */
  contract_state?: string | null | undefined;
  /** v69: the accepted grant the run's contract carries (`CallContract.grantId`) — not `grant_id`. */
  contract_grant_id?: string | null | undefined;
  /** v69: the grant that lifted this call's write (`GrantLift`); NULL when none did. */
  lift_grant_id?: string | null | undefined;
  lift_entry?: string | null | undefined;
  /** v69: how the call's filing for approval ended (`CallFiled`); NULL when it filed nothing. */
  filing?: string | null | undefined;
  approval_id?: string | null | undefined;
}

/**
 * What a row says about its call beyond the call itself (PRD 3f-1b-α), read through
 * {@link callFactsOf}. `unrecorded` is a row written before v69: its outcome and contract were
 * never recorded, which is not the same as `ok` or `none`.
 */
export type CallFactsRead =
  | { recorded: false }
  | {
      recorded: true;
      status: 'ok' | 'error';
      contract: 'none' | 'governing' | 'withheld';
      contractGrantId: string | null;
      lift: { grantId: string; entry: string } | null;
      filing: { outcome: 'queued' | 'not-queued'; approvalId: string | null } | null;
    };

/** The facts {@link ToolCallRecord} holds about its call; `recorded: false` for a pre-v69 row. */
export function callFactsOf(row: ToolCallRecord): CallFactsRead {
  if (row.is_error === null || row.is_error === undefined) return { recorded: false };
  const contract = row.contract_state === 'governing' || row.contract_state === 'withheld' ? row.contract_state : 'none';
  return {
    recorded: true,
    status: row.is_error === 1 ? 'error' : 'ok',
    contract,
    contractGrantId: row.contract_grant_id ?? null,
    lift: row.lift_grant_id ? { grantId: row.lift_grant_id, entry: row.lift_entry ?? '' } : null,
    filing: row.filing === 'queued' || row.filing === 'not-queued' ? { outcome: row.filing, approvalId: row.approval_id ?? null } : null,
  };
}

export interface RunStats {
  total_runs: number;
  /** Chat turns the user took — excludes voice + spawned/batch sub-runs. The
   *  headline "N runs" number; total_runs stays the all-rows count. */
  user_turn_runs: number;
  total_tokens_in: number;
  total_tokens_out: number;
  total_cost_usd: number;
  avg_duration_ms: number;
  cost_by_model: Array<ModelBreakdownEntry>;
}

export interface ModelBreakdownEntry {
  model_id: string;
  cost_usd: number;
  run_count: number;
  tokens_in: number;
  tokens_out: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
}

// Usage Dashboard (PRD: pro/docs/internal/prd/usage-dashboard.md).
// Phase 1 — engine-local aggregation over RunHistory. Managed tiers ignore
// included-credit math here; Phase 3 will fill tier-budget via a control-plane
// proxy. cost in cents (integer) to avoid float rounding in JSON transport.
export interface UsageSummary {
  period: {
    label: string;          // e.g. "Apr 1 – Apr 21"
    start_iso: string;
    end_iso: string;
    source: 'calendar-month' | 'rolling' | 'stripe-billing';
  };
  used_cents: number;
  by_model: Array<{
    model_id: string;
    cost_cents: number;
    run_count: number;
    tokens_in: number;
    tokens_out: number;
    tokens_cache_read: number;
  }>;
  by_kind: Array<{
    kind: 'llm' | 'voice_stt' | 'voice_tts';
    cost_cents: number;
    unit_count: number;   // tokens for llm, characters for voice_tts, seconds for voice_stt
    unit_label: 'tokens' | 'characters' | 'seconds';
    run_count: number;
  }>;
  daily: Array<{ date: string; cost_cents: number }>;  // zero-filled ISO date range
}

/** Per-run data for Pattern Engine analysis. */
export interface AnalysisRun {
  id: string;
  sessionId: string;
  status: string;
  toolNames: string[];
  durationMs: number;
  costUsd: number;
}

/** Thread-level aggregate for insights API. */
export interface ThreadAggregate {
  sessionId: string;
  title: string;
  runCount: number;
  successCount: number;
  failedCount: number;
  toolCounts: Record<string, number>;
  totalDurationMs: number;
  totalCostUsd: number;
  lastRunAt: string;
}

/**
 * A computed KPI metric row — the metrics table's read shape. Defined here (the
 * surviving home after the S5b'-c relocation) rather than imported from the legacy
 * agent-memory.db module it moved off, so it doesn't orphan at the S5b'-d DROP.
 */
export interface MetricRow {
  id: string;
  metric_name: string;
  scope_type: string | null;
  scope_id: string | null;
  value: number;
  sample_count: number;
  window: string;
  computed_at: string;
}

export interface PromptSnapshotRecord {
  hash: string;
  profile_name: string;
  prompt_text: string;
  first_seen_at: string;
}

/**
 * A persisted redacted wire snapshot (extended debug capture, operator surface).
 * snake_case to match the debug-export bundle convention (runs / tool_calls). The
 * `user_message` is REDACTED at capture (secrets catalog scrubbed) and DECRYPTED here
 * for the owner's own export. See {@link import('./wire-capture.js').WireSnapshot}.
 */
export interface WireSnapshotRecord {
  run_id: string;
  turn_index: number;
  model: string;
  provider: string;
  system_prompt_hash: string;
  user_message: string;
  user_message_chars: number;
  tool_names: string[];
  tool_count: number;
  tool_choice: string | null;
  temperature: number | null;
  max_tokens: number;
  ephemeral_tail_present: boolean;
  ephemeral_tail_chars: number;
  captured_at: number;
}

/**
 * The tables an Art. 17 erasure keeps (`RunHistory.deleteAllData`). Neither holds
 * user data, and the engine reads both back: `schema_version` is the migration
 * ledger, and an emptied `model_provenance_backfill_marker` would make every boot
 * run that backfill again. A table belongs here only if both are true. Exported so
 * `erasure-covers-export.test.ts` can hold it against its own, independent list.
 */
export const HISTORY_KEPT_ON_ERASURE: ReadonlySet<string> = new Set(['schema_version', 'model_provenance_backfill_marker']);

function generateId(): string {
  return randomUUID();
}

export function hashTask(text: string): string {
  return sha256Short(text);
}

/** The full SHA-256 of an artifact's text, as `artifact_run_refs.content_sha256` holds it. */
function artifactContentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

const MIGRATIONS: string[] = [
  // v1: Initial schema
  `CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY);
   INSERT OR IGNORE INTO schema_version (version) VALUES (1);

   CREATE TABLE IF NOT EXISTS runs (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL DEFAULT '',
     task_hash TEXT NOT NULL DEFAULT '',
     task_text TEXT NOT NULL DEFAULT '',
     response_text TEXT NOT NULL DEFAULT '',
     model_tier TEXT NOT NULL DEFAULT '',
     model_id TEXT NOT NULL DEFAULT '',
     prompt_hash TEXT NOT NULL DEFAULT '',
     tokens_in INTEGER NOT NULL DEFAULT 0,
     tokens_out INTEGER NOT NULL DEFAULT 0,
     tokens_cache_read INTEGER NOT NULL DEFAULT 0,
     tokens_cache_write INTEGER NOT NULL DEFAULT 0,
     cost_usd REAL NOT NULL DEFAULT 0,
     tool_call_count INTEGER NOT NULL DEFAULT 0,
     duration_ms INTEGER NOT NULL DEFAULT 0,
     stop_reason TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'running',
     run_type TEXT NOT NULL DEFAULT 'single',
     batch_parent_id TEXT,
     spawn_parent_id TEXT,
     spawn_depth INTEGER NOT NULL DEFAULT 0,
     project_dir TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   );

   CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id);
   CREATE INDEX IF NOT EXISTS idx_runs_task_hash ON runs(task_hash);
   CREATE INDEX IF NOT EXISTS idx_runs_created ON runs(created_at);
   CREATE INDEX IF NOT EXISTS idx_runs_batch_parent ON runs(batch_parent_id);
   CREATE INDEX IF NOT EXISTS idx_runs_spawn_parent ON runs(spawn_parent_id);

   CREATE TABLE IF NOT EXISTS run_tool_calls (
     id TEXT PRIMARY KEY,
     run_id TEXT NOT NULL,
     tool_name TEXT NOT NULL,
     input_json TEXT NOT NULL DEFAULT '{}',
     output_json TEXT NOT NULL DEFAULT '',
     duration_ms INTEGER NOT NULL DEFAULT 0,
     sequence_order INTEGER NOT NULL DEFAULT 0,
     FOREIGN KEY (run_id) REFERENCES runs(id)
   );

   CREATE INDEX IF NOT EXISTS idx_tool_calls_run ON run_tool_calls(run_id);

   CREATE TABLE IF NOT EXISTS run_spawns (
     id TEXT PRIMARY KEY,
     parent_run_id TEXT NOT NULL,
     child_run_id TEXT NOT NULL,
     spawn_type TEXT NOT NULL DEFAULT 'thinker',
     depth INTEGER NOT NULL DEFAULT 0,
     FOREIGN KEY (parent_run_id) REFERENCES runs(id),
     FOREIGN KEY (child_run_id) REFERENCES runs(id)
   );

   CREATE INDEX IF NOT EXISTS idx_spawns_parent ON run_spawns(parent_run_id);`,

  // v2: Prompt snapshots
  `INSERT OR IGNORE INTO schema_version (version) VALUES (2);

   CREATE TABLE IF NOT EXISTS prompt_snapshots (
     hash TEXT PRIMARY KEY,
     profile_name TEXT NOT NULL DEFAULT 'default',
     prompt_text TEXT NOT NULL,
     first_seen_at TEXT NOT NULL DEFAULT (datetime('now'))
   );`,

  // v3: Memory embeddings for RAG
  `INSERT OR IGNORE INTO schema_version (version) VALUES (3);

   CREATE TABLE IF NOT EXISTS memory_embeddings (
     id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL DEFAULT '',
     namespace TEXT NOT NULL DEFAULT '',
     text TEXT NOT NULL,
     embedding BLOB NOT NULL,
     embedding_dim INTEGER NOT NULL,
     provider TEXT NOT NULL DEFAULT 'local',
     source_run_id TEXT,
     last_retrieved_at TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   );

   CREATE INDEX IF NOT EXISTS idx_embeddings_project ON memory_embeddings(project_id);
   CREATE INDEX IF NOT EXISTS idx_embeddings_provider ON memory_embeddings(provider);`,

  // v4: Pre-approval audit trail. Pre-approval is gone and nothing writes these tables; they
  // stay, because a database that holds rows in them would lose them to a drop.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (4);

   CREATE TABLE IF NOT EXISTS pre_approval_sets (
     id TEXT PRIMARY KEY,
     task_summary TEXT NOT NULL,
     approved_by TEXT NOT NULL,
     patterns_json TEXT NOT NULL,
     max_uses INTEGER NOT NULL,
     ttl_ms INTEGER NOT NULL,
     run_id TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     FOREIGN KEY (run_id) REFERENCES runs(id)
   );

   CREATE TABLE IF NOT EXISTS pre_approval_events (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     set_id TEXT NOT NULL,
     pattern_idx INTEGER NOT NULL,
     tool_name TEXT NOT NULL,
     match_string TEXT NOT NULL,
     pattern TEXT NOT NULL,
     decision TEXT NOT NULL,
     autonomy_level TEXT,
     run_id TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     FOREIGN KEY (set_id) REFERENCES pre_approval_sets(id),
     FOREIGN KEY (run_id) REFERENCES runs(id)
   );

   CREATE INDEX IF NOT EXISTS idx_pa_events_set ON pre_approval_events(set_id);
   CREATE INDEX IF NOT EXISTS idx_pa_events_run ON pre_approval_events(run_id);
   CREATE INDEX IF NOT EXISTS idx_pa_events_created ON pre_approval_events(created_at);`,

  // v5: Remove spawn_type column (developer track removed)
  `INSERT OR IGNORE INTO schema_version (version) VALUES (5);

   CREATE TABLE IF NOT EXISTS run_spawns_new (
     id TEXT PRIMARY KEY,
     parent_run_id TEXT NOT NULL,
     child_run_id TEXT NOT NULL,
     depth INTEGER NOT NULL DEFAULT 0,
     FOREIGN KEY (parent_run_id) REFERENCES runs(id),
     FOREIGN KEY (child_run_id) REFERENCES runs(id)
   );

   INSERT INTO run_spawns_new (id, parent_run_id, child_run_id, depth)
     SELECT id, parent_run_id, child_run_id, depth FROM run_spawns;

   DROP TABLE run_spawns;
   ALTER TABLE run_spawns_new RENAME TO run_spawns;

   CREATE INDEX IF NOT EXISTS idx_spawns_parent ON run_spawns(parent_run_id);`,

  // v6: Advisor query indexes
  `INSERT OR IGNORE INTO schema_version (version) VALUES (6);
   CREATE INDEX IF NOT EXISTS idx_runs_project_dir ON runs(project_dir);
   CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);`,

  // v7: Pipeline runs & step results
  `INSERT OR IGNORE INTO schema_version (version) VALUES (7);

   CREATE TABLE IF NOT EXISTS pipeline_runs (
     id TEXT PRIMARY KEY,
     manifest_name TEXT NOT NULL,
     status TEXT NOT NULL,
     manifest_json TEXT NOT NULL,
     total_duration_ms INTEGER DEFAULT 0,
     total_cost_usd REAL DEFAULT 0,
     total_tokens_in INTEGER DEFAULT 0,
     total_tokens_out INTEGER DEFAULT 0,
     step_count INTEGER DEFAULT 0,
     parent_run_id TEXT,
     error TEXT,
     started_at TEXT DEFAULT (datetime('now')),
     completed_at TEXT
   );

   CREATE TABLE IF NOT EXISTS pipeline_step_results (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     pipeline_run_id TEXT NOT NULL,
     step_id TEXT NOT NULL,
     status TEXT NOT NULL,
     result TEXT DEFAULT '',
     error TEXT,
     duration_ms INTEGER DEFAULT 0,
     tokens_in INTEGER DEFAULT 0,
     tokens_out INTEGER DEFAULT 0,
     cost_usd REAL DEFAULT 0,
     FOREIGN KEY (pipeline_run_id) REFERENCES pipeline_runs(id)
   );

   CREATE INDEX IF NOT EXISTS idx_pipeline_runs_name ON pipeline_runs(manifest_name);
   CREATE INDEX IF NOT EXISTS idx_pipeline_runs_started ON pipeline_runs(started_at);
   CREATE INDEX IF NOT EXISTS idx_pipeline_step_results_run ON pipeline_step_results(pipeline_run_id);`,

  // v8: Memory scopes — scope registry + embedding scope fields
  `INSERT OR IGNORE INTO schema_version (version) VALUES (8);

   CREATE TABLE IF NOT EXISTS scopes (
     id TEXT PRIMARY KEY,
     type TEXT NOT NULL CHECK(type IN ('global','project','user')),
     name TEXT NOT NULL,
     parent_id TEXT REFERENCES scopes(id),
     metadata TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
   );
   INSERT OR IGNORE INTO scopes (id, type, name) VALUES ('global', 'global', 'Global');

   ALTER TABLE memory_embeddings ADD COLUMN scope_type TEXT NOT NULL DEFAULT 'project';
   ALTER TABLE memory_embeddings ADD COLUMN scope_id TEXT NOT NULL DEFAULT '';
   CREATE INDEX IF NOT EXISTS idx_embeddings_scope ON memory_embeddings(scope_type, scope_id);

   -- Backfill: empty project_id → global scope, others → project scope
   UPDATE memory_embeddings SET scope_type = 'global', scope_id = 'global' WHERE project_id = '';
   UPDATE memory_embeddings SET scope_type = 'project', scope_id = project_id WHERE project_id != '';`,

  // v9: Expand scopes CHECK constraint for organization + client types
  `INSERT OR IGNORE INTO schema_version (version) VALUES (9);

   CREATE TABLE IF NOT EXISTS scopes_new (
     id TEXT PRIMARY KEY,
     type TEXT NOT NULL CHECK(type IN ('global','organization','client','project','user')),
     name TEXT NOT NULL,
     parent_id TEXT REFERENCES scopes_new(id),
     metadata TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
   );

   INSERT OR IGNORE INTO scopes_new (id, type, name, parent_id, metadata, created_at, updated_at)
     SELECT id, type, name, parent_id, metadata, created_at, updated_at FROM scopes;

   DROP TABLE scopes;
   ALTER TABLE scopes_new RENAME TO scopes;`,

  // v10: Advisor suggestion persistence
  `INSERT OR IGNORE INTO schema_version (version) VALUES (10);

   CREATE TABLE IF NOT EXISTS advisor_suggestions (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     run_id TEXT,
     type TEXT NOT NULL,
     priority TEXT NOT NULL,
     title TEXT NOT NULL,
     detail TEXT NOT NULL,
     estimated_impact_json TEXT,
     project_dir TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     FOREIGN KEY (run_id) REFERENCES runs(id)
   );
   CREATE INDEX IF NOT EXISTS idx_advisor_suggestions_project ON advisor_suggestions(project_dir);
   CREATE INDEX IF NOT EXISTS idx_advisor_suggestions_created ON advisor_suggestions(created_at);`,

  // v11: Advisor dismiss tracking
  `INSERT OR IGNORE INTO schema_version (version) VALUES (11);
   ALTER TABLE advisor_suggestions ADD COLUMN dismissed_at TEXT;`,

  // v12: Task management
  `INSERT OR IGNORE INTO schema_version (version) VALUES (12);

   CREATE TABLE IF NOT EXISTS tasks (
     id TEXT PRIMARY KEY,
     title TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','completed')),
     priority TEXT NOT NULL DEFAULT 'medium' CHECK(priority IN ('low','medium','high','urgent')),
     scope_type TEXT NOT NULL DEFAULT 'project',
     scope_id TEXT NOT NULL DEFAULT '',
     due_date TEXT,
     tags TEXT,
     parent_task_id TEXT REFERENCES tasks(id),
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     updated_at TEXT NOT NULL DEFAULT (datetime('now')),
     completed_at TEXT
   );
   CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
   CREATE INDEX IF NOT EXISTS idx_tasks_scope ON tasks(scope_type, scope_id);
   CREATE INDEX IF NOT EXISTS idx_tasks_due_date ON tasks(due_date);
   CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id);`,

  // v13: Tenant isolation
  `INSERT OR IGNORE INTO schema_version (version) VALUES (13);

   CREATE TABLE IF NOT EXISTS tenants (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     config_json TEXT NOT NULL,
     budget_usd REAL NOT NULL DEFAULT 0,
     budget_used_usd REAL NOT NULL DEFAULT 0,
     status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'archived')),
     expires_at TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
   );
   CREATE INDEX IF NOT EXISTS idx_tenants_status ON tenants(status);

   ALTER TABLE runs ADD COLUMN tenant_id TEXT REFERENCES tenants(id);
   CREATE INDEX IF NOT EXISTS idx_runs_tenant ON runs(tenant_id);`,

  // v14: Task assignee
  `INSERT OR IGNORE INTO schema_version (version) VALUES (14);
   ALTER TABLE tasks ADD COLUMN assignee TEXT;
   CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assignee);`,

  // v15: Archetype tracking
  `INSERT OR IGNORE INTO schema_version (version) VALUES (15);
   ALTER TABLE runs ADD COLUMN archetype_id TEXT NOT NULL DEFAULT '';
   CREATE INDEX IF NOT EXISTS idx_runs_archetype ON runs(archetype_id);`,

  // v16: Scope simplification (5 → 3: global, context, user) + project_dir → context_id
  `INSERT OR IGNORE INTO schema_version (version) VALUES (16);

   -- Rebuild scopes table with new CHECK constraint
   CREATE TABLE IF NOT EXISTS scopes_v16 (
     id TEXT PRIMARY KEY,
     type TEXT NOT NULL CHECK(type IN ('global','context','user')),
     name TEXT NOT NULL,
     parent_id TEXT REFERENCES scopes_v16(id),
     metadata TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
   );

   -- Migrate data: map organization/client/project → context
   INSERT OR IGNORE INTO scopes_v16 (id, type, name, parent_id, metadata, created_at, updated_at)
     SELECT id,
            CASE
              WHEN type IN ('organization','client','project') THEN 'context'
              ELSE type
            END,
            name, NULL, metadata, created_at, updated_at
     FROM scopes;

   DROP TABLE IF EXISTS scopes;
   ALTER TABLE scopes_v16 RENAME TO scopes;

   -- Rename runs.project_dir → context_id
   ALTER TABLE runs RENAME COLUMN project_dir TO context_id;
   DROP INDEX IF EXISTS idx_runs_project_dir;
   CREATE INDEX IF NOT EXISTS idx_runs_context_id ON runs(context_id);

   -- Rename advisor_suggestions.project_dir → context_id
   ALTER TABLE advisor_suggestions RENAME COLUMN project_dir TO context_id;
   DROP INDEX IF EXISTS idx_advisor_suggestions_project;
   CREATE INDEX IF NOT EXISTS idx_advisor_suggestions_context ON advisor_suggestions(context_id);

   -- Update memory_embeddings scope_type: project → context
   UPDATE memory_embeddings SET scope_type = 'context' WHERE scope_type = 'project';
   UPDATE memory_embeddings SET scope_type = 'context' WHERE scope_type IN ('organization','client');`,

  // v17: Security audit trail
  `INSERT OR IGNORE INTO schema_version (version) VALUES (17);
   CREATE TABLE IF NOT EXISTS security_events (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     event_type TEXT NOT NULL,
     tool_name TEXT,
     input_preview TEXT,
     decision TEXT NOT NULL,
     autonomy_level TEXT,
     agent_name TEXT,
     run_id TEXT,
     source TEXT,
     detail TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   );
   CREATE INDEX IF NOT EXISTS idx_security_events_type ON security_events(event_type);
   CREATE INDEX IF NOT EXISTS idx_security_events_created ON security_events(created_at);`,

  // v18: Process capture — structured business process extraction from run history
  `INSERT OR IGNORE INTO schema_version (version) VALUES (18);
   CREATE TABLE IF NOT EXISTS processes (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     source_run_id TEXT NOT NULL,
     steps_json TEXT NOT NULL,
     parameters_json TEXT NOT NULL DEFAULT '[]',
     promoted_to_pipeline_id TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     FOREIGN KEY (source_run_id) REFERENCES runs(id)
   );
   CREATE INDEX IF NOT EXISTS idx_processes_source ON processes(source_run_id);`,

  // v19: Drop legacy memory_embeddings table (replaced by Knowledge Graph)
  `INSERT OR IGNORE INTO schema_version (version) VALUES (19);
   DROP TABLE IF EXISTS memory_embeddings;`,

  // v20: Task scheduling + pipeline bridge — cron, watch, run tracking, retries, notifications, pipeline_id
  `INSERT OR IGNORE INTO schema_version (version) VALUES (20);
   ALTER TABLE tasks ADD COLUMN schedule_cron TEXT;
   ALTER TABLE tasks ADD COLUMN next_run_at TEXT;
   ALTER TABLE tasks ADD COLUMN last_run_at TEXT;
   ALTER TABLE tasks ADD COLUMN last_run_result TEXT;
   ALTER TABLE tasks ADD COLUMN last_run_status TEXT;
   ALTER TABLE tasks ADD COLUMN task_type TEXT NOT NULL DEFAULT 'manual';
   ALTER TABLE tasks ADD COLUMN watch_config TEXT;
   ALTER TABLE tasks ADD COLUMN max_retries INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE tasks ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE tasks ADD COLUMN notification_channel TEXT;
   ALTER TABLE tasks ADD COLUMN pipeline_id TEXT;
   CREATE INDEX IF NOT EXISTS idx_tasks_next_run ON tasks(next_run_at);
   CREATE INDEX IF NOT EXISTS idx_tasks_type ON tasks(task_type);`,

  // v21: User wait time tracking — separate AI processing time from user interaction wait
  `INSERT OR IGNORE INTO schema_version (version) VALUES (21);
   ALTER TABLE runs ADD COLUMN user_wait_ms INTEGER NOT NULL DEFAULT 0;`,

  // v22: Persistent conversation threads
  `INSERT OR IGNORE INTO schema_version (version) VALUES (22);

   CREATE TABLE IF NOT EXISTS threads (
     id TEXT PRIMARY KEY,
     title TEXT NOT NULL DEFAULT '',
     model_tier TEXT NOT NULL DEFAULT 'sonnet',
     context_id TEXT NOT NULL DEFAULT '',
     message_count INTEGER NOT NULL DEFAULT 0,
     total_tokens INTEGER NOT NULL DEFAULT 0,
     total_cost_usd REAL NOT NULL DEFAULT 0,
     summary TEXT,
     summary_up_to INTEGER NOT NULL DEFAULT 0,
     is_archived INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
   );
   CREATE INDEX IF NOT EXISTS idx_threads_updated ON threads(updated_at);
   CREATE INDEX IF NOT EXISTS idx_threads_archived ON threads(is_archived);

   CREATE TABLE IF NOT EXISTS thread_messages (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
     seq INTEGER NOT NULL,
     role TEXT NOT NULL,
     content_json TEXT NOT NULL,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   );
   CREATE INDEX IF NOT EXISTS idx_thread_messages_thread ON thread_messages(thread_id, seq);`,

  // v23: Track model tier on pipeline step results for history-based cost estimation
  `INSERT OR IGNORE INTO schema_version (version) VALUES (23);
   ALTER TABLE pipeline_step_results ADD COLUMN model_tier TEXT NOT NULL DEFAULT '';`,

  // v24: Favorite/pin threads
  `INSERT OR IGNORE INTO schema_version (version) VALUES (24);
   ALTER TABLE threads ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0;
   CREATE INDEX IF NOT EXISTS idx_threads_favorite ON threads(is_favorite);`,

  // v25: Resumable pending prompts (ask_user / ask_secret)
  `INSERT OR IGNORE INTO schema_version (version) VALUES (25);

   CREATE TABLE IF NOT EXISTS pending_prompts (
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
     expires_at TEXT NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_pending_prompts_session ON pending_prompts(session_id, status);`,

  // v26: Per-thread knowledge extraction toggle
  `INSERT OR IGNORE INTO schema_version (version) VALUES (26);
   ALTER TABLE threads ADD COLUMN skip_extraction INTEGER NOT NULL DEFAULT 0;`,

  // v27: Multi-question (tabs) support + unicity per session + partial-answer
  // persistence for reconnect-mid-batch. Any pending prompts from v26 and
  // earlier are expired — on a cold start the engine calls expireUnparked()
  // anyway, so this is a no-op in practice but makes the UNIQUE index safe
  // to add.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (27);
   UPDATE pending_prompts SET status = 'expired' WHERE status = 'pending';
   ALTER TABLE pending_prompts ADD COLUMN questions_json TEXT;
   ALTER TABLE pending_prompts ADD COLUMN partial_answers_json TEXT;
   CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_prompts_session_unique
     ON pending_prompts(session_id) WHERE status = 'pending';`,

  // v28: Voice usage separation for the Usage Dashboard (Phase 0 of
  // prd/usage-dashboard.md). `kind` distinguishes LLM runs from voice
  // STT/TTS runs so the dashboard can show voice cost as its own line
  // item instead of folding it into chat cost. `units` is a generic
  // unit counter interpreted per-kind (chars for TTS, seconds for STT,
  // tokens for LLM via existing columns). Both are nullable / default 0
  // so every pre-v28 row reads as an LLM run without a migration backfill.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (28);
   ALTER TABLE runs ADD COLUMN kind TEXT;
   ALTER TABLE runs ADD COLUMN units INTEGER NOT NULL DEFAULT 0;
   CREATE INDEX IF NOT EXISTS idx_runs_kind ON runs(kind);`,

  // v29: Distinguish server-side ask_secret failures from user cancel.
  // Pre-v29 the UI mapped vault 403 (managed write-allowlist) and 5xx
  // (vault write error) to the same `answer_saved = 0` row that a real
  // user-cancel produced — so the agent saw "User canceled" for every
  // tool-key on managed hosting and started offering plaintext fallbacks.
  // `answer_error` is NULL when the row is a real saved/cancel; non-NULL
  // when the answer was actually a server-side rejection. See ask-secret
  // tool + http-api /secret-saved endpoint for the wire shape.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (29);
   ALTER TABLE pending_prompts ADD COLUMN answer_error TEXT;`,

  // v30: Per-message LLM usage. Each run stamps its token/cost totals onto
  // its final assistant message so the per-message footer survives a thread
  // resume — usage previously lived only in memory during the run and was
  // lost on reload. Nullable: pre-v30 rows (and failed runs) read as NULL,
  // which the UI renders exactly as today (no footer).
  `INSERT OR IGNORE INTO schema_version (version) VALUES (30);
   ALTER TABLE thread_messages ADD COLUMN usage_json TEXT;`,

  // v31: Widen tasks.status CHECK constraint to admit 'failed'.
  // A one-shot task that fails permanently (no retries remaining) must be
  // moved to a terminal state OTHER than 'completed' so the user sees it as
  // failed in the UI. Without this widening, recordTaskRun cannot persist
  // status='failed' (SQLite CHECK rejects the row) and the runaway-loop fix
  // would crash instead of doing its job. SQLite cannot ALTER a CHECK
  // constraint in place — the table must be recreated. Every column, FK,
  // index, and row from the pre-v31 tasks table is preserved verbatim;
  // only the CHECK clause changes (adds 'failed' to the enum).
  `INSERT OR IGNORE INTO schema_version (version) VALUES (31);

   CREATE TABLE IF NOT EXISTS tasks_v31 (
     id TEXT PRIMARY KEY,
     title TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','completed','failed')),
     priority TEXT NOT NULL DEFAULT 'medium' CHECK(priority IN ('low','medium','high','urgent')),
     scope_type TEXT NOT NULL DEFAULT 'project',
     scope_id TEXT NOT NULL DEFAULT '',
     due_date TEXT,
     tags TEXT,
     parent_task_id TEXT REFERENCES tasks_v31(id),
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     updated_at TEXT NOT NULL DEFAULT (datetime('now')),
     completed_at TEXT,
     assignee TEXT,
     schedule_cron TEXT,
     next_run_at TEXT,
     last_run_at TEXT,
     last_run_result TEXT,
     last_run_status TEXT,
     task_type TEXT NOT NULL DEFAULT 'manual',
     watch_config TEXT,
     max_retries INTEGER NOT NULL DEFAULT 0,
     retry_count INTEGER NOT NULL DEFAULT 0,
     notification_channel TEXT,
     pipeline_id TEXT
   );

   INSERT INTO tasks_v31 (
     id, title, description, status, priority, scope_type, scope_id,
     due_date, tags, parent_task_id, created_at, updated_at, completed_at,
     assignee, schedule_cron, next_run_at, last_run_at, last_run_result,
     last_run_status, task_type, watch_config, max_retries, retry_count,
     notification_channel, pipeline_id
   )
   SELECT
     id, title, description, status, priority, scope_type, scope_id,
     due_date, tags, parent_task_id, created_at, updated_at, completed_at,
     assignee, schedule_cron, next_run_at, last_run_at, last_run_result,
     last_run_status, task_type, watch_config, max_retries, retry_count,
     notification_channel, pipeline_id
   FROM tasks;

   DROP TABLE tasks;
   ALTER TABLE tasks_v31 RENAME TO tasks;

   CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
   CREATE INDEX IF NOT EXISTS idx_tasks_scope ON tasks(scope_type, scope_id);
   CREATE INDEX IF NOT EXISTS idx_tasks_due_date ON tasks(due_date);
   CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id);
   CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assignee);
   CREATE INDEX IF NOT EXISTS idx_tasks_next_run ON tasks(next_run_at);
   CREATE INDEX IF NOT EXISTS idx_tasks_type ON tasks(task_type);`,

  // v32: Display-only thread messages (B-full). A failed turn (provider
  // error, fail-closed managed-credit block) must persist for DISPLAY so it
  // survives a reload, but must NOT linger in the model's context — B-light's
  // interim synthetic assistant note did both because thread_messages was the
  // single source for both render history AND the API message array. This
  // flag splits them: rows with display_only=1 are projected to the UI but
  // excluded from the API-context hydration (session-store) and from the
  // usage-stamp target. Default 0 = ordinary API message (pre-v32 rows + every
  // normal turn), so existing threads are unchanged.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (32);
   ALTER TABLE thread_messages ADD COLUMN display_only INTEGER NOT NULL DEFAULT 0;`,

  // v33: Persist the multi-select flag for resumable ask_user prompts. A
  // single-question ask_user can opt into multi-select pills (meta.multiSelect):
  // the flag was sent in the live SSE `prompt` event but never stored, so a
  // reconnect via /pending-prompt re-rendered it as single-select. Nullable add:
  // pre-v33 rows + ordinary single-select prompts read as NULL (= single-select).
  `INSERT OR IGNORE INTO schema_version (version) VALUES (33);
   ALTER TABLE pending_prompts ADD COLUMN multi_select INTEGER;`,
  // v34: Active-run registry mirror. Chat runs need a client-queryable,
  // restart-survivable record of which thread has a live run (GET
  // /api/runs/active + the nav indicator), independent of the SSE connection
  // that is today the only liveness signal (in-memory runningSessions). On a
  // clean boot the engine sweeps any rows left 'running'/'awaiting_input' to
  // 'interrupted' — a restart kills the in-flight run, there is no cross-restart
  // resume. No PII: status, seqs and timestamps only. The *_seq columns default
  // 0 and are populated once the resumable event buffer lands (Tier 2).
  // (v33 = pending_prompts.multi_select, shipped in a sibling PR.)
  `INSERT OR IGNORE INTO schema_version (version) VALUES (34);
   CREATE TABLE IF NOT EXISTS active_runs (
     run_id TEXT PRIMARY KEY,
     thread_id TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'running'
       CHECK(status IN ('running','awaiting_input','done','error','interrupted')),
     started_at TEXT NOT NULL DEFAULT (datetime('now')),
     last_activity TEXT NOT NULL DEFAULT (datetime('now')),
     last_event_seq INTEGER NOT NULL DEFAULT 0,
     last_persisted_seq INTEGER NOT NULL DEFAULT 0,
     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
   );
   CREATE INDEX IF NOT EXISTS idx_active_runs_thread ON active_runs(thread_id);`,

  // v35: provider on runs — spend rolls up to (model_tier, provider, model_id)
  // for provider-agnostic routing observability (a run records WHICH provider it
  // executed on, not just the tier/model). Additive, default '' for old rows.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (35);
   ALTER TABLE runs ADD COLUMN provider TEXT NOT NULL DEFAULT '';
   CREATE INDEX IF NOT EXISTS idx_runs_provider ON runs(provider);`,

  // v36: Per-run context-cost composition (debug-export Tier 2). Persists the
  // composition snapshot that was previously ONLY available flag-gated in the
  // ~/.lynox/context-cost.jsonl, so it rides every thread's debug-export for
  // free and survives with the thread — no JSONL read, no tenant access. Pure
  // byte-counts + tool names (no PII) → plaintext. Nullable: pre-v36 rows + runs
  // with no real API call read NULL (export omits composition).
  `INSERT OR IGNORE INTO schema_version (version) VALUES (36);
   ALTER TABLE runs ADD COLUMN composition_json TEXT;`,

  // v37: Raw structured error detail on a failed run (debug-export Tier 2).
  // Distinct from response_text (the human message): status/type/provider-body/
  // cause, so a debugger can tell apart provider failure classes (429 vs 400 vs
  // overloaded). Encrypted at rest (the column may echo request fragments).
  // Nullable: NULL on success + pre-v37 rows.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (37);
   ALTER TABLE runs ADD COLUMN error_text TEXT;`,

  // v38: Persisted compaction events (debug-export Tier 2). Compaction silently
  // reshapes the carried context (and thus the cache-read cost floor); without a
  // record, a debugger inspecting a thread can't see WHEN/why the context was
  // reset or how much it dropped. One row per compaction (auto + manual). No
  // PII: counts + a trigger label only.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (38);
   CREATE TABLE IF NOT EXISTS compaction_events (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL,
     run_id TEXT,
     trigger TEXT NOT NULL DEFAULT 'manual',
     occupancy_before INTEGER NOT NULL DEFAULT 0,
     occupancy_after INTEGER NOT NULL DEFAULT 0,
     messages_before INTEGER NOT NULL DEFAULT 0,
     messages_after INTEGER NOT NULL DEFAULT 0,
     summary_chars INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   );
   CREATE INDEX IF NOT EXISTS idx_compaction_events_session ON compaction_events(session_id);`,

  // v39 (Slice B2): scheduling a saved workflow on cron carries its bound param
  // VALUES (the cron run can't prompt) + a per-workflow kill-switch. `enabled`
  // defaults to 1 so every pre-existing scheduled task stays running.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (39);
   ALTER TABLE tasks ADD COLUMN pipeline_params TEXT;
   ALTER TABLE tasks ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
   CREATE INDEX IF NOT EXISTS idx_tasks_pipeline_enabled ON tasks(enabled) WHERE task_type = 'pipeline';`,

  // v40 (Slice B3): per-thread unread state for the Agent→User escalation
  // primitive (a failed run / a watcher finding opens or bumps an UNREAD chat
  // thread with context). Existing threads start read (DEFAULT 0).
  `INSERT OR IGNORE INTO schema_version (version) VALUES (40);
   ALTER TABLE threads ADD COLUMN is_unread INTEGER NOT NULL DEFAULT 0;`,

  // v41 (Slice C2): link a pipeline_runs execution back to the saved workflow it
  // ran. A run → workflow mapping only existed via the scheduling task
  // (task.pipeline_id); the failed-run → fix-in-chat flow needs it from the run
  // itself so diagnose/edit/re-run can resolve the workflow from a run id.
  // Nullable: ad-hoc / inline (non-saved-workflow) runs have no source workflow.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (41);
   ALTER TABLE pipeline_runs ADD COLUMN workflow_id TEXT;`,

  // v42: split the conflated \`tasks\` table into TWO primitives (pre-customer
  // foundation, so no later live-customer-data migration is needed):
  //   - \`tasks\`     = USER-TODOs (project-management work lynox tracks FOR the
  //                     user: title/due_date/priority/status, assignee=user, the
  //                     "perceive/track" side — NEVER fired by the WorkerLoop).
  //   - \`triggers\`  = AGENT-TRIGGER rows (cron/watch/pipeline/reminder/backup,
  //                     assignee=lynox, next_run_at — the "act" side, fired by the
  //                     WorkerLoop).
  // A row is a TRIGGER if it carries ANY firing/agent attribute; the predicate is
  // NULL-safe (COALESCE) so a bare user-TODO (assignee NULL/user, no schedule,
  // never fired, task_type='manual') stays in \`tasks\`. Runs inside the single
  // boot transaction (atomic/crash-safe). Scope = TODO⟂trigger ONLY — the trigger
  // sub-types stay as-is (no grand "Trigger primitive" here, by design).
  `INSERT OR IGNORE INTO schema_version (version) VALUES (42);

   CREATE TABLE IF NOT EXISTS triggers (
     id TEXT PRIMARY KEY,
     title TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','completed','failed')),
     assignee TEXT,
     scope_type TEXT NOT NULL DEFAULT 'project',
     scope_id TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     updated_at TEXT NOT NULL DEFAULT (datetime('now')),
     schedule_cron TEXT,
     next_run_at TEXT,
     last_run_at TEXT,
     last_run_result TEXT,
     last_run_status TEXT,
     task_type TEXT NOT NULL DEFAULT 'manual',
     watch_config TEXT,
     max_retries INTEGER NOT NULL DEFAULT 0,
     retry_count INTEGER NOT NULL DEFAULT 0,
     notification_channel TEXT,
     pipeline_id TEXT,
     pipeline_params TEXT,
     enabled INTEGER NOT NULL DEFAULT 1
   );

   INSERT INTO triggers (
     id, title, description, status, assignee, scope_type, scope_id, created_at, updated_at,
     schedule_cron, next_run_at, last_run_at, last_run_result, last_run_status, task_type,
     watch_config, max_retries, retry_count, notification_channel, pipeline_id, pipeline_params, enabled
   )
   SELECT
     id, title, description, status, assignee, scope_type, scope_id, created_at, updated_at,
     schedule_cron, next_run_at, last_run_at, last_run_result, last_run_status, task_type,
     watch_config, max_retries, retry_count, notification_channel, pipeline_id, pipeline_params, enabled
   FROM tasks
   WHERE COALESCE(assignee,'') = 'lynox'
      OR next_run_at IS NOT NULL
      OR schedule_cron IS NOT NULL
      OR pipeline_id IS NOT NULL
      OR watch_config IS NOT NULL
      OR last_run_at IS NOT NULL
      OR COALESCE(task_type,'manual') <> 'manual';

   CREATE INDEX IF NOT EXISTS idx_triggers_next_run ON triggers(next_run_at);
   CREATE INDEX IF NOT EXISTS idx_triggers_type ON triggers(task_type);
   CREATE INDEX IF NOT EXISTS idx_triggers_pipeline_enabled ON triggers(enabled) WHERE task_type = 'pipeline';
   CREATE INDEX IF NOT EXISTS idx_triggers_scope ON triggers(scope_type, scope_id);

   CREATE TABLE tasks_v42 (
     id TEXT PRIMARY KEY,
     title TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','in_progress','completed','failed')),
     priority TEXT NOT NULL DEFAULT 'medium' CHECK(priority IN ('low','medium','high','urgent')),
     assignee TEXT,
     scope_type TEXT NOT NULL DEFAULT 'project',
     scope_id TEXT NOT NULL DEFAULT '',
     due_date TEXT,
     tags TEXT,
     parent_task_id TEXT REFERENCES tasks_v42(id),
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     updated_at TEXT NOT NULL DEFAULT (datetime('now')),
     completed_at TEXT
   );

   INSERT INTO tasks_v42 (
     id, title, description, status, priority, assignee, scope_type, scope_id,
     due_date, tags, parent_task_id, created_at, updated_at, completed_at
   )
   SELECT
     id, title, description, status, priority, assignee, scope_type, scope_id,
     due_date, tags,
     -- A subtask whose parent moved to \`triggers\` would dangle the self-FK
     -- (\`parent_task_id REFERENCES tasks_v42(id)\`) and, with foreign_keys=ON,
     -- abort the whole boot migration → the catch in _openOrRecreate would
     -- rename the entire history DB to .corrupt = total tenant data loss. Null
     -- such a cross-table parent ref; TODO↔TODO subtask links are preserved.
     CASE WHEN parent_task_id IN (
            SELECT id FROM tasks WHERE
                 COALESCE(assignee,'') = 'lynox' OR next_run_at IS NOT NULL
              OR schedule_cron IS NOT NULL OR pipeline_id IS NOT NULL
              OR watch_config IS NOT NULL OR last_run_at IS NOT NULL
              OR COALESCE(task_type,'manual') <> 'manual'
          ) THEN NULL ELSE parent_task_id END,
     created_at, updated_at, completed_at
   FROM tasks
   WHERE NOT (
        COALESCE(assignee,'') = 'lynox'
     OR next_run_at IS NOT NULL
     OR schedule_cron IS NOT NULL
     OR pipeline_id IS NOT NULL
     OR watch_config IS NOT NULL
     OR last_run_at IS NOT NULL
     OR COALESCE(task_type,'manual') <> 'manual'
   );

   DROP TABLE tasks;
   ALTER TABLE tasks_v42 RENAME TO tasks;

   CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
   CREATE INDEX IF NOT EXISTS idx_tasks_scope ON tasks(scope_type, scope_id);
   CREATE INDEX IF NOT EXISTS idx_tasks_due_date ON tasks(due_date);
   CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id);
   CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assignee);`,

  // v43: Widen pending_prompts.prompt_type CHECK to admit 'connect_mail' and
  // add a payload_json column. The new `connect_mail` prompt lets the agent
  // stage a mailbox (preset/autodiscover) and hand off to an in-chat consent
  // step where the user enters the app-password — the password goes straight
  // to POST /api/mail/accounts, never through the agent/model context. The
  // staged account fields ride in payload_json. SQLite cannot ALTER a CHECK
  // constraint in place — the table must be recreated.
  //
  // Unlike the tasks rebuilds (v31/v42), this DROPs and recreates instead of
  // INSERT..SELECT-preserving rows, on the premise that pending_prompts was
  // EPHEMERAL: a pending prompt is bound to a live SSE connection that a
  // restart already severed, and the engine expires what is left pending on
  // every cold boot (see v27). DROP IF EXISTS also tolerates a table that a
  // minimal seed never created.
  //
  // Premise withdrawn 2026-09-06 (#1331): since then a pending question a
  // trigger is parked on outlives a restart by design — expireUnparked()
  // (prompt-store.ts) skips rows with a trigger_id. That cannot reach this
  // migration: trigger_id arrives with v53, so a table that still runs v43
  // holds no parked question. What the DROP does discard is the table's
  // history: its closed (answered or expired) rows, and the pending rows of the
  // process that ended, which the boot sweep would only have marked expired.
  // Outside a full data erasure (deleteAllData) such rows are kept and read by
  // id (getById, closed_reason). So no question that could still be answered
  // is lost, and the prompt history of a database from before v43 is not
  // carried over.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (43);

   DROP TABLE IF EXISTS pending_prompts;

   CREATE TABLE pending_prompts (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL,
     prompt_type TEXT NOT NULL CHECK(prompt_type IN ('ask_user','ask_secret','connect_mail')),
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
     multi_select INTEGER,
     payload_json TEXT
   );

   CREATE INDEX IF NOT EXISTS idx_pending_prompts_session ON pending_prompts(session_id, status);
   CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_prompts_session_unique
     ON pending_prompts(session_id) WHERE status = 'pending';`,

  // v44 (Foundation Rework v2, S3f verb write-cutover): reads AND writes for the verb
  // DEFINITIONS (triggers + saved workflows) are now on engine.db (TriggerStore /
  // WorkflowStore). The legacy history.db stores are RETIRED FROM READS — but this
  // migration is DELIBERATELY NON-DESTRUCTIVE (a pure version stamp):
  //   - The legacy `triggers` table + the workflow-DEFINITION `pipeline_runs` rows
  //     (status='planned'/'executed') STAY DORMANT. A boot-time copy (engine.ts →
  //     VerbGraphBackfill, gated exactly-once by engine.db `verb_backfill_marker`)
  //     moves them into engine.db on the upgrade boot, so a v1.22.0→v2.0.0 tenant
  //     keeps its full automation surface. Dropping them HERE would be forward-only
  //     data-loss: v1.22.0 shipped no verb arc, so on the upgrade boot engine.db is
  //     still empty when this runs — there is nothing to fall back to. (The earlier
  //     "run the s3-backfill CLI on the PRE-S3f image first" playbook was
  //     unexecutable: v1.22.0 has no such CLI, and the released one is tasks-only.)
  //   - Leaving the legacy rows in place is the ROLLBACK NET (image-revert stays
  //     healthy — the pre-migration code still finds its triggers) and lets the boot
  //     copy self-heal after an engine.db recreate. The actual DROP is DEFERRED to a
  //     future release, once the fleet is confirmed migrated — the same deferred-drop
  //     pattern as the v45 metrics move (legacy table dormant until a later DROP).
  `INSERT OR IGNORE INTO schema_version (version) VALUES (44);`,

  // v45 (Foundation Rework v2, S5b'-c metrics relocation): the KPI `metrics` table
  // moves agent-memory.db → history.db. KpiEngine already READS its inputs from
  // history.db `runs`/`tool_calls` and only WROTE the computed metrics to the legacy
  // DB — a cross-file seam. Collapsing it here (writer + reader both on history.db)
  // removes the KpiEngine→AgentMemoryDb dependency and de-legacies the metrics layer
  // ahead of the S5b'-d agent-memory.db DROP. Same shape as the legacy table
  // (agent-memory-db.ts v1). Pure telemetry — no PII, no encryption, flag-independent
  // (unlike the flag-gated subject-graph lifecycle). Mirrors the v2 episodes move
  // ("data now lives in RunHistory"). The legacy `metrics` table stays dormant (no
  // writer) until the S5b'-d DROP.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (45);

   CREATE TABLE IF NOT EXISTS metrics (
     id TEXT PRIMARY KEY,
     metric_name TEXT NOT NULL,
     scope_type TEXT,
     scope_id TEXT,
     value REAL NOT NULL,
     sample_count INTEGER NOT NULL DEFAULT 1,
     window TEXT NOT NULL DEFAULT 'all_time',
     computed_at TEXT NOT NULL
   );

   CREATE INDEX IF NOT EXISTS idx_metrics_name ON metrics(metric_name, window);`,

  // v46 — Context-Hierarchy Scoping (Foundation Rework v2), Slice A: give the
  // thread↔subject anchor a functional seat on the LIVE threads table. The engine.db
  // threads mirror already carries `primary_subject_id` (with a real subjects FK) but
  // that table stays empty until the thread-spine-cutover — live threads run here in
  // history.db. Fork A: seat the anchor here now, decoupled from that cutover (the
  // 2-seat consolidation becomes a named step of it). Soft ref — no cross-DB FK is
  // possible (subjects live in engine.db). The un-guarded ADD COLUMN is safe: the
  // runner only execs MIGRATIONS[i>=currentVersion], so v46 runs exactly once.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (46);

   ALTER TABLE threads ADD COLUMN primary_subject_id TEXT;
   CREATE INDEX IF NOT EXISTS idx_threads_primary_subject ON threads(primary_subject_id);`,

  // v47 — Model Execution Policy Wave P1, provenance:
  // record WHO chose a thread's `model_tier`, so a sticky
  // per-thread pick (D18) is distinguishable from a machine default. The picker
  // already ships (#958/#960/#964) writing real user picks into `model_tier` with
  // no way to tell them from defaults — this column starts capturing that. Three
  // values (`'user'` deliberate pick · `'default'` new thread, picker untouched ·
  // `'unknown'` origin not observed). ADVISORY-ONLY: it MUST NOT gate any tier/
  // cost/capability decision (it is client-supplied → a client could lie), so a
  // mislabel authorises nothing. Column-ADD is O(1) metadata; every existing row
  // starts `'unknown'`. The `≠default → 'user'` RECOVERY of pre-column picks is a
  // gated boot-backfill in engine.ts (needs the per-instance `default_tier` +
  // legacy brand-name normalisation, neither expressible in static migration SQL).
  // Un-guarded ADD COLUMN is safe: the runner execs MIGRATIONS[i>=currentVersion],
  // so v47 runs exactly once.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (47);
   ALTER TABLE threads ADD COLUMN model_tier_source TEXT NOT NULL DEFAULT 'unknown';`,

  // v48 — Model Execution Policy Wave P1, run attribution (D21): a
  // cron/WorkerLoop-fired run must be distinguishable from a user chat turn so the
  // policy is auditable ("what did my nightly automation burn?"). A SEPARATE
  // nullable column, NOT a new `run_type` value — `run_type` is a closed structural
  // union feeding the usage/billing filters, and a new value could silently pass
  // them + miscount automation as user turns (product-not-sum at the schema level).
  // Nullable: every pre-v48 row (and any run without an explicit origin) reads NULL
  // = "unattributed / legacy". Plumbed from the worker call sites → run() →
  // insertRun; the HistoryView surface is a fast P1-follow (data accrues now).
  `INSERT OR IGNORE INTO schema_version (version) VALUES (48);
   ALTER TABLE runs ADD COLUMN trigger_origin TEXT;`,

  // v49 — Model Execution Policy Wave P1: the exactly-once marker for the
  // provenance RECOVERY backfill. The v47 column starts every existing
  // row at 'unknown'; a boot-backfill in engine.ts then labels a thread whose tier
  // differs from the instance default as a likely deliberate pick ('user'). That
  // recovery needs the per-instance `default_tier` + legacy brand-name
  // normalisation — neither expressible in static migration SQL — so it runs in
  // engine.ts, gated exactly-once by THIS marker (mirrors engine.db's
  // `verb_backfill_marker`). Flag-independent (history.db only, no engine.db).
  `INSERT OR IGNORE INTO schema_version (version) VALUES (49);
   CREATE TABLE IF NOT EXISTS model_provenance_backfill_marker (
     id INTEGER PRIMARY KEY,
     done INTEGER NOT NULL DEFAULT 0
   );
   INSERT OR IGNORE INTO model_provenance_backfill_marker (id, done) VALUES (1, 0);`,

  // v50 — Extended debug capture, operator surface (pro
  // docs/internal/prd/extended-debug-capture.md §9 step 2). Mirrors prompt_snapshots:
  // per (run_id, turn_index) it stores the REDACTED fully-assembled outbound request
  // — "what the model actually saw". `user_message` is the FULL last user message
  // incl. the ephemeral tail with the <secrets> catalog scrubbed at capture time
  // (redactWireUserMessage) AND encrypted at rest (this._enc, like runs.task_text) —
  // it is redacted-but-personal owner data. `system_prompt_hash` points into
  // prompt_snapshots (the big system text is not duplicated per turn). Written ONLY
  // when the owner-consent `debug_wire_capture` setting is on. Pruned when the thread
  // is deleted (DELETE /api/threads/:id → the `wire-snapshots` sink, thread-erasure.ts), when a run
  // is explicitly removed (deleteRun cascade), and by age: rows older than
  // WIRE_CAPTURE_RETENTION_MS go at engine boot and on the hourly sweep
  // (pruneExpiredWireSnapshots). (This comment said "there is no time-based prune" until
  // that existed.)
  `INSERT OR IGNORE INTO schema_version (version) VALUES (50);
   CREATE TABLE IF NOT EXISTS wire_snapshots (
     run_id TEXT NOT NULL,
     turn_index INTEGER NOT NULL,
     model TEXT NOT NULL,
     provider TEXT NOT NULL,
     system_prompt_hash TEXT NOT NULL,
     user_message TEXT NOT NULL,
     user_message_chars INTEGER NOT NULL,
     tool_names TEXT NOT NULL,
     tool_count INTEGER NOT NULL,
     tool_choice TEXT,
     temperature REAL,
     max_tokens INTEGER NOT NULL,
     ephemeral_tail_present INTEGER NOT NULL,
     ephemeral_tail_chars INTEGER NOT NULL,
     captured_at INTEGER NOT NULL,
     PRIMARY KEY (run_id, turn_index)
   );`,

  // v51: Frame/value segments for confirmation prompts. `question` stays the
  // flattened text (the CLI, the logs and any client that predates this read
  // it); `segments_json` carries which spans the SYSTEM wrote and which were
  // interpolated, so the renderer can put values in text nodes instead of
  // parsing them as markdown. NULL means "all frame" — every prompt written
  // before this migration, and every caller still passing a plain string.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (51);
   ALTER TABLE pending_prompts ADD COLUMN segments_json TEXT;`,

  // v52: Who asked. A prompt raised from inside a pipeline step has no visible
  // cause in the thread (the step's tool calls carry an empty `context_id` and
  // never enter `thread_messages`), so the workflow/step that asked rides the
  // prompt itself. The live SSE events already carried `step_id`/`step_task`;
  // without this column a page reload resolved through /pending-prompt and the
  // restored dialog lost the provenance again — i.e. the fix would have held
  // right up until someone refreshed, which is when a long workflow is most
  // likely to be waiting. NULL = no origin: every pre-v52 row and every prompt
  // the main agent raises, where the cause is on screen anyway.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (52);
   ALTER TABLE pending_prompts ADD COLUMN origin_json TEXT;`,

  // v53 (durable wait state, PRD-DURABLE-WAIT-STATE §0 E4b): which trigger, if
  // any, is parked on this prompt. NULL for every question the agent raises in a
  // normal chat turn — the overwhelming majority — and set only when the asking
  // run belongs to a trigger.
  //
  // The pointer sits on the PROMPT side, and the direction is the load-bearing
  // part. `triggers` lives in engine.db, `pending_prompts` here in history.db;
  // they are separate SQLite files and the tree has no ATTACH, so neither a
  // foreign key nor a JOIN is available in either direction. What decides the side
  // is `expireUnparked()` (prompt-store.ts), which the engine runs on every cold boot
  // and which today expires all `status='pending'` rows unconditionally: with the
  // pointer here, the exception that lets a parked trigger's question survive a
  // restart is a purely local predicate on this table. On the trigger side it
  // would need the cross-file lookup that does not exist.
  //
  // A SOFT reference, like `triggers.last_run_id` pointing the other way across
  // the same file boundary: no FK, no ON DELETE.
  //
  // The boot exception that reads this column landed in wave 3: `expireUnparked()`
  // (prompt-store.ts) skips `trigger_id IS NOT NULL` at both lifecycle boundaries,
  // so a parked trigger's question now survives a restart. What v27 and v43 say
  // above still holds for every other row. A trigger deleted while parked leaves
  // a pointer to nothing, and such a row is bounded by its own `expires_at`,
  // which the 5-minute `expireOld()` sweep (engine.ts) enforces independently.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (53);
   ALTER TABLE pending_prompts ADD COLUMN trigger_id TEXT;`,

  // v54 (source connection, first cut): which connection a tool call went through,
  // as the engine resolved it — `connections.id` and that row's `created_at` at call
  // time (core/call-connection.ts). Written only from the resolver; no tool input
  // reaches these columns.
  //
  // NULL means UNKNOWN, not "no connection". Every row written before v54 is NULL
  // and is not backfilled: the host is in `input_json`, but which profile owned it
  // then is not recorded anywhere, and guessing from today's profiles would write a
  // claim the data cannot carry. After v54, NULL still also covers calls whose host
  // resolved no profile (incl. a host variant the profile does not name, and a host
  // two profiles share), pipeline-step calls (written by runner.ts from stream
  // events, which do not carry the stamp), and every tool other than http_request.
  // `connection_created_at` alone is also NULL on an instance without engine.db.
  // A stamped row means "the URL's host belonged to this profile", written before
  // the request is sent — a call refused after that point (`output_json` non-empty)
  // carries it too; one refused earlier (rate limits, a CRLF header) does not.
  // The column is a lower bound; never read it as "everything from connection X".
  //
  // Plaintext, unlike input_json/output_json: a profile id and a timestamp, the same
  // values engine.db already holds in plaintext, and a future delete has to select
  // on them.
  //
  // A SOFT reference across files (`connections` is in engine.db): no FK, no
  // ON DELETE, so the value outlives the connection row — the point of keeping it.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (54);
   ALTER TABLE run_tool_calls ADD COLUMN connection_id TEXT;
   ALTER TABLE run_tool_calls ADD COLUMN connection_created_at TEXT;`,
  // v55: the run claim for POST /api/workflows/:id/run (PRD idempotency-bulk-first §3.1).
  //
  // `(workflow_id, key)` is the PRIMARY KEY and therefore the refusal: a second call
  // with the same key loses the INSERT, which is how the route learns it is a repeat.
  // The PRIMARY KEY must NOT span `run_id` — a restart swaps that column, and a key over
  // all three would make every restart a fresh claim, so the refusal would never fire.
  // (This said "the index" until a refuter read it against the line four below, which
  // creates an index ON `run_id`. Two different things; only the KEY is the refusal.)
  //
  // The secondary index on `run_id` is created here non-unique and made UNIQUE by v56 —
  // see there for why, and for why it is not simply edited into this statement.
  //
  // `started_at` is the DISCRIMINATOR, and it is a column rather than a return value
  // because a process that dies between the run's start and its answer leaves no return
  // value at all. The onRunStart hook sets it synchronously on this same handle, before
  // anything is spent. Its two states are not symmetric:
  //   NULL     — nothing was spent; the claim may be released (boot sweep, request end).
  //   set      — spent. Even with no `pipeline_runs` row (the SQLITE_BUSY case, where the
  //              run's own insert was swallowed) the claim is NEVER silently released.
  //              A restart needs a row naming a definitive end; a missing row does not.
  //
  // ⚠ A claim with `started_at` set is not removed by any path that READS it: both of the
  // targeted deletes are gated on `started_at IS NULL`. So a completed run's claim stays
  // and its replay keeps working. Whether it should instead expire is an open decision in
  // the PRD (§3.2, point 6), not an oversight; `created_at` exists so a bounded sweep can
  // be written without a migration, and until that decision is taken nothing reads it.
  //
  // ⚠ "PERMANENT: nothing deletes it" is what this said, and it was wrong twice over, both
  // times by this same change: `resetDatabase` deletes the whole table ungated, and
  // `restartWorkflowRunClaim` sets `started_at` back to NULL — after which the gated
  // deletes DO apply, so a restarted claim whose new run never starts is released
  // normally. Permanence is a property of a claim that stays started, not of the row.
  //
  // No FK to `pipeline_runs`: the claim is written BEFORE that row exists, and it has to
  // outlive a row whose insert was lost. The soft reference is the point.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (55);
   CREATE TABLE IF NOT EXISTS workflow_run_claims (
     workflow_id TEXT NOT NULL,
     key TEXT NOT NULL,
     run_id TEXT NOT NULL,
     started_at TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     PRIMARY KEY (workflow_id, key)
   );
   CREATE INDEX IF NOT EXISTS idx_workflow_run_claims_run ON workflow_run_claims(run_id);`,

  // v56: make that index UNIQUE, so "one claim per run id" is a property of the table.
  //
  // `markWorkflowRunStarted` is keyed on `run_id` ALONE, so with a non-unique index one
  // stamp sets `started_at` on every claim carrying that id — measured on a probe, two rows
  // stamped by one call. Every producer mints a fresh UUID, so a collision cannot arise
  // today; UNIQUE turns a convention of the single writer into something the database
  // enforces, and a violation becomes a loud INSERT error instead of a silent double stamp.
  //
  // ⚠ WHY A NEW MIGRATION AND NOT AN EDIT TO v55. The first attempt changed v55's statement
  // in place. On a database that had already run v55 that is a no-op in both directions:
  // `schema_version` still reads 55 so the migration never re-runs, and
  // `CREATE UNIQUE INDEX IF NOT EXISTS` sees the existing NAME and does nothing — leaving
  // the index non-unique while the comment claimed uniqueness was established. An applied
  // migration is history; the change belongs in a new one.
  //
  // The DELETE repairs a database that reached the non-unique state: rows sharing a run id
  // are a corruption (one stamp would mark them all), and without the repair the index
  // creation would fail and take the engine's boot with it. It is a no-op on every database
  // that never had a duplicate, which is every database that only ever ran this code.
  //
  // ⚠ WHICH row survives is the whole question, and `MIN(rowid)` was the wrong answer. A
  // duplicate can be asymmetric: the earlier row unstarted, the later one carrying
  // `started_at`, i.e. the spend. Keeping the earliest would then destroy the only record
  // that money was spent, and that key's owner pays again on the next click — the exact
  // damage this delivery exists to prevent, caused by its own repair. So a STARTED row
  // wins, and `rowid` only breaks a tie among equals.
  //
  // Written as two UNIONed selects rather than a window function because this runs in the
  // engine's boot path on whatever SQLite the host shipped: the first keeps the earliest
  // started row of every run id that has one, the second the earliest row of every run id
  // that has none.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (56);
   DELETE FROM workflow_run_claims
     WHERE rowid NOT IN (
       SELECT MIN(rowid) FROM workflow_run_claims
         WHERE started_at IS NOT NULL GROUP BY run_id
       UNION
       SELECT MIN(rowid) FROM workflow_run_claims
         WHERE run_id NOT IN (SELECT run_id FROM workflow_run_claims WHERE started_at IS NOT NULL)
         GROUP BY run_id
     );
   DROP INDEX IF EXISTS idx_workflow_run_claims_run;
   CREATE UNIQUE INDEX idx_workflow_run_claims_run ON workflow_run_claims(run_id);`,
  // v57: who created a thread, a prompt and a live run (PRD customer-granted-operator-access
  // §3.13 E1, E2, E7, B6) — a `principalTag`, i.e. kind and address, never a mandate id.
  // NULL on every older row, which `ownedBy` reads as the owner's: before this column there
  // was no one else. `hand_run` marks a question asked by a run started by hand, so the
  // worker can tell it apart after a restart, when the run that knew is gone.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (57);
   ALTER TABLE threads ADD COLUMN created_by TEXT;
   ALTER TABLE pending_prompts ADD COLUMN created_by TEXT;
   ALTER TABLE pending_prompts ADD COLUMN hand_run INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE active_runs ADD COLUMN created_by TEXT;`,
  // v58: who created a to-do (PRD customer-granted-operator-access §3.12 points 1 and 3,
  // §3.13 N10b) — a `principalTag`. NULL on every older row and on every row the owner
  // writes, which `ownedBy` reads as the owner's.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (58);
   ALTER TABLE tasks ADD COLUMN created_by TEXT;`,
  // v59: why a question was closed without an answer, where the reason is not its own expiry.
  // `process_restarted` on every question the boot or shutdown sweep closes (`expireUnparked`),
  // so an answer that arrives afterwards hears that the run is gone instead of a bare
  // "expired". NULL on every other row, older ones included.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (59);
   ALTER TABLE pending_prompts ADD COLUMN closed_reason TEXT;`,
  // v60: the grant a mandate's question was asked under (PRD customer-granted-operator-access
  // §3.13 B4), beside its `created_by`. The tag binds the question to the address; the grant
  // ends it. NULL on the owner's questions and on every older row; a mandate's question
  // without one is read as ended (`PromptStore.expireEndedMandates`).
  `INSERT OR IGNORE INTO schema_version (version) VALUES (60);
   ALTER TABLE pending_prompts ADD COLUMN mandate_id TEXT;`,
  // v61: the ids of deleted threads, so a deleted conversation stays deleted. `createThread` is
  // INSERT OR IGNORE, so without this any writer still holding the id (a browser tab, a run that
  // asks again, a worker picking up an answer) re-created an empty thread under it and kept
  // writing. Holds the id and when it went, nothing a user wrote.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (61);
   CREATE TABLE IF NOT EXISTS deleted_threads (
     id TEXT PRIMARY KEY,
     deleted_at TEXT NOT NULL DEFAULT (datetime('now'))
   );`,
  // v62: model spend of a bulk run's judge (PRD bulk-loop §3.1, `bulk_judge`), one row per paid
  // call. The judge calls a model without a run of its own — a run per target is what the PRD
  // avoids — so without this its spend would reach no daily or monthly limit: those count from
  // this file (`getCostByDay` → `checkPersistentBudget`), and the ledger's `cost_usd` lives in
  // engine.db. `created_at` is a timestamp, not a day, so the day is bucketed in the reader's
  // timezone like every run. No foreign key to the bulk run (another database): a pruned or
  // superseded run does not take its spend out of the day.
  // The same table holds what each workflow step spent (`recordStepSpend`, from the runner's
  // `executeStep`), for the same reason: a step's `pipeline_step` run carries its cost only for the
  // run-detail view and stays out of every aggregate, so this row is the one the limits count it
  // from. The name and the column set are the judge's; nothing here tells the two apart.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (62);
   CREATE TABLE IF NOT EXISTS bulk_cost_days (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     run_id TEXT NOT NULL,
     model_id TEXT NOT NULL,
     tokens_in INTEGER NOT NULL DEFAULT 0,
     tokens_out INTEGER NOT NULL DEFAULT 0,
     cost_usd REAL NOT NULL
   );
   CREATE INDEX IF NOT EXISTS idx_bulk_cost_days_created ON bulk_cost_days(created_at);`,
  // v63: under which accepted grant a pipeline run ran, and how it was started (workflow grant attribution).
  // `workflow_grant_id` names the engine.db `workflow_grants` row (its `id`) — a soft reference across files, so a
  // run can outlive its row (an erasure takes both files; a backup can catch them at different
  // times) and the reader says so (`readWorkflowGrant` → `missing`). A nested pipeline carries
  // its parent's id, because it runs under the parent's contract. `started_via`:
  // `schedule:<trigger id>` (the cron), `schedule-hand:<trigger id>` (the same schedule run by
  // hand), `library:<auth origin>` (Run in the library), `nested:<parent run id>`. Both NULL on
  // every run without a grant and on every older row.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (63);
   ALTER TABLE pipeline_runs ADD COLUMN workflow_grant_id TEXT;
   ALTER TABLE pipeline_runs ADD COLUMN started_via TEXT;`,
  // v64: the chat a pipeline run was started from (`chatOrigin.threadId`), nested runs included.
  // A reader of the run in another chat contains that chat when this one is contained
  // (`containment.ts › containThreadFrom`). NULL for a run no chat started and on every older row.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (64);
   ALTER TABLE pipeline_runs ADD COLUMN origin_thread_id TEXT;`,
  // v65: the grant a call's connection carried (PRD connection-attribution A3). `grant_id` names
  // one epoch of the connection in engine.db `connection_grants` — a soft reference across files
  // like `connection_id` (v54), so it outlives the ledger's view of the profile. Written only
  // from the resolver, beside `connection_id`; no tool input reaches it.
  //
  // NULL means UNKNOWN, as in v54. Every row before v65 is NULL and is not backfilled: the
  // grant a profile carried at that time is not recorded on the call, and today's grant may be a
  // later epoch. After v65, NULL also covers every call v54 leaves unstamped, and a stamped call
  // of a profile that held no grant. A non-NULL value is the profile's grant as the store held it,
  // not checked against the ledger (core/call-connection.ts says when that differs): a reader
  // counts it only where `connection_grants` records it for the row's own `connection_id`.
  //
  // The index serves the later erasure, which selects one connection's calls and narrows by grant.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (65);
   ALTER TABLE run_tool_calls ADD COLUMN grant_id TEXT;
   CREATE INDEX IF NOT EXISTS idx_run_tool_calls_connection_grant ON run_tool_calls(connection_id, grant_id);`,
  // v66: the id of the `tool_use` block a row records, so a recorded call can be found in its
  // conversation: the row's own `id` is generated here and names nothing outside this table.
  // Written by the recorder from the dispatch it records; no tool input reaches it.
  //
  // NULL means the place is unknown. Every row before v66 is NULL and is not backfilled: the
  // row's input is masked and truncated and an id can repeat in a thread, so any match against
  // the transcript would be a guess. A provider-given id is not known to be unique within a
  // thread, so a reader treats an id that matches more than one block (or a block of another
  // tool name) as not found, and "not found" as "not reached" — never as "nothing there".
  // No index: nothing selects by this column; a reader finds rows by connection and grant (v65).
  `INSERT OR IGNORE INTO schema_version (version) VALUES (66);
   ALTER TABLE run_tool_calls ADD COLUMN tool_use_id TEXT;`,
  // v67: the grants a conversation took data from (PRD connection-attribution A5). One row per
  // member of the thread's set: a `grant_id` (a soft reference into engine.db
  // `connection_grants`, like v65) or the literal 'unknown' — data from a source that resolved no
  // grant. Written by the engine only (`ConversationGrants`), when the member enters the set; no
  // tool input reaches it. A resume reads the thread's rows back.
  //
  // Every thread that already has messages gets 'unknown': what it read before this table
  // existed was never recorded, so a resumed pre-cutover thread must not read as clean.
  // INSERT OR IGNORE keeps the fill idempotent when an older schema is migrated again.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (67);
   CREATE TABLE IF NOT EXISTS conversation_grants (
     thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
     grant_id TEXT NOT NULL,
     first_at TEXT NOT NULL DEFAULT (datetime('now')),
     PRIMARY KEY (thread_id, grant_id)
   );
   INSERT OR IGNORE INTO conversation_grants (thread_id, grant_id)
     SELECT id, 'unknown' FROM threads WHERE EXISTS (SELECT 1 FROM thread_messages m WHERE m.thread_id = threads.id);`,
  // v68: who answered a question — the answering request's tag (`owner`, `mandate:<address>`),
  // and beside a mandate's tag the grant it answered under. Written with the answer by every way
  // one is stored (`PromptStore.answerUser`, `answerUserTabs`, `answerSecret`,
  // `answerMailConnect`), from the request's principal, never from its body. NULL while the
  // question is open, and on every row answered before v68: not backfilled, since nothing
  // recorded who answered then.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (68);
   ALTER TABLE pending_prompts ADD COLUMN answered_by TEXT;
   ALTER TABLE pending_prompts ADD COLUMN answered_mandate_id TEXT;`,
  // v69: what a call's row says beyond the call (PRD 3f-1b-α). Written by both writers
  // from the engine's own record of the call (`CallFacts` in agent.ts), never from tool input:
  //  - `is_error` — the call's outcome, as the engine reported it (1 = error);
  //  - `contract_state`, `contract_grant_id` — where the call stood toward the run's capability
  //    contract when its gates ran (`none` | `governing` | `withheld`), and the accepted grant
  //    that contract carries. `contract_grant_id` is NOT `grant_id` (v65), which is the grant of
  //    the call's connection;
  //  - `lift_grant_id`, `lift_entry` — the grant that let this call's write through (`GrantLift`);
  //  - `filing`, `approval_id` — how the call's filing for the owner's approval ended.
  // Every column holds an enumerated value, an id or a number, never free text: the connection
  // erasure keeps them. The enumerated ones are held to their value sets by a
  // CHECK, so a later writer that puts text there fails at the insert, not in an audit. A CHECK
  // passes NULL, so every older row stays valid. The three ids are written only from the
  // engine's own records (an accepted grant, an approval entry), never from tool input.
  //
  // NULL `is_error` means the row predates v69 (`callFactsOf` → not recorded), not `ok`. Not
  // backfilled: nothing recorded these facts before. No index: nothing selects by them yet.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (69);
   ALTER TABLE run_tool_calls ADD COLUMN is_error INTEGER CHECK (is_error IN (0, 1));
   ALTER TABLE run_tool_calls ADD COLUMN contract_state TEXT CHECK (contract_state IN ('none', 'governing', 'withheld'));
   ALTER TABLE run_tool_calls ADD COLUMN contract_grant_id TEXT;
   ALTER TABLE run_tool_calls ADD COLUMN lift_grant_id TEXT;
   ALTER TABLE run_tool_calls ADD COLUMN lift_entry TEXT CHECK (lift_entry IN ('v1'));
   ALTER TABLE run_tool_calls ADD COLUMN filing TEXT CHECK (filing IN ('queued', 'not-queued'));
   ALTER TABLE run_tool_calls ADD COLUMN approval_id TEXT;`,
  // v70: history.db's copies of the two engine.db markers that must outlive engine.db
  // (`history-markers.ts`, cut S3-E): `contained_threads` (the thread rows of `contained`) and
  // `exact_marker_mirror` (the exact marker, with the instance it was set for). Written once,
  // never changed. Not in HISTORY_KEPT_ON_ERASURE: the owner's erasure empties them with the
  // threads. No backfill here: the boot copies what engine.db holds (`ContainmentMirror.syncFrom`).
  `INSERT OR IGNORE INTO schema_version (version) VALUES (70);${HISTORY_MARKERS_DDL}`,
  // v71: the request a call sent to an API whose profile has a cost (`CallApiCost`), for the
  // count and cost a run shows in its footer. `api_cost_source` is set exactly when the call sent
  // one, so the count is the rows where it is not NULL; `api_cost_usd` is NULL for `none`. Written
  // from the engine's own record of the call, never from tool input; the `response` amount is the
  // provider's number, for display only. No backfill: nothing recorded it before.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (71);
   ALTER TABLE run_tool_calls ADD COLUMN api_cost_usd REAL CHECK (api_cost_usd IS NULL OR api_cost_usd >= 0);
   ALTER TABLE run_tool_calls ADD COLUMN api_cost_source TEXT CHECK (api_cost_source IN ('response', 'profile', 'none'));`,
  // v72: the chat run whose turn started a pipeline run (`ChatOrigin.runId`), nested runs
  // included, so the chat's footer counts the paid API calls its workflow's steps sent
  // (`getApiCallsOfRun`). NULL for a run no chat turn started and on every older row.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (72);
   ALTER TABLE pipeline_runs ADD COLUMN started_by_run_id TEXT;
   CREATE INDEX IF NOT EXISTS idx_pipeline_runs_started_by ON pipeline_runs(started_by_run_id);`,
  // v73: who wrote a thread message (`ThreadMessageRecord.author`): a `principalTag` for a turn
  // the person typed, or a run's own tag (`trigger:<id>`) for a turn a trigger started, which is
  // never `owner`, not even for the owner's own trigger (`runAuthorTag`). NULL on every older
  // row and on every row the engine writes itself (assistant turns, tool results, notes), and
  // NULL means unknown: it is never read as the owner's. No backfill.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (73);
   ALTER TABLE thread_messages ADD COLUMN author TEXT;`,
  // v74: two facts about a thread that a check before a send reads.
  // `thread_typed_text`: the words a person typed into a turn, apart from what the route put
  // around them in the same message (a loaded mail or run as context, an uploaded file). Keyed
  // by the message's seq, written in the transaction that writes the message; only a route that
  // knows where the typed words end writes one. A turn without a row has no typed words anyone
  // can rely on, and reads as none. `principal` is the author tag of the run that wrote them;
  // only rows whose principal is the owner are read as the owner's words.
  // `thread_read_outside`: the thread's conversation has taken in content from outside (the
  // agent's sticky latch). Only ever inserted, never deleted except with its thread, and
  // written in the transaction of the message that carries what was read, so a resume after a
  // compaction that summarized the read away still knows it. Tables, not columns: the
  // statements can run again on a database that has them.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (74);
   CREATE TABLE IF NOT EXISTS thread_typed_text (
     thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
     seq INTEGER NOT NULL,
     text TEXT NOT NULL,
     principal TEXT,
     PRIMARY KEY (thread_id, seq)
   );
   CREATE TABLE IF NOT EXISTS thread_read_outside (
     thread_id TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
     at TEXT NOT NULL DEFAULT (datetime('now'))
   );`,
  // v75: every escalation thread written before an escalation kept its record of outside reads.
  // A watch's thread holds a model's summary of a page someone else controls, and a failed run's,
  // from before its body was lynox's own words, a step's error; neither left the record, so the
  // owner's reply there would count as clean. Each `escalation-<key>` thread is marked once
  // (`escalationThreadId` is the one place such an id is made). It errs on the careful side: a
  // later failure thread that holds only lynox's words is marked too. Runs again without effect.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (75);
   INSERT OR IGNORE INTO thread_read_outside (thread_id) SELECT id FROM threads WHERE id LIKE 'escalation-%';`,
  // v76: the grant-set half of v75. A report thread seeded with outside content now records
  // `unknown` with its seed; one seeded before that holds the content and no member, so rows the
  // owner's reply writes there would carry no source mark. Every `escalation-<key>` thread that
  // holds a message gets `unknown` once (v75 marked every such thread, empty ones too), next to
  // any member it already has. It errs on the careful side as v75 does: failure threads (one
  // written before its body was lynox's own words quoted a step's error), a helper's watch
  // report in lynox's own sentence and any other thread under that prefix get `unknown` too, and
  // rows written there later carry it, since members are only added. Runs again without effect.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (76);
   INSERT OR IGNORE INTO conversation_grants (thread_id, grant_id)
     SELECT id, 'unknown' FROM threads WHERE id LIKE 'escalation-%' AND EXISTS (SELECT 1 FROM thread_messages m WHERE m.thread_id = threads.id);`,
  // v77: the key a chat client gives one message (`ChatRunIdempotency`), so a send repeated after
  // its answer was lost is recognised instead of run and paid a second time. On `runs` it gives
  // the turn's status; it counts only with the thread (`session_id`, the chat's thread id) and the
  // author (`client_author`, the run's `runAuthorTag`), which is why the lookup reads all three and
  // the index starts with the thread. On `thread_messages` it only lets the client recognise its
  // message among the thread's rows. Nullable: every older row, every run without a key and every
  // row the engine writes itself read NULL, and NULL matches no key. No backfill.
  // `client_author` holds an HMAC of the author tag, not the tag (`chatTurnAuthorDigest`), keyed by
  // the secret in `chat_turn_author_secret`: one random value per database, written once on first
  // use, so it changes only together with the rows it keys.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (77);
   ALTER TABLE runs ADD COLUMN client_key TEXT;
   ALTER TABLE runs ADD COLUMN client_author TEXT;
   ALTER TABLE thread_messages ADD COLUMN client_key TEXT;
   CREATE INDEX IF NOT EXISTS idx_runs_client_key ON runs(session_id, client_key);
   CREATE TABLE IF NOT EXISTS chat_turn_author_secret (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     secret BLOB NOT NULL
   );`,
  // v78: the link targets an answer may show as links (`AllowedTargets`): result addresses of a
  // search (`listed`) and final addresses of reads a server answered with 2xx (`read`), in the form
  // they are fetched in. Keyed `thread:<id>` for a conversation and `run:<id>` for a run without
  // one. Only ever inserted; a thread's rows go with the thread (`ThreadStore.deleteThread`). No
  // backfill: a thread from before has no rows, and its answers show every address as text.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (78);
   CREATE TABLE IF NOT EXISTS allowed_link_targets (
     key TEXT NOT NULL,
     address TEXT NOT NULL,
     source TEXT NOT NULL CHECK (source IN ('listed', 'read')),
     at TEXT NOT NULL DEFAULT (datetime('now')),
     PRIMARY KEY (key, address)
   );`,
  // v79: which run with no chat saved a version of an artifact (`recordArtifactRun`), so the
  // artifact route serves that run's link targets. Recorded on the server side at save time.
  // `content_sha256` is the hash of the text the run saved: the reference holds only for that
  // text. Deleted with the run's content (`blankRunHistoryRows`, `deleteRun`) and with the
  // artifact (`forgetArtifactRuns`). No backfill: an artifact saved before has no row, and shows
  // every address as text.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (79);
   CREATE TABLE IF NOT EXISTS artifact_run_refs (
     artifact_id TEXT NOT NULL,
     version INTEGER NOT NULL,
     run_id TEXT NOT NULL,
     content_sha256 TEXT NOT NULL,
     at TEXT NOT NULL DEFAULT (datetime('now')),
     PRIMARY KEY (artifact_id, version)
   );
   CREATE INDEX IF NOT EXISTS idx_artifact_run_refs_run ON artifact_run_refs(run_id);`,
  // v80: the workflow a pipeline run ran, for the reads that judge a run by its workflow
  // (`getPipelineRunWorkflows`, `getWorkflowOriginChats`, `getWorkflowsRunFromChats`). Index only.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (80);
   CREATE INDEX IF NOT EXISTS idx_pipeline_runs_workflow ON pipeline_runs(workflow_id);`,
  // v81: what a deleted chat's cleanup after the commit still owes (`thread-erasure.ts`,
  // `retryChatCleanups`): the names of the steps not done yet and the ids they run over. Written
  // in the transaction that deletes the chat, shortened to the steps that failed once they ran,
  // NULL when none is left. Ids only, nothing a user wrote. NULL on every older row.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (81);
   ALTER TABLE deleted_threads ADD COLUMN cleanup_json TEXT;`,
  // v82: the Google files a thread's conversation read (`CreatedDocuments.noteRead`), by ID only:
  // a write to one of them after outside content is asked about. Kept on disk because a resume
  // finds them again only in the tool calls its history still holds, and a compaction summarizes
  // those away. Written in the transaction of the thread's next message, as `thread_read_outside`
  // is; only ever inserted, deleted with its thread. No title: that is the file's own text.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (82);
   CREATE TABLE IF NOT EXISTS thread_read_files (
     thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
     file_id TEXT NOT NULL,
     PRIMARY KEY (thread_id, file_id)
   );`,
  // v83: the hosts the owner allowed for further reads in one chat, with the button of the read
  // question under `guarded` (`ReadHostYes`). Bound to the thread and the exact host: written by
  // the engine when that answer comes in, from the host the question named, never from a tool's
  // input or typed text. Only ever inserted, deleted with its thread.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (83);
   CREATE TABLE IF NOT EXISTS thread_read_host_yes (
     thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
     host TEXT NOT NULL,
     first_at TEXT NOT NULL DEFAULT (datetime('now')),
     PRIMARY KEY (thread_id, host)
   );`,
  // v84: the hosts of saved connections the owner allowed for further reads in one chat, with the
  // button of the read question (`ConnectionHostYes`), each with the connections that read from the
  // host when the owner answered. Bound to the thread, the exact host and those connections:
  // written by the engine when that answer comes in, never from a tool's input or typed text. A row
  // counts only while one of its connections still reads from the host and none there came from a
  // mandate (`ApiStore.chatYesHolds`), checked at each read. Only ever inserted, deleted with its
  // thread.
  `INSERT OR IGNORE INTO schema_version (version) VALUES (84);
   CREATE TABLE IF NOT EXISTS thread_connection_host_yes (
     thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
     host TEXT NOT NULL,
     profile_id TEXT NOT NULL,
     first_at TEXT NOT NULL DEFAULT (datetime('now')),
     PRIMARY KEY (thread_id, host, profile_id)
   );`,
];

/** What {@link RunHistory.readWorkflowGrant} found for a grant id. */
export type WorkflowGrantLookup =
  | { state: 'found'; grant: WorkflowGrantRow }
  | { state: 'missing'; grantId: string }
  | { state: 'unavailable'; grantId: string };

/**
 * How many parent runs {@link RunHistory.getPipelineRunWorkflows} follows above a run before it
 * gives up and reads the run as one only the owner may read. Far above any nesting a workflow can
 * start; it only bounds the walk over rows that name each other as parents.
 */
export const PIPELINE_RUN_CHAIN_LIMIT = 32;

export class RunHistory {
  private db: Database.Database;
  private readonly _encKey: Buffer | null;
  private _decWarnedNoKey = false;
  private _decWarnedFailCount = 0;
  /**
   * Foundation Rework v2: the engine.db verb-layer stores. Non-null only when an
   * EngineDb opened — set post-construction by {@link setVerbGraph} (engine.db is
   * built AFTER RunHistory, so it cannot be a ctor arg; the setter mirrors
   * RetrievalEngine.setMeteredHost).
   *
   * S3f write-cutover: `_workflowStore` + `_triggerStore` are now the SOLE
   * authority for workflow-DEFINITION + TRIGGER reads AND writes — no legacy
   * history.db path (it is dropped in mig v44). `_taskStore` is still an ADDITIVE
   * mirror: TASK writes go to legacy FIRST then re-project here via
   * {@link _reprojectTask} inside the swallowing {@link _verbMirror}.
   *
   * S4a task read-cutover: task READS flip to `_taskStore` ONLY when
   * `_subjectGraphEnabled` (tasks are coupled to the subject-graph flag — a task's
   * `assignee` is synthesized from an `assignee_subject_id → subjects` join, which is
   * only populated when the flag is ON; unlike triggers, which are flag-free). When
   * the flag is OFF, task reads stay on legacy AND the mirror leaves `assignee_subject_id`
   * NULL (a flag-OFF engine.db mints no subjects). Legacy stays authoritative until the
   * global flag-removal drops it.
   *
   * All stores are set/cleared ATOMICALLY by {@link setVerbGraph}. On a null store
   * (EngineDb failed to open — a degraded tenant), the verb accessors guard with `?.`
   * and degrade to empty/undefined rather than throw.
   */
  private _workflowStore: WorkflowStore | null = null;
  private _triggerStore: TriggerStore | null = null;
  private _taskStore: TaskStore | null = null;
  /** S4a: gates the task READ-cutover + the mirror's assignee→subject resolution.
   *  Default OFF → legacy reads, no subject writes (unchanged pre-S4a behaviour). */
  private _subjectGraphEnabled = false;
  private _verbGraphWarned = false;

  /**
   * @param options.onCorruption What a database that looks corrupt gets, as in `EngineDbOptions`:
   *   `throw` (the default) keeps the file and says what to do; `recreate` sets it aside and opens
   *   an empty one, only for the boot.
   */
  constructor(dbPath?: string | undefined, encryptionKey?: string | undefined, options: { onCorruption?: 'recreate' | 'throw' | undefined } = {}) {
    const path = dbPath ?? getDefaultDbPath();
    ensureDirSync(dirname(path));
    this.db = null!; // assigned by _openOrRecreate
    this._openOrRecreate(path, options.onCorruption ?? 'throw');

    // Derive history encryption key via HKDF from vault key
    const vaultKey = encryptionKey ?? process.env['LYNOX_VAULT_KEY'] ?? '';
    if (vaultKey) {
      this._encKey = deriveHistoryEncKey(vaultKey);
    } else {
      this._encKey = null;
    }
  }

  /**
   * Foundation Rework v2 (S3f): wire the engine.db verb-layer stores. Called once
   * during engine boot, after both RunHistory and EngineDb exist. Builds the
   * {@link WorkflowStore} + {@link TriggerStore} — the SOLE authority for
   * workflow-DEFINITION + TRIGGER reads AND writes after the write-cutover — plus
   * the {@link TaskStore}. `subjectGraphEnabled` (S4a) gates the task read-cutover +
   * the mirror's assignee→subject resolution: ON → tasks read engine.db + resolve
   * `assignee` to a subject FK; OFF (default) → legacy reads, no subject writes.
   * Idempotent.
   */
  setVerbGraph(engineDb: EngineDb, subjectGraphEnabled = false): void {
    this._workflowStore = new WorkflowStore(engineDb);
    this._triggerStore = new TriggerStore(engineDb);
    this._taskStore = new TaskStore(engineDb);
    this._subjectGraphEnabled = subjectGraphEnabled;
  }

  /** Swallow a TASK-mirror failure: the legacy task write already succeeded, so a
   *  broken engine.db mirror must degrade to legacy-only, never surface to the
   *  caller. Triggers + workflows no longer route through here — they write
   *  engine.db directly (their errors propagate; there is no legacy to fall back
   *  to). */
  private _verbMirror(op: () => void): void {
    if (!this._taskStore) return;
    try {
      op();
    } catch (err) {
      if (!this._verbGraphWarned) {
        this._verbGraphWarned = true;
        process.stderr.write(
          `[lynox] verb-graph mirror write failed (degrading to legacy-only): ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }
  }

  /**
   * S3c: re-project the CURRENT legacy task row onto the engine.db mirror. Reads
   * the post-write legacy task row back and upserts the full mapped projection —
   * insert/update both route here so the mirror always reflects the full current
   * row. A missing row (raced delete) is a no-op. Runs inside {@link _verbMirror}
   * (swallowed). Tasks stay legacy-authoritative + mirrored until the S4 subject
   * resolution (unlike triggers/workflows, which S3f cut over to engine.db-direct).
   */
  private _reprojectTask(id: string): void {
    const rec = persistence.getTask(this.db, id);
    if (rec) this._taskStore!.upsert(taskRecordToRow(rec), undefined, { manageAssignee: this._subjectGraphEnabled });
  }

  /**
   * Open the SQLite database. ONLY a failed `integrity_check` (genuine file
   * corruption) may rename the file aside and start fresh. Schema migration runs
   * AFTER that decision, OUTSIDE the corruption-catch, and fails LOUD (propagates,
   * keeps the file): a migration error — a transient SQLITE_BUSY/disk-full/IO fault
   * mid-migration, or a deterministic migration bug — must NEVER be mistaken for
   * corruption and trigger the wipe-and-recreate path, which would silently destroy
   * the run log + thread anchors + resumable prompts this DB holds. (Mirrors the
   * EngineDb open flow — same class of fix.)
   */
  private _openOrRecreate(path: string, onCorruption: 'recreate' | 'throw'): void {
    let db = new Database(path);
    let reported = false;
    try {
      const result = db.pragma('integrity_check') as { integrity_check: string }[];
      if (result[0]?.integrity_check !== 'ok') {
        reported = true;
        throw new Error(`integrity_check: ${result[0]?.integrity_check ?? 'unknown'}`);
      }
    } catch (err) {
      // Only what corruption looks like is set aside, as in EngineDb: the check reporting a
      // fault, or SQLite finding no database or a malformed image. Anything else fails loud.
      if (!(reported || isCorruptionError(err))) {
        try { db.close(); } catch { /* best-effort */ }
        throw err;
      }
      if (onCorruption === 'throw') {
        try { db.close(); } catch { /* best-effort */ }
        throw corruptFileLeftInPlace(basename(path), err);
      }
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`⚠ History database corrupted (${msg}) — renaming to .corrupt and starting fresh\n`);
      try { db.close(); } catch { /* best-effort */ }
      const corruptPath = `${path}.corrupt-${Date.now()}`;
      try {
        renameSync(path, corruptPath);
        try { renameSync(`${path}-wal`, `${corruptPath}-wal`); } catch { /* may not exist */ }
        try { renameSync(`${path}-shm`, `${corruptPath}-shm`); } catch { /* may not exist */ }
      } catch { /* rename failed */ }
      db = new Database(path);
    }
    // Common path for both the healthy open and the freshly-recreated DB. The
    // busy_timeout absorbs transient cross-process lock contention (prompt-store
    // polls this DB every 2s; the operator sweep repoints thread anchors here)
    // instead of an instant SQLITE_BUSY. Migration runs here (not in the
    // corruption-catch) so any failure surfaces loud, file intact; the handle is
    // closed on throw so a caught boot failure doesn't leak the fd + WAL lock.
    try {
      db.pragma(`busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
      db.pragma('journal_mode = WAL');
      zeroDeletedContent(db);
      db.pragma('foreign_keys = ON');
      this.db = db;
      // The guard's triggers name content tables and columns (`deleted-chat-guard.ts`); a migration
      // may drop or rename those, which SQLite refuses while a trigger names them. So they go, the
      // migrations run (each one a savepoint) and they come back, in one transaction: another
      // connection to a live file sees the old triggers or the new ones, never none, and a
      // migration that fails leaves them as they were.
      db.transaction(() => {
        db.exec(dropDeletedChatGuardDdl());
        this._migrate();
        const tables = new Set((db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map((r) => r.name));
        db.exec(deletedChatGuardDdl(tables));
      })();
    } catch (err) {
      try { db.close(); } catch { /* best-effort */ }
      throw err;
    }
  }

  /** Encrypt text for storage. Returns prefixed ciphertext or plaintext if no key. */
  private _enc(text: string): string {
    if (!this._encKey || !text) return text;
    const iv = randomBytes(CRYPTO_IV_LENGTH);
    const cipher = createCipheriv(CRYPTO_ALGORITHM, this._encKey, iv, { authTagLength: CRYPTO_TAG_LENGTH });
    const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return ENCRYPTED_PREFIX + Buffer.concat([iv, tag, encrypted]).toString('base64');
  }

  /** Decrypt text from storage. Handles both encrypted and plaintext (mixed mode). */
  private _dec(text: string): string {
    // A NULL column read at run time passes through, as it always has.
    if (!text) return text;
    const r = this.decStrict(text);
    if (r.ok) return r.text;
    if (r.kind === 'no_key') {
      if (!this._decWarnedNoKey) {
        this._decWarnedNoKey = true;
        process.stderr.write('⚠ History: encrypted data found but no encryption key set — data unreadable\n');
      }
    } else if (this._decWarnedFailCount < 3) {
      this._decWarnedFailCount++;
      process.stderr.write('⚠ History: decryption failed for encrypted record — wrong key or corrupted data\n');
    }
    return text;
  }

  /**
   * Decrypt text from storage and say whether it worked ({@link strictDecrypt}). For a reader that
   * passes the text on: unlike the lenient reads, a value it cannot read never comes back as its
   * text.
   * @internal — for the store's own readers, not for package consumers.
   */
  decStrict(text: string): StrictDecryptResult {
    return strictDecrypt(text, this._encKey);
  }

  private _migrate(): void {
    const currentVersion = this._getVersion();
    for (let i = currentVersion; i < MIGRATIONS.length; i++) {
      // Atomic per-migration (see AgentMemoryDb._migrate): without the wrapping
      // transaction a crash between the schema_version stamp and the DDL bumps
      // the version but skips the schema forever, bricking the DB.
      this.db.transaction(() => { this.db.exec(MIGRATIONS[i]!); })();
    }
  }

  private _getVersion(): number {
    try {
      const row = this.db.prepare('SELECT MAX(version) as v FROM schema_version').get() as { v: number } | undefined;
      return row?.v ?? 0;
    } catch {
      return 0;
    }
  }

  insertRun(params: {
    sessionId?: string | undefined;
    taskText: string;
    modelTier: string;
    modelId: string;
    /** Provider this run executed on (provider-agnostic routing observability). */
    provider?: string | undefined;
    promptHash?: string | undefined;
    runType?: 'single' | 'batch_parent' | 'batch_item' | 'pipeline_step' | undefined;
    batchParentId?: string | undefined;
    spawnParentId?: string | undefined;
    spawnDepth?: number | undefined;
    contextId?: string | undefined;
    tenantId?: string | undefined;
    roleId?: string | undefined;
    kind?: 'llm' | 'voice_stt' | 'voice_tts' | undefined;
    units?: number | undefined;
    /** What fired this run (v48): e.g. `'cron'` / `'watch'` for a
     *  WorkerLoop-scheduled turn, absent (→ NULL) for a live user chat turn or a
     *  legacy row. A SEPARATE dimension from `run_type` (the closed structural
     *  union) so automation is auditable without polluting the billing filters. */
    triggerOrigin?: string | undefined;
    /** The key the chat client gave this turn's message (v77, `ChatRunIdempotency`). Only on the
     *  turn's own run, never on a child or a spawned run: a repeat of the message asks for the
     *  status of the turn, and a child's status is not it. */
    clientKey?: string | undefined;
    /** Who sent the keyed message (v77): the run's `runAuthorTag`. A key is read only together
     *  with its author, so another principal in the same thread never sees this turn by its key. */
    clientAuthor?: string | undefined;
  }): string {
    const id = generateId();
    this.db.prepare(`
      INSERT INTO runs (id, session_id, task_hash, task_text, model_tier, model_id, prompt_hash, run_type, batch_parent_id, spawn_parent_id, spawn_depth, context_id, status, tenant_id, archetype_id, kind, units, provider, trigger_origin, client_key, client_author)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      params.sessionId ?? '',
      hashTask(params.taskText),
      this._enc(params.taskText),
      params.modelTier,
      params.modelId,
      params.promptHash ?? '',
      params.runType ?? 'single',
      params.batchParentId ?? null,
      params.spawnParentId ?? null,
      params.spawnDepth ?? 0,
      params.contextId ?? '',
      params.tenantId ?? null,
      params.roleId ?? '',
      params.kind ?? null,
      params.units ?? 0,
      params.provider ?? '',
      params.triggerOrigin ?? null,
      params.clientKey ?? null,
      params.clientKey !== undefined && params.clientAuthor !== undefined ? this.chatTurnAuthorDigest(params.clientAuthor) : null,
    );
    return id;
  }

  /** The key `chatTurnAuthorDigest` signs with, derived once per open database. */
  private _chatTurnAuthorKey: Buffer | null = null;

  /**
   * What `runs.client_author` stores for an author tag (a `runAuthorTag`, which names a mandate by
   * its e-mail): an HMAC-SHA256 under a key derived (HKDF, own label) from this database's own
   * random secret (`chat_turn_author_secret`). The one function both the write and the lookup use,
   * so they always agree.
   *
   * What it protects and what not: the tag does not appear in clear in the row, in a run read
   * from this class, or in an export, and a digest from another database does not match. The
   * secret lies in the same file as the digests, so whoever holds a copy of the database can
   * still test candidate tags (an e-mail address, say) against it. The secret is neither the vault
   * key nor derived from it: it exists on an instance without one, and it changes only together
   * with the rows it keys, so a finished turn is always found again by its key.
   */
  chatTurnAuthorDigest(author: string): string {
    if (this._chatTurnAuthorKey === null) {
      this.db.prepare('INSERT OR IGNORE INTO chat_turn_author_secret (id, secret) VALUES (1, ?)').run(randomBytes(32));
      const row = this.db.prepare('SELECT secret FROM chat_turn_author_secret WHERE id = 1').get() as { secret: Buffer };
      this._chatTurnAuthorKey = Buffer.from(hkdfSync('sha256', row.secret, Buffer.alloc(0), 'chat-turn-author/v1', 32));
    }
    return createHmac('sha256', this._chatTurnAuthorKey).update(author, 'utf8').digest('hex');
  }

  /**
   * The newest run of a thread recorded under a chat message's key (v77), as only its sender may
   * read it: the same thread (`session_id`), the same key and the same author, compared as
   * `chatTurnAuthorDigest` stores it. `IS` compares the author null-safely, so a run whose author
   * is unknown matches only a lookup for an unknown author. Newest by insertion (`rowid`): a failed turn sent again leaves two rows with the key,
   * and the second one is the turn's status. Null when the thread has no run with this key.
   */
  getLatestRunByClientKey(sessionId: string, clientKey: string, clientAuthor: string | null): { id: string; status: string } | null {
    const row = this.db.prepare(
      'SELECT id, status FROM runs WHERE session_id = ? AND client_key = ? AND client_author IS ? ORDER BY rowid DESC LIMIT 1',
    ).get(sessionId, clientKey, clientAuthor === null ? null : this.chatTurnAuthorDigest(clientAuthor)) as { id: string; status: string } | undefined;
    return row ?? null;
  }

  updateRun(id: string, params: {
    responseText?: string | undefined;
    tokensIn?: number | undefined;
    tokensOut?: number | undefined;
    tokensCacheRead?: number | undefined;
    tokensCacheWrite?: number | undefined;
    costUsd?: number | undefined;
    toolCallCount?: number | undefined;
    durationMs?: number | undefined;
    userWaitMs?: number | undefined;
    stopReason?: string | undefined;
    status?: 'running' | 'completed' | 'failed' | 'aborted' | undefined;
    /** Resolved concrete model id, finalized once the run picked its model
     * (A2: pipeline_step rows insert with `model_id=''` then stamp the resolved
     * model here at step end — the tier is known at insert, the concrete id only
     * after the spawner resolves it). */
    modelId?: string | undefined;
    /** The tier that served the run, where it differs from the one it was inserted with: a
     * contained chat that moved to its floor tier during the run. */
    modelTier?: string | undefined;
    /** Context-cost composition snapshot JSON (stored plaintext — counts only). */
    compositionJson?: string | undefined;
    /** Structured raw error detail (encrypted at rest like response_text). */
    errorText?: string | undefined;
  }): void {
    const sets: string[] = [];
    const values: unknown[] = [];

    if (params.responseText !== undefined) { sets.push('response_text = ?'); values.push(this._enc(params.responseText)); }
    if (params.tokensIn !== undefined) { sets.push('tokens_in = ?'); values.push(params.tokensIn); }
    if (params.tokensOut !== undefined) { sets.push('tokens_out = ?'); values.push(params.tokensOut); }
    if (params.tokensCacheRead !== undefined) { sets.push('tokens_cache_read = ?'); values.push(params.tokensCacheRead); }
    if (params.tokensCacheWrite !== undefined) { sets.push('tokens_cache_write = ?'); values.push(params.tokensCacheWrite); }
    if (params.costUsd !== undefined) { sets.push('cost_usd = ?'); values.push(params.costUsd); }
    if (params.toolCallCount !== undefined) { sets.push('tool_call_count = ?'); values.push(params.toolCallCount); }
    if (params.modelId !== undefined) { sets.push('model_id = ?'); values.push(params.modelId); }
    if (params.modelTier !== undefined) { sets.push('model_tier = ?'); values.push(params.modelTier); }
    if (params.durationMs !== undefined) { sets.push('duration_ms = ?'); values.push(params.durationMs); }
    if (params.userWaitMs !== undefined) { sets.push('user_wait_ms = ?'); values.push(params.userWaitMs); }
    if (params.stopReason !== undefined) { sets.push('stop_reason = ?'); values.push(params.stopReason); }
    if (params.status !== undefined) { sets.push('status = ?'); values.push(params.status); }
    // Plaintext: composition is pure byte-counts + tool names, no PII.
    if (params.compositionJson !== undefined) { sets.push('composition_json = ?'); values.push(params.compositionJson); }
    // Encrypted: an error body may echo request/user content.
    if (params.errorText !== undefined) { sets.push('error_text = ?'); values.push(this._enc(params.errorText)); }

    if (sets.length === 0) return;
    values.push(id);
    this.db.prepare(`UPDATE runs SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  }

  insertToolCall(params: {
    runId: string;
    toolName: string;
    inputJson: string;
    outputJson: string;
    durationMs: number;
    sequenceOrder: number;
    connectionId?: string | undefined;
    connectionCreatedAt?: string | undefined;
    grantId?: string | undefined;
    toolUseId?: string | undefined;
    /** v69 (see there). `isError` absent writes NULL, which reads as "not recorded". */
    isError?: boolean | undefined;
    contract?: CallContract | undefined;
    lift?: GrantLift | undefined;
    filed?: CallFiled | undefined;
    /** v71 (see there). Absent writes NULL: the call sent no request to an API with a cost. */
    apiCost?: CallApiCost | undefined;
  }): string {
    const id = generateId();
    this.db.prepare(`
      INSERT INTO run_tool_calls (id, run_id, tool_name, input_json, output_json, duration_ms, sequence_order, connection_id, connection_created_at, grant_id, tool_use_id,
        is_error, contract_state, contract_grant_id, lift_grant_id, lift_entry, filing, approval_id, api_cost_usd, api_cost_source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, params.runId, params.toolName, this._enc(params.inputJson), this._enc(params.outputJson), params.durationMs, params.sequenceOrder, params.connectionId ?? null, params.connectionCreatedAt ?? null, params.grantId ?? null, params.toolUseId ?? null,
      params.isError === undefined ? null : (params.isError ? 1 : 0), params.contract?.state ?? null, params.contract?.grantId ?? null,
      params.lift?.grantId ?? null, params.lift?.entry ?? null, params.filed?.outcome ?? null, params.filed?.approvalId ?? null,
      params.apiCost?.usd ?? null, params.apiCost?.source ?? null);
    return id;
  }

  /** Record one member of a thread's grant set (v67). A repeat is a no-op. Throws when the
   *  thread row does not exist (the foreign key); the caller decides what that means. */
  insertConversationGrant(threadId: string, grantId: string): void {
    this.db.prepare('INSERT OR IGNORE INTO conversation_grants (thread_id, grant_id) VALUES (?, ?)').run(threadId, grantId);
  }

  /** The members recorded for a thread (v67), oldest first. */
  getConversationGrants(threadId: string): string[] {
    const rows = this.db.prepare('SELECT grant_id AS member FROM conversation_grants WHERE thread_id = ? ORDER BY first_at, rowid').all(threadId) as { member: string }[];
    return rows.map(r => r.member);
  }

  insertSpawn(params: {
    parentRunId: string;
    childRunId: string;
    depth: number;
  }): string {
    const id = generateId();
    this.db.prepare(`
      INSERT INTO run_spawns (id, parent_run_id, child_run_id, depth)
      VALUES (?, ?, ?, ?)
    `).run(id, params.parentRunId, params.childRunId, params.depth);
    return id;
  }

  // === Read Path (Sprint 4) ===

  /** A run row as this class hands it out: without `client_author`, which only the key lookup
   *  reads (`getLatestRunByClientKey`) and no reader of a run needs. */
  private _runOut(r: RunRecord): RunRecord {
    delete (r as RunRecord & { client_author?: unknown }).client_author;
    return r;
  }

  private _decRun(r: RunRecord): RunRecord {
    this._runOut(r);
    r.task_text = this._dec(r.task_text);
    r.response_text = this._dec(r.response_text);
    // error_text is encrypted at rest (may echo request fragments); composition_json
    // is plaintext counts and needs no decrypt.
    if (r.error_text) r.error_text = this._dec(r.error_text);
    return r;
  }

  private _decToolCall(tc: ToolCallRecord): ToolCallRecord {
    tc.input_json = this._dec(tc.input_json);
    tc.output_json = this._dec(tc.output_json);
    return tc;
  }

  getRecentRuns(limit = 20, offset = 0, filters?: { status?: string; model?: string; dateFrom?: string; dateTo?: string; sessionId?: string }): RunRecord[] {
    let sql = 'SELECT * FROM runs';
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters?.sessionId) { conditions.push('session_id = ?'); params.push(filters.sessionId); }
    // A2: hide internal pipeline_step rows from the general run list — they are
    // an observability overlay (no parent runs row), reachable via the run-detail
    // drill-down (spawn_parent_id) or an explicit session filter, not the top
    // list. When the caller filters by a specific session they get the steps.
    else { conditions.push("run_type != 'pipeline_step'"); }
    if (filters?.status) { conditions.push('status = ?'); params.push(filters.status); }
    if (filters?.model) { conditions.push('model_id = ?'); params.push(filters.model); }
    if (filters?.dateFrom) { conditions.push('created_at >= datetime(?)'); params.push(filters.dateFrom); }
    if (filters?.dateTo) { conditions.push("created_at < datetime(?, '+1 day')"); params.push(filters.dateTo); }

    if (conditions.length > 0) sql += ' WHERE ' + conditions.join(' AND ');
    sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
    params.push(limit, offset);

    const rows = this.db.prepare(sql).all(...params) as RunRecord[];
    return rows.map(r => this._decRun(r));
  }

  searchRuns(query: string, limit = 20, offset = 0): RunRecord[] {
    // Search works on plaintext rows via LIKE; encrypted rows checked post-decrypt
    // Over-fetch to account for post-decrypt filtering, skip first `offset` matches
    const rows = this.db.prepare(
      'SELECT * FROM runs ORDER BY created_at DESC LIMIT ?'
    ).all((limit + offset) * 5) as RunRecord[];
    const results: RunRecord[] = [];
    const lowerQuery = query.toLowerCase();
    let skipped = 0;
    for (const r of rows) {
      const decrypted = this._decRun(r);
      if (decrypted.task_text.toLowerCase().includes(lowerQuery) ||
          decrypted.response_text.toLowerCase().includes(lowerQuery)) {
        if (skipped < offset) { skipped++; continue; }
        results.push(decrypted);
        if (results.length >= limit) break;
      }
    }
    return results;
  }

  /**
   * A run by its id or the start of it. `reader`: who asks. Only the owner finds one by the start
   * of its id, and the run with exactly that id answers first; anyone else names it whole. A `%`
   * or `_` in the id is a character, not a wildcard. Without a reader (lynox's own lookups of ids
   * it holds) the start finds one as for the owner.
   */
  getRun(id: string, reader?: RequestPrincipal): RunRecord | undefined {
    const row = (reader !== undefined && !isOwnerPrincipal(reader)
      ? this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id)
      : this.db.prepare("SELECT * FROM runs WHERE id = ? OR id LIKE ? ESCAPE '\\' ORDER BY id = ? DESC LIMIT 1")
        .get(id, `${id.replace(/[\\%_]/g, '\\$&')}%`, id)) as RunRecord | undefined;
    return row ? this._decRun(row) : undefined;
  }

  /**
   * Where the run `id` was spawned from, by its exact id (never a prefix): its kind, session and
   * parent run. `undefined` for no such run. Holds no text, so nothing is decrypted.
   */
  getSpawnLink(id: string): { run_type: string; session_id: string | null; spawn_parent_id: string | null } | undefined {
    return this.db.prepare('SELECT run_type, session_id, spawn_parent_id FROM runs WHERE id = ?').get(id) as
      { run_type: string; session_id: string | null; spawn_parent_id: string | null } | undefined;
  }

  /**
   * The run a nested workflow run was started in (`pipeline_runs.parent_run_id`), by its exact id:
   * `null` for a run with none, `undefined` for no such run.
   */
  getPipelineRunParent(id: string): string | null | undefined {
    const row = this.db.prepare('SELECT parent_run_id FROM pipeline_runs WHERE id = ?').get(id) as { parent_run_id: string | null } | undefined;
    return row === undefined ? undefined : row.parent_run_id;
  }

  /**
   * Whether a run in this session (thread) has not ended: its row still reads `running`. A run
   * ends its row when it completes, fails or is aborted. A row stays `running` past its run when
   * a crash cut the run off, or when recording its end failed; {@link sweepStuckRuns} ends such a
   * row at the next boot. A run whose row could not be written at all is not seen here.
   */
  hasActiveRunInSession(sessionId: string): boolean {
    if (sessionId === '') return false;
    return this.db.prepare("SELECT 1 FROM runs WHERE session_id = ? AND status = 'running' LIMIT 1").get(sessionId) !== undefined;
  }

  /**
   * Every run belonging to one session (thread), chronological — for the
   * comprehensive thread debug-export. Includes ALL statuses (completed/failed/
   * running) on purpose: a debugger needs to see the failed + in-flight turns,
   * not just the successful ones.
   */
  getRunsBySession(sessionId: string): RunRecord[] {
    const rows = this.db.prepare(
      // rowid (SQLite implicit, insertion-monotonic) breaks created_at ties in
      // INSERTION order — `id` is a random uuid, so an `id` tiebreak reorders
      // same-millisecond runs non-deterministically (flaked on fast CI).
      'SELECT * FROM runs WHERE session_id = ? ORDER BY created_at ASC, rowid ASC'
    ).all(sessionId) as RunRecord[];
    return rows.map(r => this._decRun(r));
  }

  /** Record one context-compaction event (debug-export Tier 2). */
  insertCompactionEvent(params: {
    sessionId: string;
    runId?: string | undefined;
    trigger: 'auto' | 'manual';
    occupancyBefore: number;
    occupancyAfter: number;
    messagesBefore: number;
    messagesAfter: number;
    summaryChars: number;
  }): string {
    const id = generateId();
    this.db.prepare(`
      INSERT INTO compaction_events (id, session_id, run_id, trigger, occupancy_before, occupancy_after, messages_before, messages_after, summary_chars)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      params.sessionId,
      params.runId ?? null,
      params.trigger,
      params.occupancyBefore,
      params.occupancyAfter,
      params.messagesBefore,
      params.messagesAfter,
      params.summaryChars,
    );
    return id;
  }

  /** All compaction events for one session (thread), chronological. */
  getCompactionEventsBySession(sessionId: string): CompactionEventRecord[] {
    return this.db.prepare(
      'SELECT * FROM compaction_events WHERE session_id = ? ORDER BY created_at ASC, rowid ASC'
    ).all(sessionId) as CompactionEventRecord[];
  }

  getRunToolCalls(runId: string): ToolCallRecord[] {
    const rows = this.db.prepare(
      'SELECT * FROM run_tool_calls WHERE run_id = ? ORDER BY sequence_order'
    ).all(runId) as ToolCallRecord[];
    return rows.map(tc => this._decToolCall(tc));
  }

  /**
   * All tool calls across every run belonging to one session (thread).
   * A conversation spans many runs (one per turn); `getRunToolCalls` only sees
   * a single run, so process capture must read the whole session instead.
   * Ordered by run creation, then `rowid` to disambiguate same-second runs
   * (`runs.created_at` has second granularity), then per-run sequence.
   */
  /**
   * The tool_use ids of this session's calls the ledger records as failed: thrown and soft
   * failures alike (`is_error = 1`). Calls written before `tool_use_id` and `is_error` existed
   * have neither and are not in it. Workflow steps' replayed calls are left out, as in
   * `getSessionToolCalls`.
   */
  getFailedToolUseIds(sessionId: string): Set<string> {
    const rows = this.db.prepare(`
      SELECT tc.tool_use_id AS id FROM run_tool_calls tc
      JOIN runs r ON r.id = tc.run_id
      WHERE r.session_id = ?
        AND r.run_type != 'pipeline_step'
        AND tc.is_error = 1
        AND tc.tool_use_id IS NOT NULL
    `).all(sessionId) as Array<{ id: string }>;
    return new Set(rows.map((r) => r.id));
  }

  getSessionToolCalls(sessionId: string): ToolCallRecord[] {
    const rows = this.db.prepare(`
      SELECT tc.* FROM run_tool_calls tc
      JOIN runs r ON r.id = tc.run_id
      WHERE r.session_id = ?
        -- A2 capture-pollution guard: never re-surface a workflow step's
        -- REPLAYED tool calls to save_workflow / pattern analysis.
        AND r.run_type != 'pipeline_step'
      -- Insertion order IS execution order: rows are written as each call
      -- finishes. Ordering by the RUN first (created_at, rowid) breaks as soon
      -- as one turn's calls live on more than one run -- a spawned child's run
      -- is always younger than its parent's, so every child call sorted AFTER
      -- every call the parent made that turn, however early the child ran.
      --
      -- The only consumer is save_workflow, which turns this list into the
      -- steps of a saved pipeline, so a call landing at the wrong point is a
      -- wrong pipeline. sequence_order cannot fix it either: it is per-run, so
      -- two runs both start at 0.
      ORDER BY tc.rowid
    `).all(sessionId) as ToolCallRecord[];
    return rows.map(tc => this._decToolCall(tc));
  }

  /** Per-run data with tool names for Pattern Engine. */
  getRunsForAnalysis(limit = 200): AnalysisRun[] {
    const rows = this.db.prepare(`
      SELECT r.id, r.session_id, r.status, r.duration_ms, r.cost_usd,
             GROUP_CONCAT(tc.tool_name) as tool_names
      FROM runs r
      LEFT JOIN run_tool_calls tc ON tc.run_id = r.id
      WHERE r.status != 'running'
        AND r.run_type != 'pipeline_step' -- A2 overlay, excluded from analysis
      GROUP BY r.id
      ORDER BY r.created_at DESC
      LIMIT ?
    `).all(limit) as Array<{
      id: string; session_id: string; status: string;
      duration_ms: number; cost_usd: number; tool_names: string | null;
    }>;

    return rows.map(r => ({
      id: r.id,
      sessionId: r.session_id,
      status: r.status,
      toolNames: r.tool_names ? [...new Set(r.tool_names.split(','))] : [],
      durationMs: r.duration_ms,
      costUsd: r.cost_usd,
    }));
  }

  /** Thread-level aggregates for insights UI. */
  getThreadAggregates(limit = 20): ThreadAggregate[] {
    // Step 1: aggregate runs per session
    const rows = this.db.prepare(`
      SELECT r.session_id,
             COALESCE(t.title, '') as title,
             COUNT(*) as run_count,
             SUM(CASE WHEN r.status = 'completed' THEN 1 ELSE 0 END) as success_count,
             SUM(CASE WHEN r.status = 'failed' THEN 1 ELSE 0 END) as failed_count,
             COALESCE(SUM(r.duration_ms), 0) as total_duration_ms,
             COALESCE(SUM(r.cost_usd), 0) as total_cost_usd,
             MAX(r.created_at) as last_run_at
      FROM runs r
      LEFT JOIN threads t ON t.id = r.session_id
      WHERE r.session_id != '' AND r.status != 'running'
        -- A2: a pipeline_step row carries session_id = the pipeline run id (a
        -- non-empty UUID with no matching threads row); without this guard each
        -- workflow run would surface as a phantom untitled "thread" carrying the
        -- summed step cost. Observability rows never appear in thread insights.
        AND r.run_type != 'pipeline_step'
      GROUP BY r.session_id
      ORDER BY last_run_at DESC
      LIMIT ?
    `).all(limit) as Array<{
      session_id: string; title: string; run_count: number;
      success_count: number; failed_count: number;
      total_duration_ms: number; total_cost_usd: number; last_run_at: string;
    }>;

    // Step 2: get tool counts per session (separate query to avoid GROUP_CONCAT explosion)
    return rows.map(r => {
      const toolRows = this.db.prepare(`
        SELECT tc.tool_name, COUNT(*) as cnt
        FROM run_tool_calls tc
        JOIN runs ru ON ru.id = tc.run_id
        WHERE ru.session_id = ?
        GROUP BY tc.tool_name
        ORDER BY cnt DESC
      `).all(r.session_id) as Array<{ tool_name: string; cnt: number }>;

      const toolCounts: Record<string, number> = {};
      for (const tr of toolRows) toolCounts[tr.tool_name] = tr.cnt;

      return {
        sessionId: r.session_id,
        title: r.title,
        runCount: r.run_count,
        successCount: r.success_count,
        failedCount: r.failed_count,
        toolCounts,
        totalDurationMs: r.total_duration_ms,
        totalCostUsd: r.total_cost_usd,
        lastRunAt: r.last_run_at,
      };
    });
  }

  // ── Metrics (S5b'-c: relocated from agent-memory.db) ──────────────

  /**
   * Upsert a computed KPI metric — {@link KpiEngine}'s output. Relocated from
   * AgentMemoryDb in S5b'-c: the writer and its inputs (`runs`/`run_tool_calls`)
   * both live on history.db, so the metric lands here too, collapsing the old
   * cross-file KpiEngine→AgentMemoryDb write. Upsert key = (metric_name, window,
   * scope) with a NULL scope collapsed to '' so a global metric keeps one row.
   * Pure telemetry — no PII, no encryption. Byte-identical logic to the retired
   * `AgentMemoryDb.upsertMetric`.
   */
  upsertMetric(props: {
    metricName: string;
    value: number;
    sampleCount?: number | undefined;
    window?: string | undefined;
    scopeType?: string | undefined;
    scopeId?: string | undefined;
  }): void {
    const now = new Date().toISOString();
    const window = props.window ?? 'all_time';
    const existing = this.db.prepare(`
      SELECT id FROM metrics WHERE metric_name = ? AND window = ?
        AND COALESCE(scope_type, '') = COALESCE(?, '')
        AND COALESCE(scope_id, '') = COALESCE(?, '')
    `).get(props.metricName, window, props.scopeType ?? '', props.scopeId ?? '') as { id: string } | undefined;

    if (existing) {
      this.db.prepare(`
        UPDATE metrics SET value = ?, sample_count = ?, computed_at = ? WHERE id = ?
      `).run(props.value, props.sampleCount ?? 1, now, existing.id);
    } else {
      this.db.prepare(`
        INSERT INTO metrics (id, metric_name, scope_type, scope_id, value, sample_count, window, computed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(randomUUID(), props.metricName, props.scopeType ?? null, props.scopeId ?? null,
        props.value, props.sampleCount ?? 1, window, now);
    }
  }

  /**
   * Read computed KPI metrics, newest first; optional name/window filter. A NULL
   * param disables that filter (fully parameterized — no SQL interpolation), so an
   * empty-string arg is treated as "no filter" like the retired legacy getter.
   */
  getMetrics(metricName?: string | undefined, window?: string | undefined): MetricRow[] {
    return this.db.prepare(`
      SELECT * FROM metrics
      WHERE (? IS NULL OR metric_name = ?)
        AND (? IS NULL OR window = ?)
      ORDER BY computed_at DESC
    `).all(
      metricName || null, metricName || null,
      window || null, window || null,
    ) as MetricRow[];
  }

  /**
   * Add `usd` to a finished run's stored cost, in one statement so a concurrent write of the same
   * row cannot lose either. For spend that comes after the run's own record: the follow-up chip
   * call (`Session.followUpsAfterRun`). Returns whether a row took it; a run that is missing or
   * still running takes nothing.
   */
  addRunCost(id: string, usd: number): boolean {
    if (!Number.isFinite(usd) || usd <= 0) return false;
    const info = this.db.prepare(`UPDATE runs SET cost_usd = cost_usd + ? WHERE id = ? AND status != 'running'`).run(usd, id);
    return info.changes > 0;
  }

  /**
   * Canonical per-thread totals — the SINGLE source of truth for a thread's
   * cumulative cost/tokens. Sums every recorded run for the session (LLM +
   * voice + spawned sub-runs, excluding only in-flight `running` rows), so it
   * matches the per-thread group total shown in Run History.
   *
   * `threads.total_cost_usd` used to be OVERWRITTEN with the last run's cost
   * each turn (session.ts) — a 20-run thread showed one turn's spend. Stamping
   * the thread row from this getter at run-end makes it self-healing: any
   * historically-wrong value is corrected on the thread's next run.
   */
  getThreadTotals(sessionId: string): { cost_usd: number; tokens_in: number; tokens_out: number } {
    const row = this.db.prepare(`
      SELECT COALESCE(SUM(cost_usd), 0) as cost_usd,
             COALESCE(SUM(tokens_in), 0) as tokens_in,
             COALESCE(SUM(tokens_out), 0) as tokens_out
      FROM runs
      WHERE session_id = ? AND status != 'running'
        -- A2: exclude the pipeline_step overlay for consistency with the other 4
        -- spend aggregates — this was the lone one missing the guard. Defensive,
        -- not a fix for an observed bug: pipeline_step rows are keyed on the
        -- pipeline's OWN run UUID (runner.ts: session_id = state.runId), never a
        -- chat session id, so this getter never matched them in practice. But the
        -- A2 invariant is "pipeline_step must NEVER move a spend aggregate", so
        -- align this one too rather than rely on that keying accident.
        AND run_type != 'pipeline_step'
    `).get(sessionId) as { cost_usd: number; tokens_in: number; tokens_out: number } | undefined;
    return row ?? { cost_usd: 0, tokens_in: 0, tokens_out: 0 };
  }

  // ── Model-provenance backfill ──
  // The exactly-once gate for the boot-backfill in engine.ts, mirroring engine.db's
  // `verb_backfill_marker`. The recovery itself lives here (it owns the threads DB)
  // but is DRIVEN from engine.ts because it needs the per-instance default tier.

  isModelProvenanceBackfillDone(): boolean {
    try {
      const row = this.db.prepare('SELECT done FROM model_provenance_backfill_marker WHERE id = 1').get() as
        { done: number } | undefined;
      return row?.done === 1;
    } catch {
      // Marker table absent (a pre-v49 DB mid-migration / a degraded open) → treat
      // as not-done so the next healthy boot retries rather than skipping silently.
      return false;
    }
  }

  markModelProvenanceBackfillDone(): void {
    this.db.prepare('UPDATE model_provenance_backfill_marker SET done = 1 WHERE id = 1').run();
  }

  /**
   * One-shot recovery of pre-column provenance: the v47 column starts
   * every existing thread at `'unknown'`. A thread whose NORMALISED tier differs
   * from the instance default was almost certainly a deliberate pick (the composer
   * picker shipped before this column), so label it `'user'` — strictly better
   * than a blanket `'unknown'` that erases every real historical pick. Only touches
   * rows still at `'unknown'` (never clobbers a fresh `'user'`/`'default'` write).
   * Normalises legacy brand names (`sonnet`/`opus`/`haiku`) since the DB DDL default
   * is `'sonnet'` and pre-rename rows carry brand names; an unparseable tier is
   * treated as the default (NOT claimed as a pick — conservative). BEST-EFFORT +
   * ADVISORY-ONLY: an internal `fast`/escalation thread on a non-default instance is
   * over-labelled `'user'`, which is harmless because `source` gates nothing (v47
   * caveat). Returns the
   * number of rows labelled.
   */
  backfillModelTierSourceFromDefault(defaultTier: ModelTier): number {
    const rows = this.db.prepare(
      "SELECT id, model_tier FROM threads WHERE model_tier_source = 'unknown'",
    ).all() as Array<{ id: string; model_tier: string }>;
    const toMark = rows.filter(r => (normalizeTier(r.model_tier) ?? defaultTier) !== defaultTier);
    if (toMark.length === 0) return 0;
    const upd = this.db.prepare("UPDATE threads SET model_tier_source = 'user' WHERE id = ?");
    this.db.transaction((ids: string[]) => { for (const id of ids) upd.run(id); })(toMark.map(r => r.id));
    return toMark.length;
  }

  getStats(): RunStats {
    const totals = this.db.prepare(`
      SELECT COUNT(*) as total_runs,
             SUM(CASE WHEN COALESCE(kind,'llm') = 'llm' AND spawn_depth = 0 AND run_type != 'batch_item' THEN 1 ELSE 0 END) as user_turn_runs,
             COALESCE(SUM(tokens_in), 0) as total_tokens_in,
             COALESCE(SUM(tokens_out), 0) as total_tokens_out,
             COALESCE(SUM(cost_usd), 0) as total_cost_usd,
             COALESCE(AVG(duration_ms), 0) as avg_duration_ms
      FROM runs WHERE status != 'running'
        -- Count every TERMINAL run — completed AND failed. A failed/interrupted
        -- run still burned (provider-billed) tokens, so its cost is real spend;
        -- excluding it under-reports cost and let the persistent budget cap be
        -- bypassed by forcing runs to fail after consuming tokens. Only 'running'
        -- (not-yet-finalized) rows are excluded. This predicate MUST match every
        -- other spend aggregate below — the old getThreadTotals-includes-failed /
        -- rest-exclude-failed split was the footer↔dashboard drift.
        -- A2: pipeline_step rows are an observability overlay (live progress +
        -- tool-call attribution); they carry real per-step cost/tokens for the
        -- run-detail view but must NEVER move spend/stats/usage aggregates.
        AND run_type != 'pipeline_step'
    `).get() as { total_runs: number; user_turn_runs: number | null; total_tokens_in: number; total_tokens_out: number; total_cost_usd: number; avg_duration_ms: number };

    const costByModel = this.db.prepare(`
      SELECT model_id,
             COALESCE(SUM(cost_usd), 0) as cost_usd,
             COUNT(*) as run_count,
             COALESCE(SUM(tokens_in), 0) as tokens_in,
             COALESCE(SUM(tokens_out), 0) as tokens_out,
             COALESCE(SUM(tokens_cache_read), 0) as tokens_cache_read,
             COALESCE(SUM(tokens_cache_write), 0) as tokens_cache_write
      FROM runs WHERE status != 'running'
        AND run_type != 'pipeline_step' -- A2 overlay, excluded from spend
      GROUP BY model_id ORDER BY cost_usd DESC
    `).all() as ModelBreakdownEntry[];

    // Spend without a run of its own (v62: the bulk judge's calls, workflow steps): cost and
    // tokens, never a run or a turn.
    const judge = this.db.prepare(
      `SELECT COALESCE(SUM(cost_usd), 0) AS cost_usd, COALESCE(SUM(tokens_in), 0) AS tokens_in, COALESCE(SUM(tokens_out), 0) AS tokens_out FROM bulk_cost_days`,
    ).get() as { cost_usd: number; tokens_in: number; tokens_out: number };
    return {
      ...totals,
      total_cost_usd: totals.total_cost_usd + judge.cost_usd,
      total_tokens_in: totals.total_tokens_in + judge.tokens_in,
      total_tokens_out: totals.total_tokens_out + judge.tokens_out,
      user_turn_runs: totals.user_turn_runs ?? 0,
      cost_by_model: this.withJudgeSpendByModel(costByModel),
    };
  }

  /**
   * Book one paid call of a bulk run's judge (`bulk_judge`, PRD bulk-loop §3.1). It has no run
   * of its own, so this is the row the spend aggregates — and with them the daily and monthly
   * limits — count it from. Never counted as a run or a turn.
   */
  recordBulkJudgeCost(entry: { runId: string; modelId: string; tokensIn: number; tokensOut: number; costUsd: number }): number {
    return Number(this.db.prepare(
      'INSERT INTO bulk_cost_days (run_id, model_id, tokens_in, tokens_out, cost_usd) VALUES (?, ?, ?, ?, ?)',
    ).run(entry.runId, entry.modelId, entry.tokensIn, entry.tokensOut, entry.costUsd).lastInsertRowid);
  }

  /**
   * Book what one workflow step spent (runner.ts `executeStep`, once per step that spent, on every
   * way the step ends). The step's `pipeline_step` run keeps its cost for the run-detail view and is
   * excluded from every aggregate; this row is what the spend aggregates — and with them the daily
   * and monthly limits — count it from, as for the judge. Never counted as a run or a turn.
   */
  recordStepSpend(entry: { runId: string; modelId: string; tokensIn: number; tokensOut: number; costUsd: number }): void {
    this.db.prepare(
      'INSERT INTO bulk_cost_days (run_id, model_id, tokens_in, tokens_out, cost_usd) VALUES (?, ?, ?, ?, ?)',
    ).run(entry.runId, entry.modelId, entry.tokensIn, entry.tokensOut, entry.costUsd);
  }

  /** Replace a call's provisional row (its worst case, booked before the call) by what the call
   *  cost; a call that was never paid for settles at 0. The row keeps its day. */
  settleBulkJudgeCost(id: number, entry: { tokensIn: number; tokensOut: number; costUsd: number }): void {
    this.db.prepare('UPDATE bulk_cost_days SET tokens_in = ?, tokens_out = ?, cost_usd = ? WHERE id = ?')
      .run(entry.tokensIn, entry.tokensOut, entry.costUsd, id);
  }

  /** `byModel` with the spend without a run of its own (v62: the judge's calls, workflow steps)
   *  added per model; it adds no run. */
  private withJudgeSpendByModel(byModel: ModelBreakdownEntry[]): ModelBreakdownEntry[] {
    const judge = this.db.prepare(
      `SELECT model_id, COALESCE(SUM(cost_usd), 0) AS cost_usd, COALESCE(SUM(tokens_in), 0) AS tokens_in,
         COALESCE(SUM(tokens_out), 0) AS tokens_out FROM bulk_cost_days GROUP BY model_id`,
    ).all() as Array<{ model_id: string; cost_usd: number; tokens_in: number; tokens_out: number }>;
    if (judge.length === 0) return byModel;
    const out = byModel.map((e) => ({ ...e }));
    for (const j of judge) {
      const hit = out.find((e) => e.model_id === j.model_id);
      if (hit) {
        hit.cost_usd += j.cost_usd;
        hit.tokens_in += j.tokens_in;
        hit.tokens_out += j.tokens_out;
      } else {
        out.push({ model_id: j.model_id, cost_usd: j.cost_usd, run_count: 0, tokens_in: j.tokens_in, tokens_out: j.tokens_out, tokens_cache_read: 0, tokens_cache_write: 0 });
      }
    }
    return out.sort((a, b) => b.cost_usd - a.cost_usd);
  }

  // === Cost queries (Sprint 5) ===

  /**
   * Daily cost buckets for the last `days` calendar days **ending today in the
   * user's local timezone**. `created_at` is stored UTC; a Zurich user (UTC+2)
   * who ran something at 00:30 local expects it under today, not yesterday's
   * UTC bucket. `tzOffsetMin` is the JS `Date.getTimezoneOffset()` convention
   * (UTC+2 → -120); we shift each timestamp by `-tzOffsetMin` minutes before
   * bucketing so `date()` groups by the local calendar day, and bound the
   * window by the same shifted clock. Omitting the offset preserves the old
   * UTC behaviour. This is the spine of footer↔dashboard "today" agreement.
   */
  getCostByDay(days: number, opts?: { tzOffsetMin?: number }): Array<{ day: string; cost_usd: number; run_count: number; user_turns: number }> {
    // Bucket key is tz-shifted (local calendar day); the WINDOW predicate stays
    // `created_at >= datetime('now','-N days')`. Row inclusion is `status !=
    // 'running'` — the SAME as every other spend aggregate — so the budget-
    // enforcement path (session-budget.ts → checkPersistentBudget) counts the
    // cost of failed/interrupted runs too. Previously this excluded 'failed',
    // which let the daily/monthly cap be bypassed by forcing runs to fail after
    // burning tokens. Only the day GROUPING is tz-local. mod = minutes to add.
    // `user_turns` (chat turns, excl. voice + spawned/batch sub-runs) is the
    // headline "N runs" count; `run_count` stays all-rows for callers that need
    // the full count.
    const mod = `${-(opts?.tzOffsetMin ?? 0)} minutes`;
    const days_ = this.db.prepare(`
      SELECT date(created_at, ?) as day,
             COALESCE(SUM(cost_usd), 0) as cost_usd,
             COUNT(*) as run_count,
             SUM(CASE WHEN COALESCE(kind,'llm') = 'llm' AND spawn_depth = 0 AND run_type != 'batch_item' THEN 1 ELSE 0 END) as user_turns
      FROM runs
      WHERE created_at >= datetime('now', ?) AND status != 'running'
        AND run_type != 'pipeline_step' -- A2 overlay, excluded from spend
      GROUP BY date(created_at, ?) ORDER BY day DESC
    `).all(mod, `-${days} days`, mod) as Array<{ day: string; cost_usd: number; run_count: number; user_turns: number }>;
    // Spend without a run of its own (v62: the bulk judge's calls and each workflow step's spend),
    // bucketed by the same shifted clock and window. It adds spend to a day, never a run or a turn.
    const judge = this.db.prepare(`
      SELECT date(created_at, ?) as day, COALESCE(SUM(cost_usd), 0) as cost_usd FROM bulk_cost_days
      WHERE created_at >= datetime('now', ?) GROUP BY date(created_at, ?)
    `).all(mod, `-${days} days`, mod) as Array<{ day: string; cost_usd: number }>;
    for (const j of judge) {
      const hit = days_.find((d) => d.day === j.day);
      if (hit) hit.cost_usd += j.cost_usd;
      else days_.push({ day: j.day, cost_usd: j.cost_usd, run_count: 0, user_turns: 0 });
    }
    return days_.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
  }


  getCostByModel(): ModelBreakdownEntry[] {
    return this.withJudgeSpendByModel(this.db.prepare(`
      SELECT model_id,
             COALESCE(SUM(cost_usd), 0) as cost_usd,
             COUNT(*) as run_count,
             COALESCE(SUM(tokens_in), 0) as tokens_in,
             COALESCE(SUM(tokens_out), 0) as tokens_out,
             COALESCE(SUM(tokens_cache_read), 0) as tokens_cache_read,
             COALESCE(SUM(tokens_cache_write), 0) as tokens_cache_write
      FROM runs WHERE status != 'running' -- exclude in-flight (no finalized cost); failed counts
        AND run_type != 'pipeline_step' -- A2 overlay, excluded from spend
      GROUP BY model_id ORDER BY cost_usd DESC
    `).all() as ModelBreakdownEntry[]);
  }

  /**
   * Boot-time recovery: any run still marked 'running' when the engine starts
   * was killed mid-flight by the previous process (crash, OOM, container
   * restart) and can never finalize itself — lynox is one-engine-per-DB, so on
   * boot there is no other live writer and every 'running' row is an orphan.
   * Flip them to 'failed' so (a) they stop reading as perpetually in-flight and
   * (b) any partial cost recorded before the crash now counts in the spend
   * aggregates (which include 'failed'). Mirrors run_registry.sweepInterrupted()
   * — that recovers the live-run nav table; this recovers the cost-history
   * table. `stop_reason` is stamped only when empty so a boot-swept orphan is
   * distinguishable from a genuinely errored run without clobbering a real
   * reason. Returns the number of rows swept.
   */
  sweepStuckRuns(): number {
    return this.db.prepare(
      `UPDATE runs
         SET status = 'failed',
             stop_reason = CASE WHEN stop_reason = '' THEN 'interrupted' ELSE stop_reason END
       WHERE status = 'running'`,
    ).run().changes;
  }

  /**
   * Boot-time recovery for the pipeline_runs record (2a/B4) — the sibling of
   * {@link sweepStuckRuns} for the `runs` table. A workflow run still 'running'
   * at boot was killed mid-flight (the finalize in runManifest's `finally` never
   * ran) and can never close itself; one-engine-per-DB means no other live
   * writer, so every 'running' row is an orphan. Flip it to the terminal
   * 'interrupted' so it stops reading as perpetually in-flight in the run list.
   *
   * The finalize never ran, so the run's totals are still their 0 defaults — but
   * its as-completed step rows (B3) DO carry the real spend of every step that
   * finished before the crash. So the sweep also BACKFILLS step_count + totals
   * from those rows: an interrupted run then reports "3 steps · $0.42" instead of
   * a misleading "0 steps · $0", and becomes a truthful sample for the cost
   * aggregate (which excludes only rows whose totals are still placeholders).
   *
   * Multi-process safety: this sweep is unconditional-by-status while the
   * finalize (updatePipelineRun) is unconditional-by-id — so a run swept here
   * but still finalizing in another process is corrected back to its real
   * terminal status by the finalize, which must therefore NEVER be guarded with
   * "only-if-running". Returns the number of rows swept.
   */
  sweepStuckPipelineRuns(): number {
    return this.db.prepare(
      `UPDATE pipeline_runs SET
         status = 'interrupted',
         step_count = (SELECT COUNT(*) FROM pipeline_step_results WHERE pipeline_run_id = pipeline_runs.id),
         total_cost_usd = (SELECT COALESCE(SUM(cost_usd), 0) FROM pipeline_step_results WHERE pipeline_run_id = pipeline_runs.id),
         total_tokens_in = (SELECT COALESCE(SUM(tokens_in), 0) FROM pipeline_step_results WHERE pipeline_run_id = pipeline_runs.id),
         total_tokens_out = (SELECT COALESCE(SUM(tokens_out), 0) FROM pipeline_step_results WHERE pipeline_run_id = pipeline_runs.id),
         total_duration_ms = (SELECT COALESCE(SUM(duration_ms), 0) FROM pipeline_step_results WHERE pipeline_run_id = pipeline_runs.id)
       WHERE status = 'running'`,
    ).run().changes;
  }

  /** What a claim says, as the route needs it. `startedAt === null` means nothing was
   *  spent under this claim; a non-null value means it was, whatever `pipeline_runs`
   *  does or does not hold (PRD idempotency-bulk-first §3.1). */
  readWorkflowRunClaim(workflowId: string, key: string): { runId: string; startedAt: string | null } | null {
    const r = this.db.prepare(
      'SELECT run_id, started_at FROM workflow_run_claims WHERE workflow_id = ? AND key = ?',
    ).get(workflowId, key) as { run_id: string; started_at: string | null } | undefined;
    return r === undefined ? null : { runId: r.run_id, startedAt: r.started_at };
  }

  /** Take the claim, or learn that someone already holds it. The INSERT **is** the
   *  barrier: `ON CONFLICT DO NOTHING` plus `changes()` distinguishes "key already
   *  taken" from every other write error, which a thrown insert cannot — and that
   *  conflation is what would release a claim after a paid crash.
   *  Returns true only for the caller that took it. */
  claimWorkflowRun(workflowId: string, key: string, runId: string): boolean {
    return this.db.prepare(
      `INSERT INTO workflow_run_claims (workflow_id, key, run_id) VALUES (?, ?, ?)
       ON CONFLICT (workflow_id, key) DO NOTHING`,
    ).run(workflowId, key, runId).changes === 1;
  }

  /** Stamp the claim as having spent something. Called SYNCHRONOUSLY from the run's
   *  `onRunStart` hook, on this same handle, before the first spend — so a process
   *  that dies before answering still leaves the mark. Keyed by `run_id` because the
   *  hook knows the run, not the caller's key. No-op when no claim points here (a
   *  cron or chat-driven run has none), which is why this returns void rather than a
   *  boolean nobody could act on. */
  markWorkflowRunStarted(runId: string): void {
    this.db.prepare(
      'UPDATE workflow_run_claims SET started_at = ? WHERE run_id = ? AND started_at IS NULL',
    ).run(new Date().toISOString(), runId);
  }

  /** Hand the claim to a NEW run id after the old run ended without a result.
   *
   *  ⚠ The status subquery is DELIBERATELY not NULL-safe, and an earlier version of this
   *  method was. It wrapped the subquery in `COALESCE(..., 'interrupted')` so that a claim
   *  whose run row never landed (the `SQLITE_BUSY` case) would restart, and the docblock
   *  argued that without it a client holding the key would wait at 409 forever. Both the
   *  mechanism and the argument were wrong, in the dangerous direction: a missing row
   *  cannot tell a run that DIED from one that is still spending, so an automatic restart
   *  there is a second paid run — the exact damage the claim exists to prevent. A missing
   *  row therefore yields NULL, `NULL IN (...)` is not true, and nothing is restarted.
   *
   *  What actually prevents the forever-409 is the KEY'S LIFETIME in the client: the route
   *  answers `run_outcome_unknown` and the library view asks its owner whether to release
   *  the attempt, naming what a new run would duplicate. The way out of that state is a new
   *  key that a person chose, not a silent restart of a run whose outcome nobody knows.
   *
   *  ⚠ This said "the library view discards the key", which was true when written and false
   *  FIVE commits later: a security round showed that discarding it on that code let the
   *  next click start a second, possibly concurrent, paid run, so it became a confirm. The
   *  decision here is unchanged; its recorded reason had stopped describing the mechanism.
   *  (The retraction first said "one commit later" — wrong, and wrong on the one thing in
   *  it that can be checked: the sentence was written in "Restart a claim only on a run
   *  with a definitive end" and falsified in "Stop the client from undoing the server's own
   *  refusal", five apart. A correction carrying a wrong number is worse than none, because
   *  the number is what a reader trusts.)
   *
   *  So what restarts is a run with a DEFINITIVE end: a `pipeline_runs` row saying `failed`
   *  or `interrupted`. `started_at IS NOT NULL` is the other precondition — a claim that
   *  never spent anything is released, not restarted. Returns true only for the caller that
   *  won the swap, so two retries cannot both restart. */
  restartWorkflowRunClaim(workflowId: string, key: string, oldRunId: string, newRunId: string): boolean {
    return this.db.prepare(
      `UPDATE workflow_run_claims SET run_id = ?, started_at = NULL
         WHERE workflow_id = ? AND key = ? AND run_id = ? AND started_at IS NOT NULL
           AND (SELECT status FROM pipeline_runs WHERE id = ?) IN ('failed','interrupted')`,
    ).run(newRunId, workflowId, key, oldRunId, oldRunId).changes === 1;
  }

  /** Release a claim that spent nothing — the request's own cleanup when the run was
   *  refused before it started. The `started_at IS NULL` guard is what keeps this from
   *  releasing a paid run: a refusal before the start and a crash after it arrive at
   *  the route in the SAME shape, so the shape cannot be the discriminator. */
  releaseUnstartedWorkflowRunClaim(workflowId: string, key: string, runId: string): boolean {
    return this.db.prepare(
      'DELETE FROM workflow_run_claims WHERE workflow_id = ? AND key = ? AND run_id = ? AND started_at IS NULL',
    ).run(workflowId, key, runId).changes === 1;
  }

  /** Boot sweep for claims: drop the ones that never spent anything. A claim WITH
   *  `started_at` is left standing on purpose — its run paid, and the route reads it as
   *  `interrupted` and allows a restart. Sweeping those would hand a second paid run to
   *  the next caller. Returns the number of rows dropped. */
  sweepUnstartedWorkflowRunClaims(): number {
    return this.db.prepare('DELETE FROM workflow_run_claims WHERE started_at IS NULL').run().changes;
  }

  /**
   * Usage Dashboard Phase 1 — aggregates completed runs in a time window into
   * the `UsageSummary` shape required by `GET /api/usage/summary`. Pre-v28
   * rows (kind=NULL) count as 'llm'. cost is returned in cents as an integer
   * so the HTTP response has no fractional-dollar rounding surprises.
   *
   * The period boundaries (`startIso`, `endIso`) are computed in the HTTP
   * handler — this method only does the aggregation + zero-fill.
   */
  getUsageSummary(opts: {
    startIso: string;
    endIso: string;
    source: 'calendar-month' | 'rolling' | 'stripe-billing';
    label: string;
  }): UsageSummary {
    const { startIso, endIso } = opts;
    // `created_at` is SQLite `datetime('now')` text (`2026-10-01 05:00:00`); the bounds come as ISO
    // (`2026-10-01T00:00:00.000Z`). Compared as text, the space sorts before the `T`: a row on the
    // window's first day fell before it, and one on the day after its end inside it. `datetime(?)`
    // brings each bound to the stored form before the compare.

    const byModelRows = this.db.prepare(`
      SELECT model_id,
             COALESCE(SUM(cost_usd), 0) as cost_usd,
             COUNT(*) as run_count,
             COALESCE(SUM(tokens_in), 0) as tokens_in,
             COALESCE(SUM(tokens_out), 0) as tokens_out,
             COALESCE(SUM(tokens_cache_read), 0) as tokens_cache_read
      FROM runs
      WHERE status != 'running'
        AND run_type != 'pipeline_step' -- A2 overlay, never in usage/billing
        AND created_at >= datetime(?) AND created_at < datetime(?)
      GROUP BY model_id
      ORDER BY cost_usd DESC
    `).all(startIso, endIso) as Array<{
      model_id: string;
      cost_usd: number;
      run_count: number;
      tokens_in: number;
      tokens_out: number;
      tokens_cache_read: number;
    }>;

    // Per-kind aggregation with `units` interpreted per-kind:
    //   llm        → tokens_in + tokens_out
    //   voice_stt  → units (seconds; 0 until providers surface duration)
    //   voice_tts  → units (characters)
    const byKindRows = this.db.prepare(`
      SELECT COALESCE(kind, 'llm') as kind,
             COALESCE(SUM(cost_usd), 0) as cost_usd,
             COALESCE(SUM(
               CASE WHEN COALESCE(kind, 'llm') = 'llm'
                    THEN tokens_in + tokens_out
                    ELSE units END
             ), 0) as unit_count,
             COUNT(*) as run_count
      FROM runs
      WHERE status != 'running'
        AND run_type != 'pipeline_step' -- A2 overlay, never in usage/billing
        AND created_at >= datetime(?) AND created_at < datetime(?)
      GROUP BY COALESCE(kind, 'llm')
      ORDER BY cost_usd DESC
    `).all(startIso, endIso) as Array<{
      kind: 'llm' | 'voice_stt' | 'voice_tts';
      cost_usd: number;
      unit_count: number;
      run_count: number;
    }>;

    const dailyRaw = this.db.prepare(`
      SELECT date(created_at) as day, COALESCE(SUM(cost_usd), 0) as cost_usd
      FROM runs
      WHERE status != 'running'
        AND run_type != 'pipeline_step' -- A2 overlay, never in usage/billing
        AND created_at >= datetime(?) AND created_at < datetime(?)
      GROUP BY date(created_at)
      ORDER BY day ASC
    `).all(startIso, endIso) as Array<{ day: string; cost_usd: number }>;

    const dailyMap = new Map(dailyRaw.map(r => [r.day, r.cost_usd]));

    // Spend without a run of its own (v62: the bulk judge's calls, workflow steps). It counts in the
    // same window as a run, so the dashboard sees what the daily and monthly limits see
    // (`getCostByDay`) — as cost and tokens, never as a run.
    const judgeRows = this.db.prepare(`
      SELECT model_id, date(created_at) as day,
             COALESCE(SUM(cost_usd), 0) as cost_usd,
             COALESCE(SUM(tokens_in), 0) as tokens_in,
             COALESCE(SUM(tokens_out), 0) as tokens_out
      FROM bulk_cost_days
      WHERE created_at >= datetime(?) AND created_at < datetime(?)
      GROUP BY model_id, date(created_at)
    `).all(startIso, endIso) as Array<{ model_id: string; day: string; cost_usd: number; tokens_in: number; tokens_out: number }>;
    for (const j of judgeRows) {
      dailyMap.set(j.day, (dailyMap.get(j.day) ?? 0) + j.cost_usd);
      const m = byModelRows.find((r) => r.model_id === j.model_id);
      if (m) {
        m.cost_usd += j.cost_usd;
        m.tokens_in += j.tokens_in;
        m.tokens_out += j.tokens_out;
      } else {
        byModelRows.push({ model_id: j.model_id, cost_usd: j.cost_usd, run_count: 0, tokens_in: j.tokens_in, tokens_out: j.tokens_out, tokens_cache_read: 0 });
      }
      const k = byKindRows.find((r) => r.kind === 'llm');
      if (k) {
        k.cost_usd += j.cost_usd;
        k.unit_count += j.tokens_in + j.tokens_out;
      } else {
        byKindRows.push({ kind: 'llm', cost_usd: j.cost_usd, unit_count: j.tokens_in + j.tokens_out, run_count: 0 });
      }
    }
    if (judgeRows.length > 0) {
      byModelRows.sort((a, b) => b.cost_usd - a.cost_usd);
      byKindRows.sort((a, b) => b.cost_usd - a.cost_usd);
    }

    const daily: Array<{ date: string; cost_cents: number }> = [];
    // One bucket per UTC day the window touches, its last day included: a window that ends
    // mid-day (rolling, or a billing period) ends on that day, not before it. Stepping from the
    // start's time of day stopped one step short and left the last day's spend out of `daily`
    // and `used_cents` while `by_model` counted it.
    // A bound that is no date gives no buckets, as before, instead of throwing.
    const first = new Date(startIso.slice(0, 10) + 'T00:00:00.000Z');
    const endMs = new Date(endIso).getTime();
    const lastDay = Number.isFinite(endMs) && Number.isFinite(first.getTime())
      ? new Date(endMs - 1).toISOString().slice(0, 10) : '';
    for (let d = first; lastDay !== '' && d.toISOString().slice(0, 10) <= lastDay; d.setUTCDate(d.getUTCDate() + 1)) {
      const iso = d.toISOString().slice(0, 10);
      daily.push({ date: iso, cost_cents: Math.round((dailyMap.get(iso) ?? 0) * 100) });
    }

    // `used_cents` is rebuilt from `daily.cost_cents` (not from a separate
    // SUM(cost_usd) over `byModelRows`) so the headline number matches the
    // bar chart, the daily-derived "Heute" tile, and the StatusBar footer
    // bit-for-bit. Cross-source drift here was an HN-launch P0: managed
    // dashboards were showing `used_cents=0` while `daily` + `by_kind` in
    // the same response carried real spend.
    const usedCents = daily.reduce((sum, d) => sum + d.cost_cents, 0);

    const unitLabelFor = (k: 'llm' | 'voice_stt' | 'voice_tts'): 'tokens' | 'characters' | 'seconds' =>
      k === 'voice_tts' ? 'characters' : k === 'voice_stt' ? 'seconds' : 'tokens';

    return {
      period: {
        label: opts.label,
        start_iso: startIso,
        end_iso: endIso,
        source: opts.source,
      },
      used_cents: usedCents,
      by_model: byModelRows.map(r => ({
        model_id: r.model_id,
        cost_cents: Math.round(r.cost_usd * 100),
        run_count: r.run_count,
        tokens_in: r.tokens_in,
        tokens_out: r.tokens_out,
        tokens_cache_read: r.tokens_cache_read,
      })),
      by_kind: byKindRows.map(r => ({
        kind: r.kind,
        cost_cents: Math.round(r.cost_usd * 100),
        unit_count: r.unit_count,
        unit_label: unitLabelFor(r.kind),
        run_count: r.run_count,
      })),
      daily,
    };
  }

  /**
   * Count tool calls of a specific type within the last N hours (via run
   * timestamps). This ENFORCES the http_request and mail-send rate limits — it
   * is not a metric, so a row that stops being visible here is a limit that
   * stops being enforced.
   *
   * Every recorded call counts, `pipeline_step` runs included.
   *
   * This used to exclude `pipeline_step`, on the stated grounds that a workflow
   * step's calls were "unrecorded, so uncounted here" and that counting them
   * would retroactively tighten the limit. The first half was wrong: the calls
   * WERE recorded, a second time, by the process-global `lynox:tool:end`
   * subscriber, which booked them onto whatever run the listening Session had
   * open. So the exclusion was not keeping a step's calls out of the count — it
   * was cancelling a DOUBLE count, and the two defects held each other up.
   *
   * Removing the duplicate write without removing this exclusion would have
   * silently un-enforced the limit for every workflow step. They fall together.
   *
   * One behaviour does change: a workflow run with no chat Session open had no
   * second row to be counted by, so its steps were never counted at all. Those
   * now count, which is the limit doing what it says.
   */
  getToolCallCountSince(toolName: string, hours: number): number {
    const row = this.db.prepare(`
      SELECT COUNT(*) as cnt FROM run_tool_calls tc
      JOIN runs r ON tc.run_id = r.id
      WHERE tc.tool_name = ? AND r.created_at >= datetime('now', ?)
    `).get(toolName, `-${hours} hours`) as { cnt: number };
    return row.cnt;
  }

  // === Batch queries (Sprint 11) ===

  getBatchRuns(parentId: string): RunRecord[] {
    return (this.db.prepare(
      'SELECT * FROM runs WHERE batch_parent_id = ? ORDER BY created_at'
    ).all(parentId) as RunRecord[]).map((r) => this._runOut(r));
  }

  getBatchSummary(parentId: string): { total: number; succeeded: number; failed: number; totalCost: number } {
    const row = this.db.prepare(`
      SELECT COUNT(*) as total,
             SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as succeeded,
             SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed,
             COALESCE(SUM(cost_usd), 0) as totalCost
      FROM runs WHERE batch_parent_id = ?
    `).get(parentId) as { total: number; succeeded: number; failed: number; totalCost: number };
    return row;
  }

  // === Spawn queries (Sprint 10) ===

  getSpawnTree(runId: string): Array<{ id: string; parent_run_id: string; child_run_id: string; depth: number }> {
    return this.db.prepare(`
      WITH RECURSIVE tree AS (
        SELECT * FROM run_spawns WHERE parent_run_id = ?
        UNION ALL
        SELECT s.* FROM run_spawns s JOIN tree t ON s.parent_run_id = t.child_run_id
      )
      SELECT * FROM tree
    `).all(runId) as Array<{ id: string; parent_run_id: string; child_run_id: string; depth: number }>;
  }

  getRunWithDescendants(runId: string): RunRecord[] {
    const tree = this.getSpawnTree(runId);
    const ids = [runId, ...tree.map(t => t.child_run_id)];
    const placeholders = ids.map(() => '?').join(',');
    return (this.db.prepare(
      `SELECT * FROM runs WHERE id IN (${placeholders}) ORDER BY created_at`
    ).all(...ids) as RunRecord[]).map((r) => this._runOut(r));
  }

  /**
   * Total spend of everything `runId` spawned, at any depth — the number a
   * per-message cost line needs to stop understating a delegated turn.
   *
   * Walks `runs.spawn_parent_id` rather than the `run_spawns` table that
   * {@link getSpawnTree} uses: the parent link is written by the spawn path
   * itself when the child run is inserted, while `run_spawns` is filled from a
   * separate `spawnEnd` subscription. Both should agree, but only the column is
   * on the write path that also records the cost, so it cannot be half-present.
   * Uses `idx_runs_spawn_parent`.
   *
   * Deliberately NOT folded into the parent's own `cost_usd`: each child is its
   * own row, and thread totals sum all rows — adding children upward would
   * double-count the thread. Callers surface it as a separate figure.
   *
   * Carries the same two guards as every other spend aggregate in this file
   * (see `getThreadTotals` / `getStats`): `run_type != 'pipeline_step'` is the
   * stated A2 billing invariant — a pipeline step must NEVER move a spend
   * aggregate — and `status != 'running'` keeps an in-flight row out. Neither
   * is reachable today (pipeline steps point at a `pipeline_runs` id, which no
   * `runs.id` can equal, and a running row still has `cost_usd = 0`), but an
   * aggregate that omits the house guards is one writer away from moving money
   * quietly, and the invariant is stated as a rule rather than a nicety.
   *
   * `UNION` rather than `UNION ALL`: dedup on `(id, cost_usd)` where `id` is
   * the primary key drops no legitimate row, and it makes a cyclic
   * `spawn_parent_id` terminate instead of spinning. A cycle is unreachable
   * from the writers in this repo — every edge points at a strictly earlier row
   * — but `better-sqlite3` is synchronous and this sits on the run-end path, so
   * the failure mode would be the whole engine wedging, not a wrong number.
   * That asymmetry is worth one keyword.
   */
  getDescendantCostUsd(runId: string): number {
    const row = this.db.prepare(`
      WITH RECURSIVE descendants AS (
        SELECT id, cost_usd FROM runs WHERE spawn_parent_id = ?
        UNION
        SELECT r.id, r.cost_usd FROM runs r JOIN descendants d ON r.spawn_parent_id = d.id
      )
      SELECT COALESCE(SUM(cost_usd), 0) as total
      FROM descendants
      WHERE id IN (
        SELECT id FROM runs WHERE status != 'running' AND run_type != 'pipeline_step'
      )
    `).get(runId) as { total: number } | undefined;
    return row?.total ?? 0;
  }

  /**
   * The requests to APIs with a cost that `runId` and every run it spawned, at any depth, sent
   * (v71): how many, and the sum of the amounts known. `estimated` when any amount is a profile
   * rate, `unpriced` how many had no amount. A sub-agent's calls are on its own run, so the
   * spawn tree is walked like {@link getDescendantCostUsd}, here with the root and every status:
   * a request a failed child sent was still sent. `UNION` for the same reason as there.
   *
   * A workflow a run of the tree started counts too (v72): its steps are `pipeline_step` runs
   * under the pipeline run (`spawn_parent_id` = the pipeline's id), and the pipeline names the
   * chat run that started it (`started_by_run_id`; a nested workflow carries the same chat run).
   * Only calls are counted here, never `cost_usd`: a step's model spend stays out of every spend
   * aggregate (A2), and this figure is a count of requests, not spend.
   */
  getApiCallsOfRun(runId: string): { calls: number; usd: number; estimated: boolean; unpriced: number } {
    const row = this.db.prepare(`
      WITH RECURSIVE tree AS (
        SELECT id FROM runs WHERE id = ?
        UNION
        SELECT r.id FROM runs r JOIN tree t ON r.spawn_parent_id = t.id
        UNION
        SELECT r.id FROM runs r
          JOIN pipeline_runs p ON r.spawn_parent_id = p.id
          JOIN tree t ON p.started_by_run_id = t.id
      )
      SELECT COUNT(*) AS calls,
             COALESCE(SUM(api_cost_usd), 0) AS usd,
             COALESCE(MAX(api_cost_source = 'profile'), 0) AS estimated,
             COALESCE(SUM(api_cost_source = 'none'), 0) AS unpriced
      FROM run_tool_calls
      WHERE run_id IN (SELECT id FROM tree) AND api_cost_source IS NOT NULL
    `).get(runId) as { calls: number; usd: number; estimated: number; unpriced: number } | undefined;
    return { calls: row?.calls ?? 0, usd: row?.usd ?? 0, estimated: (row?.estimated ?? 0) === 1, unpriced: row?.unpriced ?? 0 };
  }

  // === Analytics delegates ===

  getRepeatTasks(contextId: string, minCount: number, days: number) {
    return analytics.getRepeatTasks(this.db, contextId, minCount, days);
  }

  getFailurePatterns(contextId: string, days: number) {
    return analytics.getFailurePatterns(this.db, contextId, days);
  }

  getCacheEfficiency(contextId: string, days: number) {
    return analytics.getCacheEfficiency(this.db, contextId, days);
  }

  getModelEfficiency(contextId: string, days: number) {
    return analytics.getModelEfficiency(this.db, contextId, days);
  }

  getPromptVariantStats(contextId: string, days: number) {
    return analytics.getPromptVariantStats(this.db, contextId, days);
  }

  getToolStats(contextId: string, days: number) {
    return analytics.getToolStats(this.db, contextId, days);
  }

  /**
   * The chats any top-level workflow run was started from (register 1118). Without a time window:
   * a stats query reads its own `now`, and a run that crosses the window's edge between the two
   * reads must still be in this list.
   */
  getPipelineOriginChats(): string[] {
    return (this.db.prepare(
      "SELECT DISTINCT origin_thread_id AS id FROM pipeline_runs WHERE parent_run_id IS NULL AND origin_thread_id IS NOT NULL AND origin_thread_id != ''",
    ).all() as Array<{ id: string }>).map((r) => r.id);
  }

  getPipelineStepStats(days: number, hiddenChats: readonly string[] = [], hiddenWorkflows: readonly string[] = []) {
    return analytics.getPipelineStepStats(this.db, days, hiddenChats, hiddenWorkflows);
  }

  getPipelineCostStats(days: number, hiddenChats: readonly string[] = [], hiddenWorkflows: readonly string[] = []) {
    return analytics.getPipelineCostStats(this.db, days, hiddenChats, hiddenWorkflows);
  }

  getAvgStepCostByModelTier(days: number) {
    return analytics.getAvgStepCostByModelTier(this.db, days);
  }

  getSessionSummaries(contextId: string, days: number) {
    return analytics.getSessionSummaries(this.db, contextId, days);
  }

  // === Persistence delegates ===

  insertPromptSnapshot(hash: string, profileName: string, promptText: string): void {
    persistence.insertPromptSnapshot(this.db, hash, profileName, promptText);
  }

  getPromptSnapshot(hash: string): PromptSnapshotRecord | undefined {
    return persistence.getPromptSnapshot(this.db, hash);
  }

  /**
   * Persist a REDACTED per-turn wire snapshot (extended debug capture, operator
   * surface). Called only when the owner-consent `debug_wire_capture` setting is on,
   * once per outbound turn from the Agent seam (via the Session `onWireSnapshot`
   * callback). `user_message` is already secrets-redacted by `buildWireSnapshot`; it
   * is additionally ENCRYPTED at rest here (like runs.task_text) since it is personal
   * owner data. A snapshot without a runId is dropped — it cannot be keyed or exported.
   * INSERT OR REPLACE so a rare (run_id, turn_index) re-fire overwrites rather than
   * throwing into the (swallowed) capture path.
   */
  insertWireSnapshot(snapshot: WireSnapshot): void {
    if (!snapshot.runId) return;
    // An instance that holds an exact connection persists none, whatever the setting says.
    if (isWireCaptureClosed()) return;
    this.db.prepare(
      `INSERT OR REPLACE INTO wire_snapshots
        (run_id, turn_index, model, provider, system_prompt_hash, user_message,
         user_message_chars, tool_names, tool_count, tool_choice, temperature,
         max_tokens, ephemeral_tail_present, ephemeral_tail_chars, captured_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      snapshot.runId,
      snapshot.turnIndex,
      snapshot.model,
      snapshot.provider,
      snapshot.systemPromptHash,
      this._enc(snapshot.userMessage),
      snapshot.userMessageChars,
      JSON.stringify(snapshot.toolNames),
      snapshot.toolCount,
      snapshot.toolChoice ?? null,
      snapshot.temperature ?? null,
      snapshot.maxTokens,
      snapshot.ephemeralTailPresent ? 1 : 0,
      snapshot.ephemeralTailChars,
      snapshot.capturedAt,
    );
  }

  /**
   * Delete wire snapshots captured more than `retentionMs` before `now`. Returns the count.
   *
   * Age is `captured_at`, the capture time the Agent seam stamped — not the run's start, so a
   * long run's late turns are not dropped early. The connection runs with `secure_delete` on
   * (`zeroDeletedContent`), so a pruned row's content is overwritten, not just unlinked. Called
   * by the engine at boot and hourly, not from `insertWireSnapshot`: capture is switched off
   * after use, and then no insert would ever come to trigger it.
   */
  pruneExpiredWireSnapshots(now: number = Date.now(), retentionMs: number = WIRE_CAPTURE_RETENTION_MS): number {
    return this.db.prepare('DELETE FROM wire_snapshots WHERE captured_at < ?').run(now - retentionMs).changes;
  }


  /**
   * Read the persisted wire snapshots for a run, decrypted + turn-ordered, for the
   * owner's own debug export. `tool_names` is parsed back from its JSON column; a
   * malformed row degrades to an empty list rather than failing the whole export.
   */
  getWireSnapshotsForRun(runId: string): WireSnapshotRecord[] {
    const rows = this.db.prepare(
      `SELECT run_id, turn_index, model, provider, system_prompt_hash, user_message,
              user_message_chars, tool_names, tool_count, tool_choice, temperature,
              max_tokens, ephemeral_tail_present, ephemeral_tail_chars, captured_at
       FROM wire_snapshots WHERE run_id = ? ORDER BY turn_index ASC`,
    ).all(runId) as Array<{
      run_id: string; turn_index: number; model: string; provider: string;
      system_prompt_hash: string; user_message: string; user_message_chars: number;
      tool_names: string; tool_count: number; tool_choice: string | null;
      temperature: number | null; max_tokens: number; ephemeral_tail_present: number;
      ephemeral_tail_chars: number; captured_at: number;
    }>;
    return rows.map((r) => {
      let toolNames: string[] = [];
      try {
        const parsed: unknown = JSON.parse(r.tool_names);
        if (Array.isArray(parsed)) toolNames = parsed.filter((n): n is string => typeof n === 'string');
      } catch { /* malformed row → empty tool list, keep the rest of the snapshot */ }
      return {
        run_id: r.run_id,
        turn_index: r.turn_index,
        model: r.model,
        provider: r.provider,
        system_prompt_hash: r.system_prompt_hash,
        user_message: this._dec(r.user_message),
        user_message_chars: r.user_message_chars,
        tool_names: toolNames,
        tool_count: r.tool_count,
        tool_choice: r.tool_choice,
        temperature: r.temperature,
        max_tokens: r.max_tokens,
        ephemeral_tail_present: r.ephemeral_tail_present === 1,
        ephemeral_tail_chars: r.ephemeral_tail_chars,
        captured_at: r.captured_at,
      };
    });
  }

  insertScope(id: string, type: string, name: string, parentId?: string | undefined): void {
    persistence.insertScope(this.db, id, type, name, parentId);
  }

  getScope(id: string): { id: string; type: string; name: string; parent_id: string | null; metadata: string | null; created_at: string; updated_at: string } | undefined {
    return persistence.getScope(this.db, id);
  }

  listScopes(type?: string | undefined): Array<{ id: string; type: string; name: string; parent_id: string | null; created_at: string }> {
    return persistence.listScopes(this.db, type);
  }

  deleteScope(id: string): boolean {
    return persistence.deleteScope(this.db, id);
  }

  getScopeChildren(parentId: string): Array<{ id: string; type: string; name: string; parent_id: string | null; created_at: string }> {
    return persistence.getScopeChildren(this.db, parentId);
  }

  getScopeTree(rootId: string): Array<{ id: string; type: string; name: string; parent_id: string | null; depth: number }> {
    return persistence.getScopeTree(this.db, rootId);
  }

  insertEmbedding(params: {
    projectId: string;
    namespace: string;
    text: string;
    embedding: Buffer;
    embeddingDim: number;
    provider: string;
    sourceRunId?: string | undefined;
    scopeType?: string | undefined;
    scopeId?: string | undefined;
  }): string {
    return persistence.insertEmbedding(this.db, params);
  }

  getEmbeddings(projectId: string): Array<{
    id: string;
    project_id: string;
    namespace: string;
    text: string;
    embedding: Buffer;
    embedding_dim: number;
    provider: string;
    source_run_id: string | null;
    last_retrieved_at: string | null;
    created_at: string;
  }> {
    return persistence.getEmbeddings(this.db, projectId);
  }

  updateEmbeddingRetrieved(id: string): void {
    persistence.updateEmbeddingRetrieved(this.db, id);
  }

  deleteOldEmbeddings(daysOld: number): number {
    return persistence.deleteOldEmbeddings(this.db, daysOld);
  }

  getStaleEmbeddings(
    scopeType: string,
    scopeId: string,
    daysOld: number,
  ): Array<{
    id: string; text: string; namespace: string;
    created_at: string; last_retrieved_at: string | null;
  }> {
    return persistence.getStaleEmbeddings(this.db, scopeType, scopeId, daysOld);
  }

  deleteEmbedding(id: string): boolean {
    return persistence.deleteEmbedding(this.db, id);
  }

  getEmbeddingsByScope(scopeType: string, scopeId: string): Array<{
    id: string; project_id: string; namespace: string; text: string;
    embedding: Buffer; embedding_dim: number; provider: string;
    source_run_id: string | null; last_retrieved_at: string | null; created_at: string;
    scope_type: string; scope_id: string;
  }> {
    return persistence.getEmbeddingsByScope(this.db, scopeType, scopeId);
  }

  getEmbeddingsMultiScope(scopes: Array<{ type: string; id: string }>): Array<{
    id: string; project_id: string; namespace: string; text: string;
    embedding: Buffer; embedding_dim: number; provider: string;
    source_run_id: string | null; last_retrieved_at: string | null; created_at: string;
    scope_type: string; scope_id: string;
  }> {
    return persistence.getEmbeddingsMultiScope(this.db, scopes);
  }

  getEmbeddingsFiltered(projectId: string, opts?: { namespace?: string | undefined; limit?: number | undefined }): Array<{
    id: string; project_id: string; namespace: string; text: string;
    embedding: Buffer; embedding_dim: number; provider: string;
    source_run_id: string | null; last_retrieved_at: string | null; created_at: string;
  }> {
    return persistence.getEmbeddingsFiltered(this.db, projectId, opts);
  }

  getEmbeddingsMultiScopeFiltered(scopes: Array<{ type: string; id: string }>, opts?: { namespace?: string | undefined; limit?: number | undefined }): Array<{
    id: string; project_id: string; namespace: string; text: string;
    embedding: Buffer; embedding_dim: number; provider: string;
    source_run_id: string | null; last_retrieved_at: string | null; created_at: string;
    scope_type: string; scope_id: string;
  }> {
    return persistence.getEmbeddingsMultiScopeFiltered(this.db, scopes, opts);
  }

  insertPipelineRun(params: {
    id: string;
    manifestName: string;
    status: string;
    manifestJson: string;
    totalDurationMs?: number | undefined;
    totalCostUsd?: number | undefined;
    totalTokensIn?: number | undefined;
    totalTokensOut?: number | undefined;
    stepCount?: number | undefined;
    parentRunId?: string | undefined;
    error?: string | undefined;
    workflowId?: string | undefined;
    grantId?: string | undefined;
    startedVia?: string | undefined;
    originThreadId?: string | undefined;
    startedByRunId?: string | undefined;
  }): void {
    persistence.insertPipelineRun(this.db, params);
  }

  /** {@link getPipelineRunOrigin} for several runs at once: only the runs a chat started. */
  getPipelineRunOrigins(ids: readonly string[]): Map<string, string> {
    return persistence.getPipelineRunOrigins(this.db, ids);
  }

  /**
   * The workflows each of `ids` that names a workflow run ran under, by exact id: its own and those
   * of the runs above it, up to the run that started them all. A run a workflow step started (a
   * nested run) names its parent run, not a workflow, and carries the words of every workflow
   * above it, so a reader of it is judged by all of them. A run's step rows name the run as their
   * chat, so a reader of them is judged by these workflows too.
   *
   * A chat id, or a run under no workflow, has no entry. `null` when the run that started it all
   * cannot be found: a parent run that is not recorded, or a chain of parents deeper than
   * {@link PIPELINE_RUN_CHAIN_LIMIT} (a cycle among the rows ends there too). A caller reads `null`
   * as a run no one but the owner may read. `null` too for an id the JSON list may not carry byte
   * for byte (a lone surrogate, which the list reads back as other bytes than the row holds): it
   * would match no row, and no entry would read as a run under no workflow. A NUL comes through
   * unchanged. Throws what the read throws.
   */
  getPipelineRunWorkflows(ids: readonly string[]): Map<string, readonly string[] | null> {
    const out = new Map<string, readonly string[] | null>();
    const asked = [...new Set(ids)].filter((id) => {
      if (!/\p{Cs}/u.test(id)) return true;
      out.set(id, null);
      return false;
    });
    if (asked.length === 0) return out;
    const rows = this.db.prepare(`
      WITH RECURSIVE chain(start_id, parent_id, workflow_id, depth) AS (
        SELECT id, parent_run_id, workflow_id, 0 FROM pipeline_runs WHERE id IN (SELECT value FROM json_each(?))
        UNION ALL
        SELECT chain.start_id, p.parent_run_id, p.workflow_id, chain.depth + 1
          FROM chain JOIN pipeline_runs p ON p.id = chain.parent_id
          WHERE chain.parent_id IS NOT NULL AND chain.parent_id != '' AND chain.depth < ?
      )
      SELECT start_id, parent_id, workflow_id, depth FROM chain ORDER BY start_id, depth
    `).all(JSON.stringify(asked), PIPELINE_RUN_CHAIN_LIMIT) as Array<{ start_id: string; parent_id: string | null; workflow_id: string | null; depth: number }>;
    const chains = new Map<string, Array<{ parent_id: string | null; workflow_id: string | null }>>();
    for (const row of rows) {
      const chain = chains.get(row.start_id) ?? [];
      chain.push(row);
      chains.set(row.start_id, chain);
    }
    for (const [id, chain] of chains) {
      // The last row read is the top of the chain only when it names no parent: otherwise its
      // parent is not recorded, or the limit stopped the walk.
      const top = chain[chain.length - 1]!;
      if (top.parent_id !== null && top.parent_id !== '') { out.set(id, null); continue; }
      const workflows = [...new Set(chain.flatMap((r) => (r.workflow_id !== null && r.workflow_id !== '' ? [r.workflow_id] : [])))];
      if (workflows.length > 0) out.set(id, workflows);
    }
    return out;
  }

  /** The workflows some chat wrote into (`content-chats.ts`): such a workflow carries that chat's
   *  words, whether or not it ran from there. Throws what the read throws. */
  getWorkflowsWrittenFromChats(): string[] {
    return this._workflowStore?.writtenFromChats() ?? [];
  }

  /** The workflows that ran from a chat at least once: such a workflow carries that chat's words.
   *  Throws what the read throws. */
  getWorkflowsRunFromChats(): string[] {
    return (this.db.prepare("SELECT DISTINCT workflow_id AS id FROM pipeline_runs WHERE workflow_id IS NOT NULL AND workflow_id != '' AND origin_thread_id IS NOT NULL AND origin_thread_id != ''")
      .all() as Array<{ id: string }>).map((r) => r.id);
  }

  /** Whether a run of the workflow `workflowId` is recorded, from a chat or not. Throws what the read throws. */
  hasWorkflowRuns(workflowId: string): boolean {
    return this.db.prepare('SELECT 1 FROM pipeline_runs WHERE workflow_id = ? LIMIT 1').get(workflowId) !== undefined;
  }

  /**
   * The chats the runs of the workflow `workflowId` were started from, each once: the chats whose
   * reader decides whether a plan on that workflow shows its words (`planChatUnreadable`; the trigger
   * list reads them for all its plans at once, {@link getWorkflowsOriginChats}). A run started on a
   * schedule names none. Throws what the read throws.
   */
  getWorkflowOriginChats(workflowId: string): string[] {
    return (this.db.prepare("SELECT DISTINCT origin_thread_id AS id FROM pipeline_runs WHERE workflow_id = ? AND origin_thread_id IS NOT NULL AND origin_thread_id != ''")
      .all(workflowId) as Array<{ id: string }>).map((r) => r.id);
  }

  /**
   * {@link getWorkflowOriginChats} for several workflows in one read, for a list of plans: an entry
   * for every one of `workflowIds` this read can match (see below), empty where no chat started a
   * run of it. Throws what the read
   * throws, and throws on a row for a workflow it was not asked for, so that no entry stays empty
   * for a workflow whose runs it could not place. An id the JSON list may not carry byte for byte
   * (a lone surrogate, a NUL) gets no entry, so the caller reads it on its own
   * ({@link getWorkflowOriginChats}) rather than trusting an entry this read could not match.
   */
  getWorkflowsOriginChats(workflowIds: readonly string[]): Map<string, string[]> {
    const ids = [...new Set(workflowIds)].filter((id) => !/[\p{Cs}\0]/u.test(id));
    const out = new Map<string, string[]>(ids.map((id) => [id, []]));
    if (ids.length === 0) return out;
    const rows = this.db.prepare("SELECT DISTINCT workflow_id AS wf, origin_thread_id AS id FROM pipeline_runs WHERE workflow_id IN (SELECT value FROM json_each(?)) AND origin_thread_id IS NOT NULL AND origin_thread_id != ''")
      .all(JSON.stringify(ids)) as Array<{ wf: string; id: string }>;
    for (const r of rows) {
      const chats = out.get(r.wf);
      if (chats === undefined) throw new Error('origin chats read for a workflow not asked for');
      chats.push(r.id);
    }
    return out;
  }

  /**
   * The chats that wrote into the plan or workflow with exactly this id (`content-chats.ts`):
   * with the chats a workflow's runs started from, the chats whose reader decides whether the
   * plan shows its words (`planChatUnreadable`). Throws what the read throws, so a caller that
   * cannot tell hides the words. Without engine.db none: no plan or workflow is stored then, so
   * there are no words to keep, as {@link getWorkflowExact} reads none.
   */
  getContentChats(kind: ContentChatKind, rowId: string): string[] {
    return (kind === 'workflow' ? this._workflowStore?.contentChats(rowId) : this._triggerStore?.contentChats(rowId)) ?? [];
  }

  /**
   * The chat a pipeline run was started from, by its exact id: `null` for a run no chat
   * started (or an older row), `undefined` for no such run. Not part of {@link getPipelineRun},
   * whose row the run API sends as it is.
   */
  getPipelineRunOrigin(id: string): string | null | undefined {
    return persistence.getPipelineRunOrigin(this.db, id);
  }

  /**
   * Note which run with no chat saved `version` of artifact `artifactId`, with the text it saved.
   * A save with no such run (`runId` undefined) removes any note for that version, so a version
   * number used again after the artifact was deleted reads no earlier run. Throws what the write throws.
   */
  recordArtifactRun(artifactId: string, version: number, runId: string | undefined, content: string): void {
    if (runId === undefined || runId === '') {
      this.db.prepare('DELETE FROM artifact_run_refs WHERE artifact_id = ? AND version = ?').run(artifactId, version);
      return;
    }
    this.db.prepare(`INSERT INTO artifact_run_refs (artifact_id, version, run_id, content_sha256) VALUES (?, ?, ?, ?)
      ON CONFLICT (artifact_id, version) DO UPDATE SET run_id = excluded.run_id, content_sha256 = excluded.content_sha256, at = datetime('now')`)
      .run(artifactId, version, runId, artifactContentHash(content));
  }

  /** Remove every note for artifact `artifactId`, when the artifact itself is deleted. Throws what the write throws. */
  forgetArtifactRuns(artifactId: string): void {
    this.db.prepare('DELETE FROM artifact_run_refs WHERE artifact_id = ?').run(artifactId);
  }

  /**
   * The run with no chat that saved this version of the artifact with exactly this text, as
   * {@link recordArtifactRun} noted it; `undefined` when none did, or the text is not the one it
   * saved. Throws what the read throws.
   */
  getArtifactRun(artifactId: string, version: number, content: string): string | undefined {
    const row = this.db.prepare('SELECT run_id, content_sha256 FROM artifact_run_refs WHERE artifact_id = ? AND version = ?')
      .get(artifactId, version) as { run_id: string; content_sha256: string } | undefined;
    if (row === undefined || row.content_sha256 !== artifactContentHash(content)) return undefined;
    return row.run_id;
  }

  updatePipelineRun(id: string, params: {
    status?: string | undefined;
    totalDurationMs?: number | undefined;
    totalCostUsd?: number | undefined;
    totalTokensIn?: number | undefined;
    totalTokensOut?: number | undefined;
    stepCount?: number | undefined;
    error?: string | undefined;
  }): void {
    persistence.updatePipelineRun(this.db, id, params);
  }

  insertPipelineStepResult(params: {
    pipelineRunId: string;
    stepId: string;
    status: string;
    result?: string | undefined;
    error?: string | undefined;
    durationMs?: number | undefined;
    tokensIn?: number | undefined;
    tokensOut?: number | undefined;
    costUsd?: number | undefined;
    modelTier?: string | undefined;
  }): number | bigint {
    return persistence.insertPipelineStepResult(this.db, params);
  }

  updatePipelineStepResultText(rowId: number | bigint, result: string): void {
    persistence.updatePipelineStepResultText(this.db, rowId, result);
  }

  getRecentPipelineRuns(limit = 20): Array<{
    id: string; manifest_name: string; status: string; total_duration_ms: number;
    total_cost_usd: number; step_count: number; error: string | null; started_at: string;
  }> {
    return persistence.getRecentPipelineRuns(this.db, limit);
  }

  /**
   * A workflow run by its id or the start of it. `reader`: who asks. Only the owner finds one by
   * the start of its id; anyone else names it whole, since the start of an id names any chat's run.
   * Without a reader (lynox's own lookups of ids it holds) the start finds one as before.
   */
  getPipelineRun(id: string, reader?: RequestPrincipal): {
    id: string; manifest_name: string; status: string; manifest_json: string;
    total_duration_ms: number; total_cost_usd: number; total_tokens_in: number;
    total_tokens_out: number; step_count: number; parent_run_id: string | null;
    error: string | null; workflow_id: string | null; started_at: string; completed_at: string | null;
  } | undefined {
    return persistence.getPipelineRun(this.db, id, reader !== undefined && !isOwnerPrincipal(reader));
  }

  getPipelineStepResults(pipelineRunId: string): Array<{
    id: number; pipeline_run_id: string; step_id: string; status: string;
    result: string; error: string | null; duration_ms: number;
    tokens_in: number; tokens_out: number; cost_usd: number;
  }> {
    return persistence.getPipelineStepResults(this.db, pipelineRunId);
  }

  /**
   * Verb-store accessor for WRITES. Post-S3f engine.db is the SOLE authority for
   * trigger + workflow definitions, so a write has nowhere to land when the store
   * is null (engine.db failed to open at boot — engine.ts degrades to a null store).
   * Throw rather than silently no-op: a swallowed write is FALSE success — the
   * caller is told "saved" while nothing persisted. Reads stay `?? []`/`undefined`
   * (a degraded read under-fires the money-path, the safe direction). Honest over
   * silent, and symmetric with an open-but-failing engine.db, which already throws.
   */
  private _requireTriggerStore(): TriggerStore {
    if (!this._triggerStore) {
      throw new Error('engine.db verb store unavailable — trigger writes require engine.db, which failed to open at boot');
    }
    return this._triggerStore;
  }

  private _requireWorkflowStore(): WorkflowStore {
    if (!this._workflowStore) {
      throw new Error('engine.db verb store unavailable — workflow writes require engine.db, which failed to open at boot');
    }
    return this._workflowStore;
  }

  /** `author` is the request that saves: its turn's principal, or `null` for a write no request
   *  makes. Required, so no caller can leave it out (`WorkflowStore.upsert`). `copiedFrom` names
   *  the workflow whose steps this one copies; the copy then carries that workflow's mandate mark
   *  (`WorkflowStore.upsertCopy`). Pass it only when the server knows the source itself; a
   *  workflow imported from text or saved from what a session did carries its saver's mark alone.
   *  `contentChat` is the chats the save comes from (`sourceChatsOf`), recorded with the row
   *  (`content-chats.ts`); a save from no chat leaves it out. `takenIn` is what that chat had read
   *  (`instructionTakenIn`); every start of the workflow seeds its run from it (`workflowTakenIn`). */
  insertPlannedPipeline(planned: { id: string; name: string; goal: string; steps: InlinePipelineStep[]; reasoning: string; estimatedCost: number; createdAt: string; template?: boolean | undefined; capabilityContract?: CapabilityContract | undefined }, author: RequestPrincipal | null, copiedFrom?: string, contentChat?: WritingChats, takenIn?: UntrustedCause | undefined, madeFromChat?: boolean | undefined): void {
    // Fail-closed contract validation at the save chokepoint (Slice B / D2):
    // every producer (save_workflow, plan_task, the Slice-C edit tool) routes
    // through here, so a contract-governed workflow with an unconstrained
    // re-targetable param is rejected before it can be persisted + scheduled.
    // No contract → no-op, so existing playbooks are unaffected.
    // The text a run hands the model as its instruction (name, goal, each step's task, the
    // parameters) carries no character that renders as nothing outside the places real text puts
    // one (`hidden-text.ts`, `hidden-chars.ts`): a workflow
    // copied from someone else's would bring its hidden instructions along. Only tools save here,
    // so a refusal reaches the model that wrote it. Not read: a step's `input_template`, which is
    // a tool's arguments as a session captured them (scraped text may hold such a character, and
    // the model saving it cannot rewrite them; a run shows them escaped, `runtime-adapter.ts`), and `reasoning`, the capture's own record, which
    // never reaches a run's model. A step's id is a name: it reaches the model in a run's result
    // and in a diagnosis, and takes none of the places real text may carry one.
    const hidden = findHiddenChar({
      name: planned.name,
      goal: planned.goal,
      steps: planned.steps.map((s) => ({ task: s.task })),
      parameters: (planned as { parameters?: unknown }).parameters,
    }) ?? planned.steps.reduce<ReturnType<typeof findHiddenInName>>(
      (hit, s, i) => hit ?? (typeof s.id === 'string' ? findHiddenInName(s.id, `steps[${i}].id`) : null), null);
    if (hidden) throw new Error(hiddenCharRefusal('workflow', hidden, { steps: true }));
    // A step's id has a limited shape (`step-id.ts`): it reaches the model next to lynox's own words.
    // Every producer saves here, so no new plan carries a free-form id; one stored before the limit
    // is shown by its position, and `update_workflow_steps` names the rename it needs first.
    const shapeIssue = stepIdIssue(planned.steps);
    if (shapeIssue) throw new Error(shapeIssue);
    // A `{{<id>.result}}` no run could resolve is refused at the save, not met as raw text in a run.
    const refIssue = templateRefIssue(planned.steps);
    if (refIssue) throw new Error(refIssue);
    const contractError = validateContractAgainstSteps(planned);
    if (contractError) throw new Error(contractError);
    // S3f write-cutover: write the workflow definition DIRECTLY to engine.db. The
    // legacy history.db `pipeline_runs status='planned'` def row is retired
    // (pipeline_runs stays the run SPINE only; mig v44 purges the orphaned
    // planned/executed rows). Same serialization the legacy row stored
    // (JSON.stringify(planned)); is_template is a real column. source_run_id stays
    // null (PlannedPipeline carries the capture run only inside `reasoning`).
    const row = {
      id: planned.id,
      name: planned.name,
      description: planned.goal,
      // Move 1 (PRD §4.1): stamp the content-schema version on every native
      // write. The spread preserves whatever fields the producer passed and adds
      // the version, so the stored blob is versioned regardless of caller shape.
      definitionJson: JSON.stringify({ ...planned, schema_version: CURRENT_PIPELINE_SCHEMA_VERSION }),
      isTemplate: planned.template === true,
      sourceRunId: null,
    };
    const store = this._requireWorkflowStore();
    if (copiedFrom === undefined) store.upsert(row, author, undefined, contentChat, takenIn, madeFromChat);
    else store.upsertCopy(row, author, copiedFrom, contentChat, takenIn, madeFromChat);
  }

  /** Whether a chat made the trigger with exactly this id (`created_from_chat`); undefined without
   *  engine.db or without the row. */
  triggerMadeFromChat(id: string): boolean | undefined {
    return this._triggerStore?.madeFromChat(id);
  }

  /** Whether a chat made the workflow with exactly this id (`created_from_chat`); undefined without
   *  engine.db or without the row. Throws what the read throws. */
  workflowMadeFromChat(id: string): boolean | undefined {
    return this._workflowStore?.madeFromChat(id);
  }

  /** What the chats that wrote the workflow with exactly this id had read (`WorkflowStore.takenIn`);
   *  'none' without engine.db or without the row. */
  workflowTakenIn(id: string): UntrustedCause {
    return this._workflowStore?.takenIn(id) ?? 'none';
  }

  /** Whether nothing records where the workflow with exactly this id came from
   *  (`WorkflowStore.originUnrecorded`); false without engine.db or without the row. */
  workflowOriginUnrecorded(id: string): boolean {
    return this._workflowStore?.originUnrecorded(id) ?? false;
  }

  /** See `WorkflowStore.originConfirmExpect`. Throws without engine.db. */
  workflowOriginConfirmExpect(id: string): { expect: string } | 'not_confirmable' | undefined {
    return this._requireWorkflowStore().originConfirmExpect(id);
  }

  /** Whether the owner can confirm the origin of the workflow with exactly this id
   *  (`origin-confirm.ts`); false without engine.db or without the row. */
  workflowOriginConfirmable(id: string): boolean {
    return this._workflowStore?.originConfirmableRow(id) ?? false;
  }

  /** See `WorkflowStore.confirmOwnerOrigin`. Throws without engine.db. */
  confirmWorkflowOrigin(id: string, expect: string): import('./origin-confirm.js').OriginConfirmOutcome {
    return this._requireWorkflowStore().confirmOwnerOrigin(id, expect);
  }

  /** Whether the stored text of the workflow with exactly this id may have come from outside
   *  (`WorkflowStore.readsForeign`); true without engine.db, where nothing records it. */
  workflowReadsForeign(id: string): boolean {
    return this._workflowStore?.readsForeign(id) ?? true;
  }

  /** Move 1 (PRD §4.1): forward-migrate every stored workflow-definition blob to
   *  the current content-schema version. Boot-time, per-blob version-gated,
   *  idempotent, forward-only. No-op when the engine.db workflow store is inert. */
  migrateWorkflowContentSchema(): ContentMigrationCounts {
    return this._workflowStore?.migrateContentSchema(migratePipelineBlob) ?? { scanned: 0, migrated: 0 };
  }

  getPlannedPipeline(id: string): { id: string; manifest_json: string } | undefined {
    return this._workflowStore?.getPlanned(id);
  }

  /** Who made the workflow with exactly this id and which mandate changed it last
   *  (`WorkflowStore.authorship`); `undefined` without engine.db or without the row. */
  getWorkflowAuthorship(id: string): WorkflowAuthorship | undefined {
    return this._workflowStore?.authorship(id);
  }

  /** Whether a store connection's erasure deletes the workflow with exactly this id
   *  (`WorkflowStore.isErased`). Throws without engine.db or when the record cannot be read: a run
   *  that cannot tell does not start. */
  workflowIsErased(id: string): boolean {
    return this._requireWorkflowStore().isErased(id);
  }

  /**
   * List planned pipelines (engine.db workflow definitions), newest first. Backs
   * the Saved-Workflows library (PRD §6.8 / D13) — the caller filters on the
   * deserialized `manifest_json.template === true`.
   */
  getPlannedPipelines(limit = 100): Array<{
    id: string; manifest_name: string; manifest_json: string; step_count: number; started_at: string;
  }> {
    return this._workflowStore?.listPlanned(limit) ?? [];
  }

  /** Rename a planned pipeline's display name, as `author`. Returns false if no row matched. */
  renamePlannedPipeline(id: string, name: string, author: RequestPrincipal | null): boolean {
    return this._requireWorkflowStore().rename(id, name, author);
  }

  /** The owner's stamp on the workflow as it stands (`WorkflowStore.stampCurrent`): exact id,
   *  with the digest of what runs, and a no-op when its stamp already holds. `expectDigest`:
   *  only if the definition still has the digest the owner's preview showed. `withHosts`: only
   *  the confirm from the stamp preview, which showed the hosts its steps name. */
  setWorkflowConfirmedAt(id: string, confirmedAt: string, expectDigest?: string | undefined, withHosts?: true | undefined): boolean {
    return this._requireWorkflowStore().stampCurrent(id, confirmedAt, expectDigest, withHosts);
  }

  /** The hosts a run of exactly `planned` may read from without asking: the owner was shown them
   *  when stamping its steps, and the stamp still holds (`stampedReadHosts`). Undefined without
   *  the verb graph. */
  workflowStampedReadHosts(planned: PlannedPipeline): ReadonlySet<string> | undefined {
    return this._workflowStore?.stampedReadHosts(planned);
  }

  /** The once-only boot pass over the stamps from before the digest (`WorkflowStore.stampExistingWorkflows`). */
  stampExistingWorkflows(): number | null {
    return this._requireWorkflowStore().stampExistingWorkflows();
  }

  /** Where `planned` stands for an unattended run (`workflow-stamp.ts`): its stamp against the
   *  engine's hash, and the workflow's own marks. Without the verb graph nothing holds. */
  workflowStampState(planned: PlannedPipeline): WorkflowStampState {
    return this._workflowStore ? this._workflowStore.stampState(planned) : workflowStampState(null, planned, undefined);
  }

  /** The stored definition of exactly `id`, read from the database, never the pipeline cache. */
  getWorkflowExact(id: string): PlannedPipeline | undefined {
    return this._workflowStore?.definitionExact(id);
  }

  /** Whether a mandate ever set up or changed the workflow, taken over or not. Without the
   *  verb graph: true, so a caller that gates on it refuses. */
  workflowMandateShaped(id: string): boolean {
    return this._workflowStore ? this._workflowStore.mandateShaped(id) : true;
  }

  /** The digest of `planned` as the owner's stamp would bind it, or null without the verb graph. */
  workflowStampDigest(planned: PlannedPipeline): string | null {
    return this._workflowStore ? this._workflowStore.stampDigest(planned) : null;
  }

  /**
   * Accept a reviewed grant: its `workflow_grants` row and the workflow's contract, stamp and
   * confirm, in one engine.db transaction (`WorkflowStore.acceptReviewedGrant`). `false` when
   * the workflow is gone; nothing is written then.
   */
  acceptWorkflowReviewedGrant(row: WorkflowGrantRow, stamp: ReviewedGrantStamp, confirmedAt: string, seen: PlannedPipeline): boolean {
    return this._requireWorkflowStore().acceptReviewedGrant(row, JSON.stringify(stamp), confirmedAt, seen);
  }

  /**
   * The accepted grant a run names, as one of three cases, never as a bare `undefined`:
   * `found`; `missing` — engine.db answered and has no such row (a backup that caught
   * engine.db and history.db at different times); `unavailable` — engine.db did not answer
   * (not open, or the read failed). A reader shows the last two differently.
   */
  readWorkflowGrant(grantId: string): WorkflowGrantLookup {
    const store = this._workflowStore;
    if (!store) return { state: 'unavailable', grantId };
    let row: WorkflowGrantRow | undefined;
    try {
      row = store.getGrant(grantId);
    } catch {
      return { state: 'unavailable', grantId };
    }
    return row === undefined ? { state: 'missing', grantId } : { state: 'found', grant: row };
  }

  /** Slice B2: flip a scheduled trigger's cron kill-switch. */
  setTriggerEnabled(id: string, enabled: boolean): boolean {
    return this._requireTriggerStore().setEnabled(id, enabled);
  }

  /** Triggers-consent: stamp/clear the human first-run-confirm on a trigger (the
   *  consent surface's write). Pass an ISO timestamp to confirm a `run_agent`
   *  trigger for unattended execution, null to un-confirm. */
  setTriggerConfirmedAt(id: string, confirmedAt: string | null, confirmedBy?: string | undefined, stampConnections?: string | undefined, confirmedHosts?: readonly string[] | undefined): boolean {
    return this._requireTriggerStore().setConfirmedAt(id, confirmedAt, confirmedBy, stampConnections, confirmedHosts);
  }

  /** The stamp and the hosts the owner was shown with it (`TriggerStore.getConfirmedHosts`). */
  getTriggerConfirmedHosts(id: string): { confirmedAt: string | null; confirmedHosts: string[] | null } | undefined {
    return this._requireTriggerStore().getConfirmedHosts(id);
  }

  /** The stamp and the connections it lists, for a run's dispatch (`TriggerStore.getStampConnections`). */
  getTriggerStampConnections(id: string): { confirmedAt: string | null; stampConnections: string | null } | undefined {
    return this._requireTriggerStore().getStampConnections(id);
  }
  /** Record a request's change to a trigger, dropping its stamp when the request was not
   *  the owner's (TriggerStore.markEditedBy). Call BEFORE the change. */
  markTriggerEditedBy(id: string, editor: RequestPrincipal, clearStamp: boolean): boolean {
    return this._requireTriggerStore().markEditedBy(id, editor, clearStamp);
  }

  /** See `TriggerStore.confirmOwnerCreator`. */
  confirmTriggerRecipients(id: string, expect: string): import('./recipient-confirm.js').RecipientConfirmOutcome {
    return this._requireTriggerStore().confirmOwnerCreator(id, expect);
  }

  /** See `TriggerStore.markEditedByRun`. */
  markTriggerEditedByRun(id: string, runTag: string): boolean {
    return this._requireTriggerStore().markEditedByRun(id, runTag);
  }


  /** What a workflow's delete reads from this history (`WorkflowStore._delete`). */
  private _workflowRunReads(): WorkflowRunReads {
    return { originChats: (workflowId) => this.getWorkflowOriginChats(workflowId), hasRuns: (workflowId) => this.hasWorkflowRuns(workflowId) };
  }

  /** Delete a planned pipeline. Returns false if no row matched. Its plans keep the chats that
   *  wrote it and the chats it ran from, and its runs the chats that wrote it (`WorkflowStore._delete`). */
  deletePlannedPipeline(id: string): boolean {
    return this._requireWorkflowStore().remove(id, this._workflowRunReads());
  }

  /** What a workflow's delete reads from this history, for a delete on another handle of engine.db's (`contained-gap-sinks.ts`). */
  workflowRunReads(): WorkflowRunReads {
    return this._workflowRunReads();
  }

  /** Whether the definition was removed: its run row says so (660b). */
  markPipelineExecuted(id: string): boolean {
    // A one-shot that executed leaves the DEFINITION set (only non-templates reach
    // markPipelineExecuted). Drop its engine.db def row so the library no longer
    // lists it. The Run itself is a separate pipeline_runs SPINE row (D6).
    return this._requireWorkflowStore().dropExecuted(id, this._workflowRunReads());
  }

  insertTask(params: {
    id: string;
    title: string;
    description?: string | undefined;
    status?: string | undefined;
    priority?: string | undefined;
    assignee?: string | undefined;
    scopeType?: string | undefined;
    scopeId?: string | undefined;
    dueDate?: string | undefined;
    tags?: string | undefined;
    parentTaskId?: string | undefined;
    createdBy?: string | undefined;
  }): void {
    persistence.insertTask(this.db, params);
    this._verbMirror(() => { this._reprojectTask(params.id); });
  }

  /** Insert an AGENT-TRIGGER row. `source` (what fires it) + `effect` (what it
   *  does) are the clean axes the caller derives from intent; the store defaults
   *  them (manual / run_agent) if absent. */
  insertTrigger(params: {
    id: string;
    title: string;
    description?: string | undefined;
    status?: string | undefined;
    assignee?: string | undefined;
    scopeType?: string | undefined;
    scopeId?: string | undefined;
    scheduleCron?: string | undefined;
    nextRunAt?: string | undefined;
    source?: TriggerSource | undefined;
    effect?: TriggerEffect | undefined;
    watchConfig?: string | undefined;
    maxRetries?: number | undefined;
    notificationChannel?: string | undefined;
    pipelineId?: string | undefined;
    pipelineParams?: string | undefined;
    /** Human first-run-confirm (the `run_agent` consent gate). Absent = unconfirmed
     *  (fail-closed) — only the human HTTP create route supplies it, never the agent
     *  `task_create` tool. */
    confirmedAt?: string | undefined;
    /** The creating session's untrusted-content cause, 'none' when it had taken in none; absent
     *  where the creator records no answer, which reads as 'none'. */
    createdUntrusted?: string | undefined;
    /** Principal tag of the creating request (request-principal.ts). */
    createdBy?: string | undefined;
    /** The grant id of the mandate in `createdBy` (`mandateIdOf` of the same principal). */
    createdMandateId?: string | undefined;
    /** Principal tag of whoever supplied `confirmedAt`. */
    confirmedBy?: string | undefined;
    /** The chat the trigger is created from (`content-chats.ts`); absent for a create no chat makes. */
    contentChat?: WritingChats;
    /** Whether a chat makes the trigger (`TriggerStore.insert`). */
    madeFromChat?: boolean | undefined;
    /** Who wrote `title` and `description` (`TriggerStore.insert`); absent when nothing did. */
    textBy?: string | undefined;
    /** The grant id of the mandate in `textBy` (`mandateIdOf` of the same principal). */
    textMandateId?: string | undefined;
  }): void {
    this._requireTriggerStore().insert(params);
  }

  /** Insert a `webhook` trigger ({@link TriggerStore.insertWebhook}). */
  insertWebhookTrigger(params: Parameters<TriggerStore['insertWebhook']>[0]): void {
    this._requireTriggerStore().insertWebhook(params);
  }

  /** Retrieve the manifest JSON for a pipeline run, by its whole id (pipeline_runs.id). */
  getPipelineRunManifest(pipelineRunId: string): string | undefined {
    const row = persistence.getPipelineRun(this.db, pipelineRunId, true);
    return row?.manifest_json;
  }

  updateTask(id: string, params: {
    title?: string | undefined;
    description?: string | undefined;
    status?: string | undefined;
    priority?: string | undefined;
    assignee?: string | undefined;
    dueDate?: string | undefined;
    tags?: string | undefined;
    completedAt?: string | undefined;
  }, opts?: { scopeFilter?: Array<{ type: string; id: string }> | undefined }): boolean {
    const ok = persistence.updateTask(this.db, id, params, opts);
    this._verbMirror(() => { this._reprojectTask(id); });
    return ok;
  }

  /** Update an AGENT-TRIGGER row. */
  updateTrigger(id: string, params: {
    title?: string | undefined;
    description?: string | undefined;
    status?: string | undefined;
    assignee?: string | undefined;
    nextRunAt?: string | null | undefined;
    scheduleCron?: string | null | undefined;
    /** Durable wait state (§0 E4a/G2): the parked deadline. This is the write path
     *  the park uses — `TaskManager.update` is NOT, and must not become, one: it
     *  validates against VALID_STATUSES and rejects `waiting` by design. */
    waitingUntil?: string | null | undefined;
    /** The model tier the user chose for this trigger's runs; null clears the choice. */
    modelTier?: ModelTier | null | undefined;
    /** See `TriggerStore.updateFields`: the mark of the turn that edits the instruction. */
    editedUntrusted?: string | null | undefined;
    /** See `TriggerStore.updateFields`: the chat the edit of the instruction comes from. */
    contentChat?: WritingChats;
    /** See `TriggerStore.updateFields`: who wrote the new title or description. */
    textBy?: string | undefined;
    /** See `TriggerStore.updateFields`: the grant id of the mandate in `textBy`. */
    textMandateId?: string | undefined;
  }, opts?: { scopeFilter?: Array<{ type: string; id: string }> | undefined; leaseHolder?: string | undefined }): boolean {
    return this._requireTriggerStore().updateFields(id, params, opts);
  }

  /** See {@link TriggerStore.underLease}. */
  underTriggerLease<T>(id: string, holder: string, fn: () => T): { held: true; value: T } | { held: false } {
    return this._requireTriggerStore().underLease(id, holder, fn);
  }

  /** See {@link TriggerStore.underRunErasureFence}. Without a trigger store nothing overlapped. */
  underRunErasureFence<T>(id: string, fn: (overlapped: boolean) => T): T {
    return this._triggerStore ? this._triggerStore.underRunErasureFence(id, fn) : fn(false);
  }

  /** See {@link TriggerStore.erasureOverlapsRun}. Without a trigger store nothing overlapped. */
  erasureOverlapsRun(id: string): boolean {
    return this._triggerStore?.erasureOverlapsRun(id) ?? false;
  }

  /** See {@link TriggerStore.erasureWithholdsName}. Without a trigger store there is no erasure. */
  erasureWithholdsName(id: string): boolean {
    return this._triggerStore?.erasureWithholdsName(id) ?? false;
  }

  /** Durable wait state (§0 A10): every parked trigger, deadline or not. */
  getWaitingTriggers(): TriggerRecord[] {
    return this._triggerStore?.getWaiting() ?? [];
  }

  /** Durable wait state (§0 A6): end a wait, exactly once. Conditional on the
   *  row still being `waiting`, so the run's own un-park and the expiry sweep can
   *  both fire and only one of them takes. Returns false when the wait was
   *  already ended — which is an outcome, not an error. */
  endTriggerWait(id: string, to: Exclude<TriggerStatus, 'waiting'>): boolean {
    return this._triggerStore?.endWait(id, to) ?? false;
  }

  /** Trigger run lease (engine.db v16) — see {@link TriggerStore.claimLease}. */
  claimTriggerLease(id: string, holder: string, until: string, now: string): 'claimed' | 'interrupted' | 'held' | 'not_found' {
    return this._requireTriggerStore().claimLease(id, holder, until, now);
  }

  /** See {@link TriggerStore.leaseUntil}. */
  triggerLeaseUntil(id: string): string | null {
    return this._triggerStore?.leaseUntil(id) ?? null;
  }

  /** See {@link TriggerStore.leaseOf}. */
  triggerLease(id: string): { holder: string | null; until: string | null } | null {
    return this._triggerStore?.leaseOf(id) ?? null;
  }

  renewTriggerLease(id: string, holder: string, until: string): boolean {
    return this._requireTriggerStore().renewLease(id, holder, until);
  }

  releaseTriggerLease(id: string, holder: string): void {
    this._requireTriggerStore().releaseLease(id, holder);
  }

  /** See {@link TriggerStore.heldByAskingRun}. False without a trigger store. */
  triggerHeldByAskingRun(id: string): boolean {
    return this._triggerStore?.heldByAskingRun(id) ?? false;
  }

  /** See {@link TriggerStore.askingRunLeaseLives}. False without a trigger store. */
  triggerAskingRunLeaseLives(id: string, now?: string): boolean {
    return this._triggerStore?.askingRunLeaseLives(id, now) ?? false;
  }

  /** See {@link TriggerStore.getLostWaiting}. Empty without a trigger store. */
  getLostWaitingTriggers(now?: string): TriggerRecord[] {
    return this._triggerStore?.getLostWaiting(now) ?? [];
  }

  /** See {@link TriggerStore.isLostWait}. False without a trigger store. */
  isLostTriggerWait(id: string, now?: string): boolean {
    return this._triggerStore?.isLostWait(id, now) ?? false;
  }

  /** See {@link TriggerStore.settleLostWait}. */
  settleLostTriggerWait<T>(id: string, now: string, book: (lost: LostWait) => T): { settled: true; value: T } | { settled: false } {
    return this._requireTriggerStore().settleLostWait(id, now, book);
  }

  /** Unconfirmed `run_agent` triggers that came due and whose owner was not told yet —
   *  see {@link TriggerStore.getAwaitingConsentUnreminded}. Empty without a trigger store. */
  getAwaitingConsentUnreminded(now?: string): TriggerRecord[] {
    return this._triggerStore?.getAwaitingConsentUnreminded(now) ?? [];
  }

  /** Claim the one consent reminder of a trigger's unconfirmed phase — see
   *  {@link TriggerStore.markConsentReminded}. */
  markConsentReminded(id: string): boolean {
    return this._triggerStore?.markConsentReminded(id) ?? false;
  }

  /** Mark that an escalation of a trigger started — see {@link TriggerStore.startEscalation}.
   *  False without a trigger store. */
  startEscalation(id: string, at: string, onlyIfLater = false, chat?: DeliveryDetail['chat']): boolean {
    return this._triggerStore?.startEscalation(id, at, onlyIfLater, chat) ?? false;
  }

  /** Record whether the escalation that started at `startedAt` reached anyone — see
   *  {@link TriggerStore.recordEscalationOutcome}. False without a trigger store. */
  recordEscalationOutcome(id: string, outcome: DeliverySummary, startedAt: string, detail?: DeliveryDetail): boolean {
    return this._triggerStore?.recordEscalationOutcome(id, outcome, startedAt, detail) ?? false;
  }

  /** Durable wait state (§0 E5/A12): parked triggers whose wait has run out. The
   *  WorkerLoop tick's second query, beside {@link getDueTriggers} — which no longer
   *  returns a parked trigger at all. Empty when no trigger store is wired. */
  getExpiredWaitingTriggers(now?: string): TriggerRecord[] {
    return this._triggerStore?.getExpiredWaiting(now) ?? [];
  }

  getTask(id: string, opts?: { scopeFilter?: Array<{ type: string; id: string }> | undefined }): TaskRecord | undefined {
    if (this._subjectGraphEnabled && this._taskStore) return this._taskStore.getRecord(id, opts);
    return persistence.getTask(this.db, id, opts);
  }

  getTrigger(id: string, opts?: { scopeFilter?: Array<{ type: string; id: string }> | undefined }): TriggerRecord | undefined {
    return this._triggerStore?.getById(id, opts);
  }

  /** See `TriggerStore.isAmbiguousId`. False without a trigger store. */
  isAmbiguousTriggerId(id: string): boolean {
    return this._triggerStore?.isAmbiguousId(id) ?? false;
  }

  /** This exact id's row and every task under it, at any depth, read from the legacy table
   *  {@link deleteTask} deletes from (never the mirror, whose parent links can be NULL for
   *  older rows), unbounded. */
  getTaskDeleteSet(id: string): ReturnType<typeof persistence.getTaskDeleteSet> {
    return persistence.getTaskDeleteSet(this.db, id);
  }

  deleteTask(id: string): boolean {
    // Capture legacy's direct-subtask ids BEFORE its cascade delete, so the mirror
    // removes exactly the set legacy removes. The mirror's own parent_task_id may be
    // FK-guarded to NULL for a pre-flag orphan, so it can't recompute the cascade.
    const childIds = this._taskStore ? persistence.getTaskChildIds(this.db, id) : [];
    const ok = persistence.deleteTask(this.db, id);
    this._verbMirror(() => { this._taskStore!.remove(id, childIds); });
    return ok;
  }

  deleteTrigger(id: string): boolean {
    return this._requireTriggerStore().remove(id);
  }

  getTasks(opts?: {
    scopeType?: string | undefined;
    scopeId?: string | undefined;
    status?: string | undefined;
    assignee?: string | undefined;
    parentTaskId?: string | undefined;
    limit?: number | undefined;
  }): TaskRecord[] {
    if (this._subjectGraphEnabled && this._taskStore) return this._taskStore.listRecords(opts);
    return persistence.getTasks(this.db, opts);
  }

  getTasksDueInRange(start: string, end: string, scopes?: Array<{ type: string; id: string }> | undefined): TaskRecord[] {
    if (this._subjectGraphEnabled && this._taskStore) return this._taskStore.dueInRange(start, end, scopes);
    return persistence.getTasksDueInRange(this.db, start, end, scopes);
  }

  getOverdueTasks(scopes?: Array<{ type: string; id: string }> | undefined): TaskRecord[] {
    if (this._subjectGraphEnabled && this._taskStore) return this._taskStore.overdue(scopes);
    return persistence.getOverdueTasks(this.db, scopes);
  }

  /** List AGENT-TRIGGERs (the WorkerLoop-fired rows across every source·effect). */
  getTriggers(opts?: {
    scopeType?: string | undefined;
    scopeId?: string | undefined;
    status?: string | undefined;
    taskType?: string | undefined;
    paused?: boolean | undefined;
    limit?: number | undefined;
  }): TriggerRecord[] {
    return this._triggerStore?.listFiltered(opts) ?? [];
  }

  /** Triggers due for execution (next_run_at <= now, not terminal). Fired by
   *  the WorkerLoop. */
  getDueTriggers(): TriggerRecord[] {
    return this._triggerStore?.getDue() ?? [];
  }

  /** Every plan of a workflow that may still run, switched off ones included (`getPlansOfWorkflow`). */
  getPlansOfWorkflow(workflowId: string): TriggerRecord[] {
    return this._triggerStore?.getPlansOfWorkflow(workflowId) ?? [];
  }

  /** Triggers that actively reference a saved workflow (Slice C destructive-edit
   *  guard): enabled + not-completed rows whose `pipeline_id` matches. */
  getTriggersByPipelineId(pipelineId: string): TriggerRecord[] {
    return this._triggerStore?.getByWorkflowId(pipelineId) ?? [];
  }

  updateTriggerRunResult(id: string, update: {
    lastRunAt: string;
    lastRunResult: string;
    lastRunStatus: string;
    /** The cause of a failed run (`RunCause`, as JSON), or null: written on every run end. */
    lastRunCause: string | null;
    lastRunMemberNotes?: readonly string[] | undefined;
    /** The run's refused steps as its result holds them (`RunRefusedLines`); none clears them. */
    lastRunRefused?: RunRefusedLines | undefined;
    /** Whose workflow the run ran, the owner's included (`RecordedRunOf`); none: it ran none. */
    lastRunOf?: RecordedRunOf | undefined;
    /** The `pipeline_runs` id of a workflow trigger's run; none clears it. */
    lastRunId?: string | undefined;
    /** The `runs` id of an agent or watch trigger's model run; none clears it. */
    lastAgentRunId?: string | undefined;
    // `undefined` leaves next_run_at unchanged; `null` clears it.
    // Clearing is required after a one-shot trigger reaches a terminal
    // state, otherwise getDueTriggers would re-select it forever.
    nextRunAt?: string | null | undefined;
    retryCount?: number | undefined;
  }): void {
    this._requireTriggerStore().updateRunResult(id, update);
  }

  /** Update the watch_config JSON for a watch trigger. */
  updateTriggerWatchConfig(id: string, watchConfig: string, read?: string | null): void {
    this._requireTriggerStore().updateWatchConfig(id, watchConfig, read);
  }

  /**
   * Delete a single run and all associated data (tool calls, spawns).
   * Returns true if a run was deleted.
   */
  deleteRun(id: string): boolean {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM run_tool_calls WHERE run_id = ?').run(id);
      this.db.prepare('DELETE FROM run_spawns WHERE parent_run_id = ? OR child_run_id = ?').run(id, id);
      // pipeline_step_results uses pipeline_run_id (references pipeline_runs, not runs directly)
      const pipelineRunIds = this.db.prepare(
        'SELECT id FROM pipeline_runs WHERE parent_run_id = ?',
      ).all(id) as Array<{ id: number }>;
      for (const pr of pipelineRunIds) {
        this.db.prepare('DELETE FROM pipeline_step_results WHERE pipeline_run_id = ?').run(pr.id);
        // Which artifact versions that run saved goes with the run.
        this.db.prepare('DELETE FROM artifact_run_refs WHERE run_id = ?').run(pr.id);
      }
      this.db.prepare('DELETE FROM pipeline_runs WHERE parent_run_id = ?').run(id);
      // Extended debug capture: wire snapshots are keyed by run_id, so retention
      // rides run deletion (the PRD §5 rolling window). No-op when capture is off.
      this.db.prepare('DELETE FROM wire_snapshots WHERE run_id = ?').run(id);
      const result = this.db.prepare('DELETE FROM runs WHERE id = ?').run(id);
      return result.changes > 0;
    });
    return tx();
  }

  /**
   * Delete all runs for a given context ID. Returns count of runs deleted.
   */
  deleteRunsByContext(contextId: string): number {
    const rows = this.db.prepare('SELECT id FROM runs WHERE context_id = ?').all(contextId) as Array<{ id: string }>;
    for (const row of rows) {
      this.deleteRun(row.id);
    }
    return rows.length;
  }

  /**
   * Delete all runs for a given tenant ID. Returns count of runs deleted.
   */
  deleteRunsByTenant(tenantId: string): number {
    const rows = this.db.prepare('SELECT id FROM runs WHERE tenant_id = ?').all(tenantId) as Array<{ id: string }>;
    for (const row of rows) {
      this.deleteRun(row.id);
    }
    return rows.length;
  }

  /**
   * Delete the wire_snapshots captured for a thread's runs — WITHOUT touching the
   * runs themselves (they are the cost ledger and must survive thread deletion).
   * A thread's runs are its `session_id` rows (session id == thread id), and
   * wire_snapshots are keyed by run_id, so this scopes by that run set. Called when
   * a thread is deleted via the HTTP route so captured snapshots don't linger on
   * disk after their thread is gone. Returns the number of snapshot rows removed.
   */
  deleteWireSnapshotsForThread(threadId: string): number {
    const runIds = this.db.prepare('SELECT id FROM runs WHERE session_id = ?').all(threadId) as Array<{ id: string }>;
    if (runIds.length === 0) return 0;
    const del = this.db.prepare('DELETE FROM wire_snapshots WHERE run_id = ?');
    const tx = this.db.transaction(() => {
      let removed = 0;
      for (const { id } of runIds) removed += del.run(id).changes;
      return removed;
    });
    return tx();
  }

  /**
   * Drop the free pages and empty the WAL; see `scrubFreedPages` in
   * `sqlite-constants.ts`. Called `vacuum()` until its name was measured against its
   * body: it only checkpointed the WAL and never ran a `VACUUM`. It does now, because
   * `secure_delete` alone does not reach pages freed before it was turned on. Throws
   * when another connection blocks the checkpoint.
   */
  scrubFreedPages(): void {
    scrubFreedPages(this.db);
  }

  /**
   * Delete all run data, then drop the free pages and empty the WAL.
   * Used for clean-slate release upgrades (e.g. to eliminate mixed-mode encryption).
   * This is destructive and cannot be undone.
   */
  resetDatabase(): void {
    const tables = [
      'run_tool_calls', 'run_spawns', 'prompt_snapshots',
      'pre_approval_sets', 'pre_approval_events', 'pipeline_runs', 'pipeline_step_results',
      'advisor_suggestions', 'tasks', 'security_events', 'processes', 'wire_snapshots', 'runs',
      // A claim left behind by a wipe that took `pipeline_runs` with it has `started_at`
      // set and no run row, which the route reads as "it may still be running" — a
      // sentence that is false about a run the reset destroyed. This list is the
      // hand-maintained kind every new table has to remember to join, and v55 did not.
      'workflow_run_claims',
    ];
    // ⚠ `memory_embeddings` is NOT in that list, and removing it is a pre-existing repair
    // this change had to make to mean anything: v19 drops that table ("replaced by
    // Knowledge Graph"), so it has not existed on any database since. It stood at position
    // four, and `DELETE FROM` a missing table throws — so this method threw before reaching
    // anything after it, on every real `history.db` (measured: 14 of the 15 names existed).
    // Adding a 15th entry to a list that never gets that far would have been a line that
    // cannot run, so the dead entry goes. No production caller invokes this, which is why
    // the method could stay broken unnoticed since v19.
    this.db.pragma('foreign_keys = OFF');
    for (const table of tables) {
      this.db.prepare(`DELETE FROM "${table}"`).run();
    }
    this.db.pragma('foreign_keys = ON');
    this.scrubFreedPages();
  }

  /**
   * Re-encrypt all encrypted columns with a new vault key.
   * Decrypts with the current key, then re-encrypts with a key derived from newVaultKey.
   * Returns the number of re-encrypted rows.
   */
  reEncryptAll(newVaultKey: string): number {
    if (!this._encKey) {
      throw new Error('Cannot re-encrypt: no current encryption key configured');
    }
    const newEncKey = Buffer.from(hkdfSync('sha256', newVaultKey, 'lynox-history', HISTORY_HKDF_INFO, CRYPTO_KEY_LENGTH));

    const encWithKey = (text: string, key: Buffer): string => {
      if (!text) return text;
      const iv = randomBytes(CRYPTO_IV_LENGTH);
      const cipher = createCipheriv(CRYPTO_ALGORITHM, key, iv, { authTagLength: CRYPTO_TAG_LENGTH });
      const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return ENCRYPTED_PREFIX + Buffer.concat([iv, tag, encrypted]).toString('base64');
    };

    let count = 0;

    // Re-encrypt runs (task_text, response_text)
    const encPrefix = `${ENCRYPTED_PREFIX}%`;
    const runs = this.db.prepare(
      `SELECT id, task_text, response_text FROM runs WHERE task_text LIKE ? OR response_text LIKE ?`,
    ).all(encPrefix, encPrefix) as Array<{ id: string; task_text: string; response_text: string }>;

    const updateRun = this.db.prepare('UPDATE runs SET task_text = ?, response_text = ? WHERE id = ?');
    for (const row of runs) {
      const taskText = this._dec(row.task_text);
      const responseText = this._dec(row.response_text);
      updateRun.run(
        taskText ? encWithKey(taskText, newEncKey) : row.task_text,
        responseText ? encWithKey(responseText, newEncKey) : row.response_text,
        row.id,
      );
      count++;
    }

    // Re-encrypt tool calls (input_json, output_json)
    const calls = this.db.prepare(
      `SELECT id, input_json, output_json FROM run_tool_calls WHERE input_json LIKE ? OR output_json LIKE ?`,
    ).all(encPrefix, encPrefix) as Array<{ id: string; input_json: string; output_json: string }>;

    const updateCall = this.db.prepare('UPDATE run_tool_calls SET input_json = ?, output_json = ? WHERE id = ?');
    for (const row of calls) {
      const inputJson = this._dec(row.input_json);
      const outputJson = this._dec(row.output_json);
      updateCall.run(
        inputJson ? encWithKey(inputJson, newEncKey) : row.input_json,
        outputJson ? encWithKey(outputJson, newEncKey) : row.output_json,
        row.id,
      );
      count++;
    }

    // Re-encrypt wire snapshots (user_message) — the redacted-but-personal assembled
    // request. Keyed by (run_id, turn_index); only present when debug_wire_capture ran.
    const wireRows = this.db.prepare(
      `SELECT run_id, turn_index, user_message FROM wire_snapshots WHERE user_message LIKE ?`,
    ).all(encPrefix) as Array<{ run_id: string; turn_index: number; user_message: string }>;

    const updateWire = this.db.prepare('UPDATE wire_snapshots SET user_message = ? WHERE run_id = ? AND turn_index = ?');
    for (const row of wireRows) {
      const userMessage = this._dec(row.user_message);
      updateWire.run(
        userMessage ? encWithKey(userMessage, newEncKey) : row.user_message,
        row.run_id,
        row.turn_index,
      );
      count++;
    }

    return count;
  }

  /** Expose database instance for shared-connection modules (e.g. ThreadStore). */
  getDb(): Database.Database {
    return this.db;
  }

  /**
   * GDPR Art. 17: empty every table of this file, except the two that hold no user
   * data and that the engine needs to read back (`HISTORY_KEPT_ON_ERASURE`).
   *
   * The table set comes from `sqlite_master`, the same way `EngineDb.deleteAllData`
   * does it, and not from a list. The list was the defect: the erasure used to clear
   * `threads` and `thread_messages` here plus the legacy verb definitions, and left the
   * run spine — the user's prompt and the model's answer per turn (`runs`), every
   * tool argument (`run_tool_calls`), the typed answer to an `ask_user`
   * (`pending_prompts`), the last user message per turn (`wire_snapshots`). A
   * hand-maintained list has to be remembered by every table a later change adds;
   * `resetDatabase` above is the demonstration, broken since v19 by one stale name.
   * Here a new table is erased unless someone decides otherwise, in the one place the
   * exception lives.
   *
   * ⚠ This takes every COUNTER that is computed from this file with it, deliberately:
   * `runs` is what the daily and monthly spend limits count from, and
   * `run_tool_calls` (joined to `runs` through `getToolCallCountSince`) is what the
   * hourly and daily caps of `http_request` and of the mail-send tools count from —
   * all of them restart at zero. The security trail (`security_events`) is erased as
   * well. That is acceptable only because the one caller, `DELETE /api/data`, refuses
   * on every instance with any non-empty billing tier (e.g. hosted, managed) — a
   * tenant who could call it would erase the month's counter and with it the budget.
   * The refusal relies on the control plane setting that env, and is pinned in
   * `erasure-covers-export.test.ts`. (The mail dedup window is in-memory and is not
   * touched.)
   *
   * The `global` scope is put back after the wipe, with the statement the migration
   * seeds it with: it is not user data, and `scopes.parent_id` references it.
   */
  deleteAllData(): void {
    const tables = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    this.db.transaction(() => {
      this.db.pragma('defer_foreign_keys = ON');
      for (const { name } of tables) {
        if (HISTORY_KEPT_ON_ERASURE.has(name)) continue;
        // A `sqlite_master` identifier, never user input; quoted anyway.
        this.db.prepare(`DELETE FROM "${name}"`).run();
      }
      this.db.prepare("INSERT OR IGNORE INTO scopes (id, type, name) VALUES ('global', 'global', 'Global')").run();
    })();
    // The wipe took the secret of the author digests with the runs. A key kept from before it
    // would sign the next turns under a secret no table holds any more, and the secret made at
    // the next start would not find them again by their key: a finished turn would run twice.
    this._chatTurnAuthorKey = null;
  }

  close(): void {
    this.db.close();
  }

  insertProcess(record: import('../types/index.js').ProcessRecord): void {
    persistence.insertProcess(this.db, record);
  }

  getProcess(id: string): import('../types/index.js').ProcessRecord | undefined {
    return persistence.getProcess(this.db, id);
  }

  listProcesses(limit = 20): import('../types/index.js').ProcessRecord[] {
    return persistence.listProcesses(this.db, limit);
  }

  updateProcessPromotion(id: string, pipelineId: string): void {
    persistence.updateProcessPromotion(this.db, id, pipelineId);
  }

  deleteProcess(id: string): boolean {
    return persistence.deleteProcess(this.db, id);
  }
}
