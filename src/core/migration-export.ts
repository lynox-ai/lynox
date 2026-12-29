/**
 * Migration exporter — packages local lynox data for zero-knowledge transfer
 * to a managed instance.
 *
 * Collects:
 *  - Secrets (decrypted from local vault, re-encrypted in transit)
 *  - SQLite databases (crash-safe VACUUM INTO copies)
 *  - Artifacts (index + content files)
 *  - Memory (the flat-file `memory/<scope>/<namespace>.txt` tree)
 *  - Config (sanitized — no secrets, no provider credentials)
 *
 * All data is encrypted per-chunk with AES-256-GCM using an ECDH-derived key.
 * The control plane never sees any plaintext.
 *
 * The memory tree is the PRIMARY store the `memory_*` tools read and write
 * (`Memory` in memory.ts, reached via `agent.memory`); the agent-memory DB is a
 * mirror populated through `channels.memoryStore`. Omitting it — as this
 * exporter did until now, while backup.ts:COPY_DIRS always carried it — left a
 * migrated tenant with an agent that still recalls facts ambiently but reports
 * an empty `memory_recall`/`memory_list`.
 */

import { existsSync, readFileSync, unlinkSync, readdirSync, statSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { snapshotSqlite } from './sqlite-snapshot.js';
import { MigrationStop } from './migration-stop.js';
import { classifyFlatFiles, type FlatFileClass, type FlatFileReason } from './api-store.js';
import { getLynoxDir } from './config.js';
import { SecretVault } from './secret-vault.js';
import Database from 'better-sqlite3';
import { GOOGLE_OAUTH_TOKENS_KEY } from '../integrations/google/vault-keys.js';
import { readGoogleMailboxRemoved } from '../integrations/mail/state.js';
import { parsePortableMemoryKey } from './memory-file.js';
import { isMergeLedgerFileName } from './subject-merge-runner.js';
import { MIGRATE_SQLITE_DBS, GENERIC_PORTABLE_DIRS, isPortableDirEntryName, MAX_PORTABLE_DIR_BYTES, MAX_PORTABLE_DIR_ENTRIES } from './data-dir-inventory.js';
import { leaseWorkspaceFor } from './workspace-access.js';
import { copyOut } from './workspace-fd.js';
import { shellIsolation, type ShellIsolation } from './shell-isolation.js';
import { OMITTED_SIDECAR } from './sidecar-refusals.js';
import { stampedArtifactsDir } from './stamped-paths.js';
import { stripStampedFromCopy, type StampedCopyStore, type StampedLeftOut } from './stamped-copy.js';
import { containedLeftOutAny, ledgersInMap, NO_CONTAINED_LEFT_OUT, stripContainedFromCopies, type ContainedCopies, type ContainedLeftOut } from './contained-copy.js';
import type { SecretScope } from '../types/index.js';
import { deriveEngineEncKey } from './engine-db.js';
import { deriveHistoryEncKey } from './run-history.js';
import { isPlainStore, type PlainStore } from './migration-rekey.js';
import { MIGRATION_MEMORY, ownMemoryLimitMb, type MigrationCeiling } from './migration-ceiling.js';
import {
  choosePlainPaths, plainFormRefusal, rewriteLedgersForPlain, rewriteStoreForPlain,
  type PathReason, type PlainLedgers, type PlainSourceResult,
} from './migration-plain-source.js';
import {
  encryptChunk,
  computeManifestHash,
  sha256,
  MAX_CHUNK_BYTES,
  MIGRATION_MAX_CHUNKS,
  MIGRATION_MAX_TOTAL_BYTES,
  type MigrationManifest,
  type MigrationChunkMeta,
  type EncryptedChunk,
} from './migration-crypto.js';

// ── Types ──

export interface ExportedSecret {
  name: string;
  value: string;
  scope: SecretScope;
  ttlMs: number;
  createdAt?: string | undefined;
  updatedAt?: string | undefined;
  /**
   * On the Google token only: whether the owner removed the Google mailbox on the source. The mail
   * state is not migrated, so the mark travels with the token it belongs to; the import sets the
   * target's mark to it. Absent in a bundle from an older source.
   */
  googleMailboxRemoved?: boolean | undefined;
}

export interface ExportProgress {
  phase: 'collecting' | 'encrypting' | 'done';
  currentChunk: number;
  totalChunks: number;
  currentName: string;
}

export type ProgressCallback = (progress: ExportProgress) => void;

export interface ExportResult {
  manifest: MigrationManifest;
  chunks: EncryptedChunk[];
  /**
   * Workspace entries not in the export (`workspace/...`): links and special files (never
   * followed) and names that are not valid UTF-8. Absent when everything was carried.
   */
  skipped?: string[] | undefined;
  /**
   * Set when the workspace was left out because the engine runs in shell sidecar mode (PRD D7,
   * walker 2): its files are not in this export, and the rest is.
   */
  workspace?: typeof OMITTED_SIDECAR | undefined;
  /**
   * Set when stamped data, what a chat wrote after reading through a store connection, was left
   * out of the bundle's `datastore.db` (collections, `tables`) and `engine.db` (keyword cards,
   * `cards`); absent when there was none.
   */
  stampedLeftOut?: StampedLeftOut | undefined;
  /**
   * Set when what the contained sinks erase for a contained chat or bulk run was left out of the
   * bundle (`contained-copy.ts`), counts only; absent when there was none.
   */
  containedLeftOut?: ContainedLeftOut | undefined;
  /**
   * Set when the export was asked for the plaintext path: per store (engine.db, history.db) the
   * path it took, why a store took the raw path, and the values that decrypted or did not
   * (failed ones travel as they were and are named in the payload).
   */
  plain?: PlainExportReport | undefined;
}

export interface PlainExportReport {
  stores: Array<{ store: PlainStore; path: 'plain' | 'raw'; reason?: PathReason | undefined; decrypted: number; failed: number }>;
  /** The merge ledgers, when there are any: their path follows engine.db's. */
  ledgers?: { path: 'plain' | 'raw'; decrypted: number; failed: number } | undefined;
}

export interface ExportOptions {
  /**
   * The destination takes plaintext stores and published these numbers: the stores and the merge
   * ledgers are decrypted in memory, and each store takes the plaintext path where the numbers
   * say the destination can re-encrypt it (`choosePlainPaths`), else the raw path as today.
   * Absent: every store travels raw.
   */
  plain?: { ceiling: MigrationCeiling } | undefined;
  /**
   * The number of API profile files the owner was shown as not transferred and acknowledged. The
   * export counts them again itself and refuses when they differ, or when there are any and this is
   * absent. As the request carried it: anything but a
   * whole number stops the export.
   */
  apisNotCarriedAck?: unknown;
  /**
   * Records the acknowledgement on this instance (its audit trail), before anything is encrypted.
   * Called only when files are not transferred; a throw refuses the export. Required then: without
   * it an export that leaves files out refuses.
   */
  recordApisNotCarried?: ((count: number) => void) | undefined;
}

/** An API profile file the export does not transfer, and why; the name as `JSON.stringify` writes it. */
export interface ApiFileNotCarried { name: string; reason: FlatFileReason }

/** How many names a refusal lists; the count says how many there are. */
const NAMES_SHOWN = 20;

/** The names of files not transferred, quoted: the first {@link NAMES_SHOWN}; the UI words the rest from `more`. */
function namesShown(left: readonly ApiFileNotCarried[]): string {
  return left.slice(0, NAMES_SHOWN).map((f) => f.name).join(', ');
}

/** The names for the English message: those shown, then how many more. */
function namesText(left: readonly ApiFileNotCarried[]): string {
  const shown = namesShown(left);
  return left.length > NAMES_SHOWN ? `${shown} and ${String(left.length - NAMES_SHOWN)} more` : shown;
}

/** "1 file" / "n files". */
function filesText(n: number): string {
  return n === 1 ? '1 file' : `${String(n)} files`;
}

/** What engine.db says about the ids in the profile directory, read from the export's own snapshot. */
interface FlatLookup { live: Set<string>; removed: Set<string>; hasImportState: boolean }

/** The ids engine.db holds as live API connections and as removed ones, and whether it holds the import state. */
function readFlatLookup(path: string): FlatLookup {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const ids = (sql: string): Set<string> => new Set((db.prepare(sql).all() as Array<{ id: string }>).map((r) => r.id));
    return {
      live: ids("SELECT id FROM connections WHERE kind = 'api'"),
      removed: ids('SELECT id FROM api_removed_ids'),
      hasImportState: db.prepare('SELECT 1 FROM api_flat_import WHERE id = 1').get() !== undefined,
    };
  } finally {
    db.close();
  }
}

/** The merge ledgers' cap at the destination (`MAX_MEMORY_BUNDLE_BYTES` in the importer). */
const SWEEPS_CAP_BYTES = 64 * 1024 * 1024;

/** A database during one export: its raw chunks, and on the plaintext path its snapshot and plaintext form. */
interface StoreEntry {
  name: string;
  /** Its position in the collected chunks. */
  at: number;
  raw: PlaintextChunk[];
  /** A plaintext-path store's snapshot until `formPlain` has judged it; null otherwise. */
  image: Buffer | null;
  plain: PlainSourceResult | null;
  /** Set when `formPlain` did not build the plaintext form because of the store's size. */
  refused?: 'bounds' | 'memory' | 'source-memory' | undefined;
}

/** The merge ledgers during one export. */
interface SweepsEntry { at: number; raw: PlaintextChunk[]; plain: PlainLedgers | null }

interface PlaintextChunk {
  meta: MigrationChunkMeta;
  data: Buffer;
}

// ── Constants ──

// DERIVED from `data-dir-inventory.ts` — see the note there. Safe to list a DB before it
// has data: the export loop skips any that doesn't exist (existsSync guard below).
const SQLITE_DBS = MIGRATE_SQLITE_DBS;

/** Bytes as MiB with one decimal for a refusal a person reads, or as bytes where that would read equal to `other`. */
function size(bytes: number, other: number): string {
  const mib = (n: number) => (n / (1024 * 1024)).toFixed(1);
  return mib(bytes) === mib(other) ? `${String(bytes)} bytes` : `${mib(bytes)} MiB`;
}

/**
 * Split a payload into `MAX_CHUNK_BYTES`-bounded chunks. `encryptChunk` throws
 * above that ceiling, so every collector whose payload can grow past it must
 * route through here — a single oversized chunk aborts the whole migration.
 * A payload that fits keeps its bare `name`; a larger one becomes `name:partN`,
 * which the importer reassembles at `part0`.
 */
function splitIntoChunks(
  data: Buffer,
  type: MigrationChunkMeta['type'],
  name: string,
  copy: boolean = true,
): PlaintextChunk[] {
  if (data.length <= MAX_CHUNK_BYTES) {
    return [{
      meta: { seq: 0, type, name, originalSize: data.length, checksum: sha256(data) },
      data,
    }];
  }

  const parts: PlaintextChunk[] = [];
  let offset = 0;
  let partNum = 0;
  while (offset < data.length) {
    const end = Math.min(offset + MAX_CHUNK_BYTES, data.length);
    const part = data.subarray(offset, end);
    parts.push({
      meta: {
        seq: 0,
        type,
        name: `${name}:part${String(partNum)}`,
        originalSize: part.length,
        checksum: sha256(part),
      },
      // A copy detaches it from the source buffer; a view when the caller keeps that buffer only for these parts.
      data: copy ? Buffer.from(part) : part,
    });
    offset = end;
    partNum++;
  }
  return parts;
}

/** Config fields that are safe to migrate (no credentials, no paths). */
const SAFE_CONFIG_FIELDS = [
  'default_tier', 'thinking_mode', 'effort_level',
  'max_session_cost_usd', 'max_daily_cost_usd', 'max_monthly_cost_usd',
  'embedding_provider', 'memory_extraction', 'memory_half_life_days',
  'plugins',
] as const;

// ── Exporter ──

export class MigrationExporter {
  private readonly lynoxDir: string;
  private readonly vaultKey: string;

  /**
   * Overrides for the portable-directory caps. Production never sets them — they exist so a
   * test can REACH the boundary: the real ceilings are 20 000 entries and 64 MiB, and a test
   * that has to materialise either one is slow enough that it does not get written, which is
   * exactly how a cap ends up shipping untested.
   */
  private readonly portableDirLimits: { maxEntries: number; maxBytes: number } | undefined;
  /** Overrides for the migration's bounds, for the same reason: a test cannot build 500 MiB. */
  private readonly bounds: { maxChunks: number; maxTotalBytes: number };
  /** The sweeps chunk's cap at the destination; a test lowers it, as for the bounds. */
  private readonly sweepsCapBytes: number;
  /** Where the source reads its own memory limit and resident memory (MiB). */
  private readonly ownMemory: { limitMb: () => number; rssMb: () => number };
  /** Workspace entries the current export left out; reset per `export()`. */
  private skipped: string[] = [];
  /** Set by `collectWorkspace` when it left the workspace out; reset per `export()`. */
  private workspaceOmitted = false;
  /** What `snapshotToTemp` left out of stamped data; reset per `export()`. */
  private stampedLeftOut: StampedLeftOut = { tables: 0, cards: 0 };
  /** What the contained strip left out of the snapshots and ledgers; reset per `export()`. */
  private containedLeftOut: ContainedLeftOut = { ...NO_CONTAINED_LEFT_OUT };

  constructor(options?: {
    lynoxDir?: string | undefined;
    vaultKey?: string | undefined;
    portableDirLimits?: { maxEntries: number; maxBytes: number } | undefined;
    bounds?: { maxChunks: number; maxTotalBytes: number } | undefined;
    sweepsCapBytes?: number | undefined;
    /** This instance's memory limit and resident memory, MiB; a test sets them, production reads them. */
    ownMemory?: { limitMb: () => number; rssMb: () => number } | undefined;
  } | undefined) {
    this.ownMemory = options?.ownMemory ?? { limitMb: ownMemoryLimitMb, rssMb: () => process.memoryUsage().rss / (1024 * 1024) };
    this.portableDirLimits = options?.portableDirLimits;
    this.bounds = options?.bounds ?? { maxChunks: MIGRATION_MAX_CHUNKS, maxTotalBytes: MIGRATION_MAX_TOTAL_BYTES };
    this.sweepsCapBytes = options?.sweepsCapBytes ?? SWEEPS_CAP_BYTES;
    this.lynoxDir = options?.lynoxDir ?? getLynoxDir();
    const key = options?.vaultKey ?? process.env['LYNOX_VAULT_KEY'];
    if (!key) {
      throw new MigrationStop('vault_key_missing', 'Vault key required for migration export. Set LYNOX_VAULT_KEY or pass vaultKey option.');
    }
    this.vaultKey = key;
  }

  /**
   * Collect all local data and encrypt it for transfer.
   *
   * @param transferKey  - 32-byte AES-256 key from ECDH key agreement
   * @param onProgress   - Optional progress callback for UI updates
   * @returns Manifest + encrypted chunks ready for upload
   */
  export(transferKey: Buffer, onProgress?: ProgressCallback | undefined, options?: ExportOptions | undefined): ExportResult {
    // Phase 1: Collect plaintext chunks
    const plaintextChunks: PlaintextChunk[] = [];
    this.skipped = [];
    this.workspaceOmitted = false;
    this.stampedLeftOut = { tables: 0, cards: 0 };
    this.containedLeftOut = { ...NO_CONTAINED_LEFT_OUT };
    const plan = options?.plain;
    /**
     * Where each database's chunks go in `plaintextChunks`, and both forms of a plaintext-path store.
     * `image` is a plaintext-path store's snapshot, held until its plaintext form is built (or refused).
     */
    const databases: StoreEntry[] = [];
    /** The stores' snapshots on disk, in the order they were taken, until they are read. */
    const snapshots: Array<{ name: string; at: number; path: string }> = [];
    let sweeps: SweepsEntry | null = null;
    let ledgerFiles: Record<string, string> | null = null;

    // Every buffer collected below may hold plaintext (secrets, and the stores' plaintext forms);
    // a throw anywhere before the return zeroes all of them on the way out.
    try {
      onProgress?.({ phase: 'collecting', currentChunk: 0, totalChunks: 0, currentName: 'secrets' });

      // 1. Secrets — decrypt from local vault
      const secretsChunk = this.collectSecrets();
      if (secretsChunk) plaintextChunks.push(secretsChunk);

      // 2. SQLite databases — VACUUM INTO temp copies. On the plaintext path a store's plaintext form
      //    is built only after everything else is collected (step 6), when its size can be judged.
      //    The snapshots stay on disk until the contained strip has run over all of them (step 4b).
      for (const dbName of SQLITE_DBS) {
        onProgress?.({ phase: 'collecting', currentChunk: plaintextChunks.length, totalChunks: 0, currentName: dbName });
        const path = this.snapshotToTemp(dbName);
        if (path === null) continue;
        snapshots.push({ name: dbName, at: plaintextChunks.length, path });
      }

      // 3. Artifacts
      onProgress?.({ phase: 'collecting', currentChunk: plaintextChunks.length, totalChunks: 0, currentName: 'artifacts' });
      const artifacts = this.collectArtifacts();
      if (artifacts.chunk) plaintextChunks.push(artifacts.chunk);

      // 4. Memory — the flat-file store the memory_* tools actually read
      onProgress?.({ phase: 'collecting', currentChunk: plaintextChunks.length, totalChunks: 0, currentName: 'memory' });
      plaintextChunks.push(...this.collectMemory());

      onProgress?.({ phase: 'collecting', currentChunk: plaintextChunks.length, totalChunks: 0, currentName: 'sweeps' });
      ledgerFiles = this.readSweeps();

      // 4b. After the last store is copied, before any copy is read, judged or sent: what the
      //     contained sinks erase leaves the snapshots and the merge ledgers (`contained-copy.ts`).
      //     A throw stops the export; the snapshots go below.
      const tempOf = (name: string): string | null => snapshots.find((x) => x.name === name)?.path ?? null;
      const containedLeft = this.stripContainedCopies({
        engine: tempOf('engine.db'), history: tempOf('history.db'), agentMemory: tempOf('agent-memory.db'), datastore: tempOf('datastore.db'),
        sweeps: ledgerFiles === null ? null : ledgersInMap(ledgerFiles),
        // The reports the bundle carries, as the collector put them in: every other report's note goes.
        carriedReports: artifacts.ids,
      });
      this.containedLeftOut = containedLeft;
      if (ledgerFiles !== null && Object.keys(ledgerFiles).length === 0) ledgerFiles = null;

      // The snapshots, each read from the copy that travels and then removed.
      let lookup: FlatLookup | null = null;
      for (const snap of snapshots) {
        if (snap.name === 'engine.db') lookup = this.lookupIn(snap.path);
        const snapshot = this.readSnapshot(snap.name, snap.path);
        databases.push({ name: snap.name, at: snap.at, raw: splitIntoChunks(snapshot, 'sqlite_db', snap.name, false), image: plan && isPlainStore(snap.name) ? snapshot : null, plain: null });
      }

      // 2b. The API profile files: they do not travel (their profiles are rows of engine.db). Those
      //     no row and no removal of this snapshot names are counted and checked against the count
      //     the owner acknowledged; the count is recorded once nothing else can stop the export.
      const notCarried = this.judgeApis(this.notCarriedIn(lookup), options?.apisNotCarriedAck, databases.some((d) => d.name === 'engine.db'));

      if (ledgerFiles) {
        const raw = splitIntoChunks(Buffer.from(JSON.stringify({ files: ledgerFiles }), 'utf-8'), 'sweeps', 'sweeps');
        sweeps = { at: plaintextChunks.length, raw, plain: null };
      }

      for (const dirName of GENERIC_PORTABLE_DIRS) {
        onProgress?.({ phase: 'collecting', currentChunk: plaintextChunks.length, totalChunks: 0, currentName: dirName });
        plaintextChunks.push(...this.collectPortableDir(dirName));
      }

      // 5. Config (sanitized)
      const configChunk = this.collectConfig();
      if (configChunk) plaintextChunks.push(configChunk);

      // 6. The stores' plaintext forms, each only when its size allows it, then the databases and the
      //    merge ledgers, each in the form its path takes. The path is chosen only now, over every
      //    chunk: the destination judges the whole bundle.
      if (plan) this.formPlain(plaintextChunks, databases, sweeps, ledgerFiles, plan.ceiling);
      const report = plan ? this.placeDatabases(plaintextChunks, databases, sweeps, plan.ceiling) : this.placeRaw(plaintextChunks, databases, sweeps);

      // The count goes on the first part of engine.db in the form it travels, so the manifest hash covers it.
      if (notCarried > 0) {
        const first = plaintextChunks.find((c) => (c.meta.type === 'sqlite_db' || c.meta.type === 'sqlite_db_plain') && (c.meta.name === 'engine.db' || c.meta.name === 'engine.db:part0'));
        if (!first) throw this.noDatabase(notCarried);
        first.meta = { ...first.meta, apisNotCarried: { count: notCarried } };
      }

      // Assign sequence numbers
      const chunkMetas: MigrationChunkMeta[] = plaintextChunks.map((c, i) => ({
        ...c.meta,
        seq: i,
      }));

      // The destination refuses a manifest over either bound only after it arrives; check here,
      // before anything is encrypted or sent, and say which bound it is.
      const totalBytes = chunkMetas.reduce((sum, c) => sum + c.originalSize, 0);
      const over: string[] = [];
      if (chunkMetas.length > this.bounds.maxChunks) {
        over.push(`it needs ${String(chunkMetas.length)} chunks, and a migration carries at most ${String(this.bounds.maxChunks)} (each kind of data starts its own chunks of up to ${String(MAX_CHUNK_BYTES / (1024 * 1024))} MiB)`);
      }
      if (totalBytes > this.bounds.maxTotalBytes) {
        over.push(`it is ${size(totalBytes, this.bounds.maxTotalBytes)}, and a migration carries at most ${size(this.bounds.maxTotalBytes, totalBytes)}`);
      }
      if (over.length > 0) {
        for (const pc of plaintextChunks) pc.data.fill(0);
        throw new MigrationStop('data_too_large', `This instance's data does not fit one migration: ${over.join('; ')}. None of your data was sent, and the data on this instance is unchanged. A migration cannot move only part of it; write to support@lynox.ai with this message and we will look at it with you.`, {
          ...(chunkMetas.length > this.bounds.maxChunks ? { parts: chunkMetas.length, maxParts: this.bounds.maxChunks } : {}),
          ...(totalBytes > this.bounds.maxTotalBytes ? { bytes: totalBytes, maxBytes: this.bounds.maxTotalBytes } : {}),
        });
      }

      // Nothing above can stop the export any more: record the acknowledged count, before anything
      // is encrypted. A record that fails stops it.
      if (notCarried > 0) {
        try {
          this.recordApisNotCarried(notCarried, options);
        } catch (err: unknown) {
          for (const pc of plaintextChunks) pc.data.fill(0);
          throw err;
        }
      }

      // Build manifest (without hash first, then compute)
      let lynoxVersion = 'unknown';
      try {
        const pkgPath = join(this.lynoxDir, '..', 'package.json');
        if (existsSync(pkgPath)) {
          const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version?: string };
          if (pkg.version) lynoxVersion = pkg.version;
        }
      } catch { /* best effort */ }

      const manifestBase = {
        version: 1 as const,
        exportedAt: new Date().toISOString(),
        lynoxVersion,
        totalChunks: chunkMetas.length,
        chunks: chunkMetas,
      };

      const manifestHash = computeManifestHash(manifestBase);
      const manifest: MigrationManifest = { ...manifestBase, manifestHash };

      // Phase 2: Encrypt chunks and zeroize plaintext immediately after
      const encryptedChunks: EncryptedChunk[] = [];
      for (let i = 0; i < plaintextChunks.length; i++) {
        const pc = plaintextChunks[i]!;
        onProgress?.({
          phase: 'encrypting',
          currentChunk: i,
          totalChunks: plaintextChunks.length,
          currentName: pc.meta.name,
        });

        encryptedChunks.push(encryptChunk(pc.data, transferKey, i, manifestHash));

        // Zeroize plaintext immediately after encryption — especially critical for secrets
        pc.data.fill(0);
      }

      onProgress?.({ phase: 'done', currentChunk: plaintextChunks.length, totalChunks: plaintextChunks.length, currentName: '' });

      return {
        manifest, chunks: encryptedChunks,
        ...(this.skipped.length > 0 ? { skipped: [...this.skipped] } : {}),
        ...(this.workspaceOmitted ? { workspace: OMITTED_SIDECAR } : {}),
        ...(this.stampedLeftOut.tables + this.stampedLeftOut.cards > 0 ? { stampedLeftOut: { ...this.stampedLeftOut } } : {}),
        ...(containedLeftOutAny(this.containedLeftOut) ? { containedLeftOut: { ...this.containedLeftOut } } : {}),
        ...(report ? { plain: report } : {}),
      };
    } catch (err: unknown) {
      for (const pc of plaintextChunks) pc.data.fill(0);
      for (const d of databases) {
        for (const c of d.raw) c.data.fill(0);
        d.plain?.payload.fill(0);
      }
      if (sweeps) {
        for (const c of sweeps.raw) c.data.fill(0);
        sweeps.plain?.payload.fill(0);
      }
      throw err;
    } finally {
      for (const snap of snapshots) this.removeSnapshot(snap.path);
    }
  }

  /**
   * Build each plaintext-path store's plaintext form, but only for a store whose raw size passes
   * `plainFormRefusal` against everything else collected: the rewrite holds several copies of the
   * store, so one that could never travel in plaintext is not rewritten. Then the merge ledgers'
   * plaintext form, when engine.db has one.
   */
  private formPlain(
    chunks: PlaintextChunk[],
    databases: StoreEntry[],
    sweeps: SweepsEntry | null,
    ledgerFiles: Record<string, string> | null,
    ceiling: MigrationCeiling,
  ): void {
    const bytes = (cs: PlaintextChunk[]): number => cs.reduce((n, c) => n + c.data.length, 0);
    const restBytes = bytes(chunks) + (sweeps ? bytes(sweeps.raw) : 0);
    // This instance's memory is read before the first rewrite: a store judged later is judged
    // together with the stores already let through, whose forms are then in memory. It is read
    // again for each later store, so growth the line does not foresee is not missed either.
    const limitMb = this.ownMemory.limitMb();
    const rssMb = this.ownMemory.rssMb();
    let formedBytes = 0;
    for (const d of databases) {
      const image = d.image;
      if (!image || !isPlainStore(d.name)) continue;
      d.image = null;
      const othersBytes = restBytes + databases.reduce((n, o) => n + (o === d ? 0 : bytes(o.raw)), 0);
      const refused = plainFormRefusal({
        ceiling, rawBytes: image.length, othersBytes, restBytes, maxTotalBytes: this.bounds.maxTotalBytes,
        source: { limitMb, rssMb, rssNowMb: formedBytes === 0 ? rssMb : this.ownMemory.rssMb(), baseMb: MIGRATION_MEMORY.kSourceBaseMb, k: MIGRATION_MEMORY.kSource, formedBytes },
      });
      if (refused) d.refused = refused;
      else {
        // Counted even when the rewrite then fails: its copies were held all the same.
        formedBytes += image.length;
        d.plain = this.plainForm(image, d.name);
      }
    }
    // The ledgers' plaintext form only when engine.db has one and their raw form is within the
    // sweeps cap: above it the choice sends engine.db raw anyway, so the form is not built.
    if (sweeps && ledgerFiles && bytes(sweeps.raw) <= this.sweepsCapBytes && databases.some((d) => d.name === 'engine.db' && d.plain)) sweeps.plain = this.plainLedgers(ledgerFiles);
  }

  /** A store's plaintext form, or null when its rewrite fails (it then travels raw). */
  private plainForm(snapshot: Buffer, store: PlainStore): PlainSourceResult | null {
    const key = store === 'engine.db' ? deriveEngineEncKey(this.vaultKey) : deriveHistoryEncKey(this.vaultKey);
    try {
      return rewriteStoreForPlain(snapshot, store, { key });
    } catch {
      return null;
    } finally {
      key.fill(0);
    }
  }

  /** The merge ledgers' plaintext form, or null when they have to travel raw. */
  private plainLedgers(files: Record<string, string>): PlainLedgers | null {
    const key = deriveEngineEncKey(this.vaultKey);
    try {
      return rewriteLedgersForPlain(structuredClone(files), key);
    } finally {
      key.fill(0);
    }
  }

  /**
   * Insert chunks at the positions their collectors had. `placed` comes in collection order, so its
   * positions never decrease; inserting from the last entry back keeps that order, also for
   * several entries at one position (the databases all sit after the secrets).
   */
  private insertAt(chunks: PlaintextChunk[], placed: Array<{ at: number; chunks: PlaintextChunk[] }>): void {
    for (let i = placed.length - 1; i >= 0; i--) chunks.splice(placed[i]!.at, 0, ...placed[i]!.chunks);
  }

  /** Every database and the ledgers raw, as today. */
  private placeRaw(
    chunks: PlaintextChunk[],
    databases: Array<{ at: number; raw: PlaintextChunk[] }>,
    sweeps: { at: number; raw: PlaintextChunk[] } | null,
  ): undefined {
    this.insertAt(chunks, [...databases.map((d) => ({ at: d.at, chunks: d.raw })), ...(sweeps ? [{ at: sweeps.at, chunks: sweeps.raw }] : [])]);
    return undefined;
  }

  /**
   * The plaintext path: choose per store over the whole bundle, then place each store and the
   * ledgers in the chosen form and zero the form that does not travel.
   */
  private placeDatabases(
    chunks: PlaintextChunk[],
    databases: StoreEntry[],
    sweeps: SweepsEntry | null,
    ceiling: MigrationCeiling,
  ): PlainExportReport {
    const bytes = (cs: PlaintextChunk[]): number => cs.reduce((n, c) => n + c.data.length, 0);
    const parts = (n: number): number => Math.max(1, Math.ceil(n / MAX_CHUNK_BYTES));
    const stores = databases.filter((d): d is typeof d & { name: PlainStore } => isPlainStore(d.name));
    let paths = choosePlainPaths({
      ceiling,
      stores: stores.map((d) => ({ store: d.name, plainBytes: d.plain ? d.plain.payload.length : null, rawBytes: bytes(d.raw), refused: d.refused })),
      otherBytes: bytes(chunks),
      otherDatabaseBytes: databases.filter((d) => !isPlainStore(d.name)).reduce((n, d) => n + bytes(d.raw), 0),
      sweeps: sweeps ? { rawBytes: bytes(sweeps.raw), plainBytes: sweeps.plain ? sweeps.plain.payload.length : null } : null,
      sweepsCapBytes: this.sweepsCapBytes,
    });
    const plainStore = (d: { name: string; plain: PlainSourceResult | null }): boolean => isPlainStore(d.name) && paths.get(d.name)?.path === 'plain' && d.plain !== null;
    const plainLedgers = (): boolean => sweeps !== null && sweeps.plain !== null && paths.get('engine.db')?.path === 'plain';

    // The source's own bounds (`this.bounds`) are judged over what travels. A plaintext form is a
    // little larger than the raw one (the header) and can need one chunk more; where that alone
    // would make the export refuse, every store goes raw instead, as today.
    const size = (form: 'chosen' | 'raw'): { count: number; total: number } => {
      let count = chunks.length;
      let total = bytes(chunks);
      for (const d of databases) {
        const n = form === 'chosen' && plainStore(d) ? d.plain!.payload.length : bytes(d.raw);
        count += form === 'chosen' && plainStore(d) ? parts(n) : d.raw.length;
        total += n;
      }
      if (sweeps) {
        const n = form === 'chosen' && plainLedgers() ? sweeps.plain!.payload.length : bytes(sweeps.raw);
        count += form === 'chosen' && plainLedgers() ? parts(n) : sweeps.raw.length;
        total += n;
      }
      return { count, total };
    };
    const over = (x: { count: number; total: number }): boolean => x.count > this.bounds.maxChunks || x.total > this.bounds.maxTotalBytes;
    if (over(size('chosen')) && !over(size('raw'))) {
      paths = new Map([...paths].map(([store, p]) => [store, p.path === 'plain' ? { path: 'raw' as const, reason: 'bounds' as const } : p]));
    }

    const placed: Array<{ at: number; chunks: PlaintextChunk[] }> = [];
    const report: PlainExportReport = { stores: [] };
    for (const d of databases) {
      const choice = isPlainStore(d.name) ? paths.get(d.name) : undefined;
      if (plainStore(d)) {
        const payload = d.plain!.payload;
        const travel = splitIntoChunks(payload, 'sqlite_db_plain', d.name);
        travel[0]!.meta.columns = d.plain!.columns;
        // Split into copies: the whole payload does not travel and is zeroed now.
        if (travel.length > 1) payload.fill(0);
        placed.push({ at: d.at, chunks: travel });
        for (const c of d.raw) c.data.fill(0);
      } else {
        placed.push({ at: d.at, chunks: d.raw });
        d.plain?.payload.fill(0);
      }
      if (choice) report.stores.push({ store: d.name as PlainStore, path: choice.path, ...(choice.reason ? { reason: choice.reason } : {}), decrypted: d.plain?.counts.decrypted ?? 0, failed: d.plain?.counts.failed ?? 0 });
    }
    if (sweeps) {
      const plain = plainLedgers() ? sweeps.plain : null;
      if (plain) {
        const travel = splitIntoChunks(plain.payload, 'sweeps', 'sweeps');
        travel[0]!.meta.ledgerForm = 'plain';
        travel[0]!.meta.ledgerRawBytes = plain.rawBytes;
        if (travel.length > 1) plain.payload.fill(0);
        placed.push({ at: sweeps.at, chunks: travel });
        for (const c of sweeps.raw) c.data.fill(0);
      } else {
        placed.push({ at: sweeps.at, chunks: sweeps.raw });
        sweeps.plain?.payload.fill(0);
      }
      report.ledgers = { path: plain ? 'plain' : 'raw', decrypted: sweeps.plain?.counts.decrypted ?? 0, failed: sweeps.plain?.counts.failed ?? 0 };
    }
    this.insertAt(chunks, placed);
    return report;
  }

  /**
   * Get a summary of what will be exported (without actually exporting).
   * Useful for the wizard UI to show the user what data will be migrated.
   */
  preview(): { secrets: number; databases: string[]; artifacts: number; memoryFiles: number; hasConfig: boolean; apisNotCarried: ApiFileNotCarried[] | null } {
    let secrets = 0;
    try {
      const vault = new SecretVault({ path: join(this.lynoxDir, 'vault.db'), masterKey: this.vaultKey });
      secrets = vault.size;
      vault.close();
    } catch { /* vault may not exist */ }

    const databases: string[] = [];
    for (const dbName of SQLITE_DBS) {
      if (existsSync(join(this.lynoxDir, dbName))) {
        databases.push(dbName);
      }
    }

    let artifacts = 0;
    try {
      const indexPath = join(this.lynoxDir, 'artifacts', 'index.json');
      if (existsSync(indexPath)) {
        const index = JSON.parse(readFileSync(indexPath, 'utf-8')) as unknown[];
        artifacts = index.length;
      }
    } catch { /* ok */ }

    let memoryFiles = 0;
    try {
      const memoryDir = join(this.lynoxDir, 'memory');
      if (existsSync(memoryDir)) {
        for (const scopeDir of readdirSync(memoryDir)) {
          const scopePath = join(memoryDir, scopeDir);
          if (!statSync(scopePath).isDirectory()) continue;
          for (const fileName of readdirSync(scopePath)) {
            if (parsePortableMemoryKey(`${scopeDir}/${fileName}`)) memoryFiles++;
          }
        }
      }
    } catch { /* ok */ }

    const hasConfig = existsSync(join(this.lynoxDir, 'config.json'));

    // For display only: `export()` counts again against its own snapshot. `null`: the folder cannot be listed.
    let lookup: FlatLookup | null = null;
    const engineDb = join(this.lynoxDir, 'engine.db');
    if (existsSync(engineDb)) {
      try { lookup = readFlatLookup(engineDb); } catch { lookup = null; }
    }
    const apisNotCarried = this.notCarriedIn(lookup);

    return { secrets, databases, artifacts, memoryFiles, hasConfig, apisNotCarried };
  }

  /** The lookup from a snapshot of engine.db; one it cannot read judges every file as unknown. */
  private lookupIn(path: string): FlatLookup | null {
    try { return readFlatLookup(path); } catch { return null; }
  }

  /** The API profile files that are not transferred, against `lookup`; `null` when the folder cannot be listed. */
  private notCarriedIn(lookup: FlatLookup | null): ApiFileNotCarried[] | null {
    const classes = classifyFlatFiles(
      join(this.lynoxDir, 'apis'),
      (id) => lookup?.live.has(id) ?? false,
      (id) => lookup?.removed.has(id) ?? false,
      lookup?.hasImportState ?? false,
    );
    if (classes === null) return null;
    return classes
      .filter((c): c is Extract<FlatFileClass, { kind: 'left' }> => c.kind === 'left')
      .map((c) => ({ name: JSON.stringify(c.name), reason: c.reason }));
  }

  /**
   * The same judgement as `export()` makes, against engine.db as it is now, before anything is set
   * up with the target: refused when the folder cannot be listed, when files are left out and the
   * acknowledged count is absent or differs, and when there is no engine.db to record it in.
   * Nothing is recorded; `export()` judges again against its own snapshot.
   */
  checkApisNotCarried(ack: unknown): void {
    const engineDb = join(this.lynoxDir, 'engine.db');
    let lookup: FlatLookup | null = null;
    if (existsSync(engineDb)) lookup = this.lookupIn(engineDb);
    this.judgeApis(this.notCarriedIn(lookup), ack, existsSync(engineDb));
  }

  /** Record on this instance that the owner acknowledged `n` files not transferred; a record that fails stops the export. */
  private recordApisNotCarried(n: number, options: ExportOptions | undefined): void {
    const unrecorded = (): MigrationStop => new MigrationStop('export_failed', `The export stopped: lynox could not record on this instance that ${filesText(n)} ${n === 1 ? 'is' : 'are'} not transferred. Nothing was transferred.`);
    if (!options?.recordApisNotCarried) throw unrecorded();
    try {
      options.recordApisNotCarried(n);
    } catch {
      throw unrecorded();
    }
  }

  /**
   * Refused when the folder cannot be listed (`left` null), when the acknowledgement is not a whole
   * number, when files are left out and no count was acknowledged, when the acknowledged count
   * differs, and when there is no engine.db to record the count in. The count.
   *
   * With nothing left out, an acknowledged count is not compared: nothing is left behind that it
   * could misstate, and the wizard sends it only while its preview lists files.
   */
  private judgeApis(left: ApiFileNotCarried[] | null, ack: unknown, hasEngineDb: boolean): number {
    if (ack !== undefined && (typeof ack !== 'number' || !Number.isSafeInteger(ack) || ack < 0)) {
      throw new MigrationStop('apis_changed', 'The export stopped: the confirmed number of files from the API connections folder is not a whole number. Look at them in the preview and confirm again.');
    }
    if (left === null) {
      throw new MigrationStop('apis_unlisted', 'The export stopped: the API connections folder cannot be read in full, so lynox cannot say what is transferred. Check the folder\'s permissions and that it holds no more than 1000 files and 16 MiB in all, then start the export again.');
    }
    const n = left.length;
    if (n === 0) return 0;
    if (ack === undefined) {
      throw new MigrationStop('apis_not_carried', `The export stopped: ${filesText(n)} from the API connections folder ${n === 1 ? 'is' : 'are'} not transferred. Confirm the number in the preview, then start the export again.`, { count: n });
    }
    if (ack !== n) {
      throw new MigrationStop('apis_changed', `The export stopped: the files in the API connections folder changed since the preview. ${n === 1 ? 'This file is' : `These ${String(n)} files are`} now not transferred: ${namesText(left)}. Look at them in the preview and confirm again.`, { count: n, names: namesShown(left), ...(n > NAMES_SHOWN ? { more: n - NAMES_SHOWN } : {}) });
    }
    if (!hasEngineDb) throw this.noDatabase(n);
    return n;
  }

  private noDatabase(n: number): MigrationStop {
    return new MigrationStop('apis_no_db', `The export stopped: without a database it cannot record that ${filesText(n)} ${n === 1 ? 'is' : 'are'} not transferred. Restart the instance, then export again.`, { count: n });
  }

  // ── Private collectors ──

  /**
   * The owner's removal of the Google mailbox on this source, read without changing the mail state.
   * Undefined when the mail state cannot be read: the bundle then carries no mark, and the import
   * treats it as a bundle from before the mark (it leaves the target's own mark alone).
   */
  private googleMailboxRemoved(): boolean | undefined {
    const path = join(this.lynoxDir, 'mail-state.db');
    if (!existsSync(path)) return false;
    let db: Database.Database | undefined;
    try {
      db = new Database(path, { readonly: true, fileMustExist: true });
      return readGoogleMailboxRemoved(db);
    } catch {
      return undefined;
    } finally {
      db?.close();
    }
  }

  private collectSecrets(): PlaintextChunk | null {
    const vaultPath = join(this.lynoxDir, 'vault.db');
    if (!existsSync(vaultPath)) return null;

    const vault = new SecretVault({ path: vaultPath, masterKey: this.vaultKey });
    try {
      const allSecrets = vault.getAll();
      const metadata = vault.list();

      if (allSecrets.size === 0) return null;

      const secrets: ExportedSecret[] = [];
      for (const [name, entry] of allSecrets) {
        const meta = metadata.find(m => m.name === name);
        secrets.push({
          name,
          value: entry.value,
          scope: entry.scope,
          ttlMs: entry.ttlMs,
          createdAt: meta?.createdAt,
          updatedAt: meta?.updatedAt,
          ...(name === GOOGLE_OAUTH_TOKENS_KEY ? googleMailboxRemovedField(this.googleMailboxRemoved()) : {}),
        });
      }

      const data = Buffer.from(JSON.stringify(secrets), 'utf-8');

      return {
        meta: {
          seq: 0, // assigned later
          type: 'secrets',
          name: 'vault_secrets',
          originalSize: data.length,
          checksum: sha256(data),
        },
        data,
      };
    } finally {
      vault.close();
    }
  }

  /**
   * A `VACUUM INTO` snapshot of the database (a consistent, defragmented copy) at a temp path beside
   * it, with the stamped data left out; null when the store is not there. It holds what the store
   * holds: ciphertext in the encrypted columns. The caller reads it once the contained strip has run
   * and removes it ({@link removeSnapshot}). A file left at the snapshot's path by an export that
   * was killed is removed first: `VACUUM INTO` refuses an existing file, which would block every
   * later export. A throw removes the snapshot.
   */
  private snapshotToTemp(dbName: string): string | null {
    const srcPath = join(this.lynoxDir, dbName);
    if (!existsSync(srcPath)) return null;

    const tmpPath = join(this.lynoxDir, `${dbName}.migration-tmp`);
    this.removeSnapshot(tmpPath);
    snapshotSqlite(srcPath, tmpPath);

    try {
      // Stamped data stays out of the bundle; a throw stops the export. Before the inspection and
      // the read, so what is judged and sent is the copy without it.
      if (dbName === 'datastore.db' || dbName === 'engine.db') {
        const left = this.stripStampedCopy(tmpPath, dbName);
        this.stampedLeftOut.tables += left.tables;
        this.stampedLeftOut.cards += left.cards;
      }
      return tmpPath;
    } catch (err) {
      this.removeSnapshot(tmpPath);
      throw err;
    }
  }

  /** The snapshot of `dbName` at `tmpPath` as it travels, read once and then removed. */
  private readSnapshot(_dbName: string, tmpPath: string): Buffer {
    try {
      return readFileSync(tmpPath);
    } finally {
      this.removeSnapshot(tmpPath);
    }
  }

  /** Removes a snapshot, with the journal files a stripped snapshot could leave behind when it was interrupted. */
  private removeSnapshot(tmpPath: string): void {
    for (const path of [tmpPath, `${tmpPath}-journal`, `${tmpPath}-wal`, `${tmpPath}-shm`]) { try { unlinkSync(path); } catch { /* none left */ } }
  }

  /** Leaves stamped data out of a snapshot (`stamped-copy.ts`); a seam for tests of bundles made before it did. */
  protected stripStampedCopy(copyPath: string, store: StampedCopyStore): StampedLeftOut {
    return stripStampedFromCopy(copyPath, store);
  }

  /**
   * Leaves what the contained sinks erase out of the snapshots and the ledgers (`contained-copy.ts`),
   * by the containers the live stores in the data dir record now. Every bundle goes through it once,
   * after the last store is copied; a test reads that it ran.
   */
  protected stripContainedCopies(copies: ContainedCopies): ContainedLeftOut {
    return stripContainedFromCopies(copies, { engine: join(this.lynoxDir, 'engine.db'), history: join(this.lynoxDir, 'history.db'), vaultKey: this.vaultKey, stampedArtifacts: stampedArtifactsDir(join(this.lynoxDir, 'artifacts')) });
  }

  /**
   * The artifacts chunk, and the ids of the reports it carries (the entries of the index it holds),
   * which the contained strip keeps the run notes of. No chunk carries no report.
   */
  private collectArtifacts(): { chunk: PlaintextChunk | null; ids: string[] } {
    const none = { chunk: null, ids: [] };
    const artifactsDir = join(this.lynoxDir, 'artifacts');
    const indexPath = join(artifactsDir, 'index.json');
    if (!existsSync(indexPath)) return none;

    try {
      const indexData = readFileSync(indexPath, 'utf-8');
      const index = JSON.parse(indexData) as Array<{ id: string; [key: string]: unknown }>;
      if (index.length === 0) return none;

      // Bundle index + all content files into a single JSON payload
      const bundle: { index: unknown[]; files: Record<string, string> } = {
        index,
        files: {},
      };

      for (const entry of index) {
        // Validate artifact ID format before reading (prevents path traversal)
        if (!/^[a-f0-9-]{8}$/.test(entry.id)) continue;
        const contentPath = join(artifactsDir, `${entry.id}.html`);
        if (existsSync(contentPath)) {
          bundle.files[entry.id] = readFileSync(contentPath, 'utf-8');
        }
      }

      const data = Buffer.from(JSON.stringify(bundle), 'utf-8');
      // The restore writes the index whole, so every entry with an id is a report the bundle carries.
      const ids = index.flatMap((e) => (typeof e === 'object' && e !== null && typeof e.id === 'string' && e.id !== '' ? [e.id] : []));

      return {
        chunk: {
          meta: {
            seq: 0,
            type: 'artifacts',
            name: 'artifacts',
            originalSize: data.length,
            checksum: sha256(data),
          },
          data,
        },
        ids,
      };
    } catch {
      return none;
    }
  }

  /**
   * Bundle the flat-file memory tree.
   *
   * Layout is `memory/<scopeDir>/<namespace>.txt` (see `Memory._scopeFilePath`).
   * Keys are the relative `<scopeDir>/<namespace>.txt` paths, validated by the
   * same predicate the importer applies. Unknown files and nested directories
   * are skipped — the importer reconstructs only what it recognises.
   *
   * `Memory` trims each namespace file to MAX_MEMORY_FILE_BYTES (256 KiB), so a
   * scope holds at most ~1 MiB — but a tenant with enough contexts still passes
   * MAX_CHUNK_BYTES, which `encryptChunk` rejects by throwing. Hence the split.
   *
   * Deliberately NOT wrapped in a catch-all: an unreadable `memory/` must fail
   * the migration loudly rather than hand the user a "success" that quietly
   * dropped the store their memory_* tools read. Only per-entry races and
   * broken symlinks are skipped.
   */
  private collectMemory(): PlaintextChunk[] {
    const memoryDir = join(this.lynoxDir, 'memory');
    if (!existsSync(memoryDir)) return [];

    const files: Record<string, string> = {};

    for (const scopeDir of readdirSync(memoryDir)) {
      const scopePath = join(memoryDir, scopeDir);
      try {
        if (!statSync(scopePath).isDirectory()) continue;
      } catch { continue; } // broken symlink — not a scope we can carry

      for (const fileName of readdirSync(scopePath)) {
        const key = `${scopeDir}/${fileName}`;
        // Same predicate the importer applies — one source of truth, so the two
        // sides cannot drift into exporting what cannot be restored.
        if (!parsePortableMemoryKey(key)) continue;
        const filePath = join(scopePath, fileName);
        try {
          if (!statSync(filePath).isFile()) continue;
          files[key] = readFileSync(filePath, 'utf-8');
        } catch { continue; } // vanished between readdir and read
      }
    }

    if (Object.keys(files).length === 0) return [];

    return splitIntoChunks(Buffer.from(JSON.stringify({ files }), 'utf-8'), 'memory', 'memory');
  }

  /**
   * The merge ledgers under `sweeps/`. Without these a migrated instance keeps every
   * merged subject and loses the only thing that could undo one — `rollbackMergeRun`
   * takes a ledger file and nothing else. Sweep/archive ledgers from the operator CLI
   * are deliberately NOT carried: they describe an archive phase against subject ids on
   * the source instance and are not a reversal record for a merge.
   */
  /** The merge ledgers by file name, as stored; null when there are none. */
  private readSweeps(): Record<string, string> | null {
    const sweepsDir = join(this.lynoxDir, 'sweeps');
    if (!existsSync(sweepsDir)) return null;

    const files: Record<string, string> = {};
    for (const fileName of readdirSync(sweepsDir)) {
      // Same predicate the importer applies — one source of truth, so the two sides
      // cannot drift into exporting what cannot be restored.
      if (!isMergeLedgerFileName(fileName)) continue;
      const filePath = join(sweepsDir, fileName);
      try {
        // lstat, NOT stat: a symlink here would otherwise be read THROUGH, and whatever
        // it points at (vault.db, a host key) would ride the migration bundle out under a
        // ledger's name. Only a real file is a ledger.
        if (!lstatSync(filePath).isFile()) continue;
        files[fileName] = readFileSync(filePath, 'utf-8');
      } catch { continue; } // vanished between readdir and read
    }

    if (Object.keys(files).length === 0) return null;
    return files;
  }

  /**
   * A generic portable directory: only `workspace/` is one (`GENERIC_PORTABLE_DIRS`), read by
   * `collectWorkspace`. `apis/` left the list: its
   * profiles travel as rows of engine.db. Any other name is refused rather than walked.
   */
  private collectPortableDir(dirName: string): PlaintextChunk[] {
    if (dirName === 'workspace') return this.collectWorkspace();
    throw new Error(`${dirName}/ is not a portable directory`);
  }

  /**
   * The workspace, read through its root's anchor: the root may live outside the data dir. Same
   * bundle as every portable directory (`dir: 'workspace'`), the same name rule and caps. A
   * link, a special file or a name that is not UTF-8 is skipped and named in `skipped`; a mount
   * below the root or a file that cannot be read fails the export, never a silent gap.
   *
   * In shell sidecar mode it walks nothing (PRD D7, walker 2): the tree is shared with the pool
   * uids, and a walk throws on the first directory one of them closed. The workspace is left out
   * and recorded in the result; it never throws for the mode, so everything else is exported.
   */
  private collectWorkspace(isolation: ShellIsolation = shellIsolation()): PlaintextChunk[] {
    if (isolation.kind === 'sidecar') { this.workspaceOmitted = true; return []; }
    const lease = leaseWorkspaceFor(this.lynoxDir);
    if (lease === null) return [];
    const maxEntries = this.portableDirLimits?.maxEntries ?? MAX_PORTABLE_DIR_ENTRIES;
    const maxBytes = this.portableDirLimits?.maxBytes ?? MAX_PORTABLE_DIR_BYTES;
    const files: Record<string, string> = {};
    let count = 0;
    let total = 0;
    const tooBig = new MigrationStop(
      'folder_too_large',
      `workspace/ exceeds the migration limits (${String(maxEntries)} entries / ${String(maxBytes)} bytes) — refusing to ship a partial copy of it`,
      { dir: 'workspace', entries: maxEntries, bytes: maxBytes },
    );
    try {
      const data = statSync(this.lynoxDir);
      const copied = copyOut(lease.access.anchor, '', (rel, fd, size) => {
        if (!isPortableDirEntryName(rel)) { this.skipped.push(`workspace/${rel}`); return; }
        if (count >= maxEntries || total + size > maxBytes) throw tooBig;
        files[rel] = readFileSync(fd).toString('base64');
        count++;
        total += size;
      }, undefined, { dev: data.dev, ino: data.ino });
      this.skipped.push(...copied.skipped.map(rel => `workspace/${rel}`));
    } finally {
      lease.release();
    }
    if (count === 0) return [];
    return splitIntoChunks(
      Buffer.from(JSON.stringify({ dir: 'workspace', files }), 'utf-8'),
      'portable_dir',
      'workspace',
    );
  }

  private collectConfig(): PlaintextChunk | null {
    const configPath = join(this.lynoxDir, 'config.json');
    if (!existsSync(configPath)) return null;

    try {
      const raw = JSON.parse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;

      // Only include safe fields — never migrate credentials or paths
      const sanitized: Record<string, unknown> = {};
      for (const field of SAFE_CONFIG_FIELDS) {
        if (field in raw) {
          sanitized[field] = raw[field];
        }
      }

      if (Object.keys(sanitized).length === 0) return null;

      const data = Buffer.from(JSON.stringify(sanitized), 'utf-8');

      return {
        meta: {
          seq: 0,
          type: 'config',
          name: 'config',
          originalSize: data.length,
          checksum: sha256(data),
        },
        data,
      };
    } catch {
      return null;
    }
  }
}

/** The bundle field of the removal mark: left out when the mark could not be read. */
function googleMailboxRemovedField(removed: boolean | undefined): { googleMailboxRemoved?: boolean } {
  return removed === undefined ? {} : { googleMailboxRemoved: removed };
}
