/**
 * Migration importer — receives and restores encrypted data on a managed instance.
 *
 * Handles the server side of the zero-knowledge migration protocol:
 *  1. ECDH handshake (generate keypair, sign pubkey, derive transfer key)
 *  2. Receive + decrypt chunks (verify AAD, checksums, ordering)
 *  3. Restore data (secrets → vault, SQLite DBs → data dir, artifacts → store)
 *  4. Finalize (zeroize keys, invalidate migration token, restart engine)
 *
 * Security invariants:
 *  - Ephemeral ECDH keys exist only in memory, zeroed after finalize
 *  - Secrets are decrypted from transfer encryption, immediately re-encrypted into vault
 *  - No plaintext data touches disk in unencrypted form (except SQLite DBs, which are
 *    the engine's own storage format)
 *  - Migration token is one-time use
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, lstatSync, readdirSync, rmSync, accessSync, constants as fsConstants } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { getLynoxDir } from './config.js';
import { readEnvAlias } from './env.js';
import { ApiStore, accessTokenKey, refreshTokenKey, type WrittenSecret } from './api-store.js';
import { isProtectedSecretWrite } from './secret-store.js';
import { tokenFingerprint } from './oauth-refresh-failure.js';
import { SecretVault } from './secret-vault.js';
import { parsePortableMemoryKey, trimMemoryContent } from './memory-file.js';
import { isMergeLedgerFileName } from './subject-merge-runner.js';
import { MIGRATE_SQLITE_DBS, GENERIC_PORTABLE_DIRS, isPortableDirEntryName, MAX_PORTABLE_DIR_BYTES, MAX_PORTABLE_DIR_ENTRIES } from './data-dir-inventory.js';
import { verifySqliteIntegrity } from './backup-verify.js';
import { FILE_MODE_PRIVATE, DIR_MODE_PRIVATE } from './constants.js';
import { isCorruptionError } from './sqlite-constants.js';
import { leaseWorkspaceFor } from './workspace-access.js';
import { controlPlaneFromEnv } from './exact-clearance.js';
import { isProvisionedInstance } from './wire-capture.js';
import { exactHeldInFiles, writeExactMarkerInFile } from './history-markers.js';
import { erasureOpenInFile, storeErasureImportRefusal } from './containment-erasure.js';
import { shellIsolation } from './shell-isolation.js';
import { importRefusal } from './sidecar-refusals.js';
import { RESTORE_STAMPED_REFUSAL, STAMP_HOLDING_DBS, stampedDataInDbBytes, type StampHoldingDb } from './stamped-presence.js';
import { removeStaleStages, stageIn, statEntry, type StageEntry } from './workspace-fd.js';
import { RESTORE_LOCK_FILE, releaseRestoreLock, restoreLockFile, restoreLockHolder, restoreLockRefusal, takeRestoreLock, type RestoreLockHolder } from './restore-lock.js';
import type { ExportedSecret } from './migration-export.js';
import { GOOGLE_OAUTH_TOKENS_KEY } from '../integrations/google/vault-keys.js';
import { MailStateDb } from '../integrations/mail/state.js';
import { deriveEngineEncKey } from './engine-db.js';
import { deriveHistoryEncKey } from './run-history.js';
import { migrationCeiling, storePath, type MigrationCeiling } from './migration-ceiling.js';
import {
  checkPlainColumns, countEncryptedPlainColumns, decodePlainPayload, isListedLedgerCell, isListedValue,
  isPlainStore, reencryptImage, reencryptLedgers, type PlainStore, type RekeyCounts,
} from './migration-rekey.js';
import type { SecretScope } from '../types/index.js';
import {
  generateEphemeralKeypair,
  serializePublicKey,
  deserializePublicKey,
  deriveTransferKey,
  deriveSigningKey,
  signHandshake,
  decryptChunk,
  verifyManifestHash,
  sha256,
  zeroize,
  type EphemeralKeypair,
  type HandshakeServerPayload,
  type MigrationManifest,
  type MigrationChunkMeta,
  type MigrationChunkType,
  type EncryptedChunk,
  MIGRATION_CHUNK_TYPES,
  MIGRATION_MAX_CHUNKS,
  MIGRATION_MAX_TOTAL_BYTES,
} from './migration-crypto.js';

// ── Types ──

export interface ImportProgress {
  phase: 'handshake' | 'receiving' | 'restoring' | 'finalizing' | 'done' | 'error';
  currentChunk: number;
  totalChunks: number;
  currentName: string;
  error?: string | undefined;
}

export type ImportProgressCallback = (progress: ImportProgress) => void;

export interface ImportVerification {
  secretsImported: number;
  databasesRestored: string[];
  artifactsImported: number;
  memoryFilesImported: number;
  /** Merge ledgers restored — the reversal records `rollbackMergeRun` consumes. */
  mergeLedgersImported: number;
  /** Files restored into the generic portable directories (`apis/`, `workspace/`). */
  portableDirFilesImported: number;
  /**
   * Workspace entries of the bundle that were not written (`workspace/...`), because a path on
   * the way is a file, a link or a directory where the bundle has a file. Absent when none.
   */
  portableDirSkipped?: string[] | undefined;
  configApplied: boolean;
  /** Store connections (Shopify) whose tokens the import removed: each has to be connected again. Absent when none. */
  reconnectStores?: string[] | undefined;
  /**
   * How the encrypted columns of engine.db and history.db, and the merge ledgers' contact cells,
   * arrived: `plain` re-encrypted under this instance's key, `raw` under the source's key, as
   * before. Absent when the bundle carries neither store.
   */
  encryptedColumns?: EncryptedColumnsReport[] | undefined;
}

export interface EncryptedColumnsReport extends RekeyCounts {
  what: PlainStore | 'merge ledgers';
  path: 'plain' | 'raw';
}

/** `name` or `name:partN` → the part index; `0` when the payload was not split. */
function partNumber(chunkName: string): number {
  const idx = chunkName.indexOf(':part');
  if (idx === -1) return 0;
  const n = parseInt(chunkName.slice(idx + ':part'.length), 10);
  return Number.isFinite(n) ? n : 0;
}

/**
 * A profile file's bytes without its `custom_endpoint_ack`, read as the import reads them
 * (utf-8, `JSON.parse`). What is no JSON object or carries no ack is returned as it came: the
 * import reads no ack from it either.
 */
function withoutEndpointAck(content: Buffer): Buffer {
  let profile: unknown;
  try { profile = JSON.parse(content.toString('utf-8')); } catch { return content; }
  if (typeof profile !== 'object' || profile === null || Array.isArray(profile)) return content;
  const fields = profile as Record<string, unknown>;
  if (fields['custom_endpoint_ack'] === undefined) return content;
  delete fields['custom_endpoint_ack'];
  return Buffer.from(JSON.stringify(fields, null, 2), 'utf-8');
}

/** A database of the bundle, written next to the one it replaces and checked, not yet swapped in. */
interface StagedDatabase {
  baseName: string;
  tmpPath: string;
  destPath: string;
  /** The database in place cannot be opened by SQLite; phase 2 moves it aside first. */
  unreadable: boolean;
  /** engine.db or history.db: how its encrypted columns arrived. */
  columns?: EncryptedColumnsReport | undefined;
}

/**
 * Remove a staged copy with its WAL files: the re-gate opens it read-write, and a WAL left by an
 * attempt that died would be replayed onto the next copy written under the same name.
 */
function dropStagedCopy(tmpPath: string): void {
  for (const p of [tmpPath, `${tmpPath}-wal`, `${tmpPath}-shm`]) {
    try { unlinkSync(p); } catch { /* ok */ }
  }
}

/**
 * Whether SQLite cannot read the file at `path` as a database at all (corrupt, or not a database),
 * asked read-only. Any other failure is not answered here: the read-write open after it decides.
 */
function cannotReadAsDatabase(path: string): boolean {
  let db: Database.Database | null = null;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true });
    db.pragma('schema_version');
    return false;
  } catch (err: unknown) {
    return isCorruptionError(err);
  } finally {
    try { db?.close(); } catch { /* best-effort */ }
  }
}

/**
 * Move a database SQLite cannot open aside, under the name the boot's corrupt path uses
 * (`<db>.corrupt-<ms>`, with its `-wal` and `-shm`). Only a missing `-wal` or `-shm` is passed
 * over: a `-wal` that stays would be replayed onto the copy renamed into its place.
 */
function moveAsideUnreadable(destPath: string): void {
  const corruptPath = `${destPath}.corrupt-${Date.now()}`;
  renameSync(destPath, corruptPath);
  for (const suffix of ['-wal', '-shm']) {
    try {
      renameSync(`${destPath}${suffix}`, `${corruptPath}${suffix}`);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
}

/**
 * The parts of a bundle after its databases, decoded and checked in phase 1 of the restore. The
 * steps after the swap decode no chunk bytes, they take these: a chunk that does not parse, is
 * over a bound, or has a shape `prepareRest` refuses stops the restore before any database is
 * swapped in.
 */
interface PreparedRest {
  config: Array<{ meta: MigrationChunkMeta; fields: Record<string, unknown> }>;
  artifacts: Array<{ meta: MigrationChunkMeta; index: unknown[]; files: Record<string, unknown> }>;
  /** `files` is null when the bundle carries none: nothing is written, nothing is checked. */
  memory: { meta: MigrationChunkMeta; files: Record<string, unknown> | null } | null;
  sweeps: { meta: MigrationChunkMeta; files: Record<string, unknown> | null; columns?: EncryptedColumnsReport | undefined } | null;
  portable: Array<{ meta: MigrationChunkMeta; dir: string; entries: Array<[string, unknown]> }>;
  secrets: Array<{ meta: MigrationChunkMeta; secrets: ExportedSecret[]; data: Buffer }>;
}

/**
 * Whether a manifest names a workspace bundle (PRD D7, walker 3): a `portable_dir` chunk whose
 * name's base is `workspace`. The early, cheap refusal at the manifest route, before a chunk is
 * transferred. Not the deciding one: the name is not bound to the content
 * (`MigrationImporter.bundlesCarryWorkspace`).
 */
export function manifestCarriesWorkspace(manifest: MigrationManifest): boolean {
  return Array.isArray(manifest?.chunks) && manifest.chunks.some(c => c.type === 'portable_dir' && c.name.split(':')[0] === 'workspace');
}

/** A JSON object (an array counts, as `Object.entries` takes it), or null for anything else. */
function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : null;
}

/**
 * The image of a database chunk as staging writes it: a whole image for a name without `:part`, all
 * parts of the store joined in part order for `:part0`, null for a later part (taken with part0).
 * The one assembly for staging and for the check on stamped data, so both judge the same bytes.
 */
function stagedImageOf(
  meta: MigrationChunkMeta,
  data: Buffer,
  allDbChunks: Array<{ meta: MigrationChunkMeta; data: Buffer }>,
): Buffer | null {
  const baseName = meta.name.split(':')[0]!;
  if (!meta.name.includes(':part')) return data;
  if (!meta.name.endsWith(':part0')) return null;
  const parts = allDbChunks
    .filter(c => c.meta.name.startsWith(`${baseName}:part`))
    .sort((a, b) => partNumber(a.meta.name) - partNumber(b.meta.name));
  return Buffer.concat(parts.map(p => p.data));
}

/** The chunks of one part, reassembled in part order: a part boundary can fall mid-UTF-8-sequence. */
function reassemble(chunks: Array<{ meta: MigrationChunkMeta; data: Buffer }>): Buffer {
  const ordered = [...chunks].sort((a, b) => partNumber(a.meta.name) - partNumber(b.meta.name));
  return ordered.length === 1 ? ordered[0]!.data : Buffer.concat(ordered.map(c => c.data));
}

/**
 * Refuse a path that exists and is not a real directory (a link, a file). Phase 1 asks it before
 * anything is replaced; the step that writes asks it again, for what changed in between.
 */
function refuseUnlessRealDirectory(path: string, message: string): void {
  if (existsSync(path) && !lstatSync(path).isDirectory()) throw new Error(message);
}

/** The scopes the vault takes (its CHECK constraint); a secret naming another fails its insert. */
const SECRET_SCOPES = { http_header: true, http_body: true, bash_env: true, any: true } satisfies Record<SecretScope, true>;

/**
 * Step 6b over the flat `apis/*.json` profiles on the destination (managed only, see `restore`).
 * `check` runs in phase 1 and refuses what the strip could not handle, writing nothing; it passes
 * over the names in `replaced`, which step 4c replaces with the bundle's own files. `strip` runs at
 * the end and removes the ack.
 */
function regateFlatProfiles(apisDir: string, mode: 'check' | 'strip', replaced: ReadonlySet<string> = new Set()): void {
  if (!existsSync(apisDir) || !lstatSync(apisDir).isDirectory()) return;
  for (const file of readdirSync(apisDir)) {
    if (!file.endsWith('.json') || replaced.has(file)) continue;
    const path = join(apisDir, file);
    const cannot = (what: string): Error => new Error(`Refusing to finish the import: apis/${file} ${what}, so a custom endpoint acceptance it may carry cannot be removed. Remove the entry, or make it and apis/ readable and writable, then run the migration again.`);
    // A file that vanished leaves nothing to import.
    const vanished = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === 'ENOENT';
    let st: ReturnType<typeof lstatSync>;
    try { st = lstatSync(path); } catch (err: unknown) {
      if (vanished(err)) continue;
      throw cannot('could not be read');
    }
    if (st.isDirectory()) continue;   // no profile; the import passes a directory over
    if (!st.isFile()) throw cannot('is not a regular file');
    let raw: string;
    try { raw = readFileSync(path, 'utf-8'); } catch (err: unknown) {
      if (vanished(err)) continue;
      throw cannot('could not be read');
    }
    let profile: Record<string, unknown>;
    try {
      profile = JSON.parse(raw) as Record<string, unknown>;
    } catch { continue; }
    if (typeof profile !== 'object' || profile === null || profile['custom_endpoint_ack'] === undefined) continue;
    if (mode === 'check') {
      try { accessSync(path, fsConstants.W_OK); } catch { throw cannot('could not be rewritten'); }
      continue;
    }
    delete profile['custom_endpoint_ack'];
    try {
      writeFileSync(path, JSON.stringify(profile, null, 2), { mode: FILE_MODE_PRIVATE });
    } catch {
      throw cannot('could not be rewritten');
    }
  }
}

/** The id a profile file holds, or null when it does not parse or holds none. */
function profileIdIn(content: Buffer): string | null {
  try {
    const id = (JSON.parse(content.toString('utf-8')) as { id?: unknown } | null)?.id;
    return typeof id === 'string' ? id : null;
  } catch {
    return null;
  }
}

/** State of an in-progress migration session. */
interface MigrationSession {
  /** Random, handed to the source in the handshake; an abort must name it. */
  id: string;
  keypair: EphemeralKeypair;
  challengeNonce: Buffer;
  transferKey: Buffer | null;
  manifest: MigrationManifest | null;
  receivedChunks: Map<number, Buffer>;  // seq → decrypted plaintext
  tokenConsumed: boolean;
  createdAt: number;
  /** A restore runs on this session (`holdForRestore`): its expiry no longer releases it. */
  heldForRestore: boolean;
}

// ── Constants ──

/** Migration session timeout — 30 minutes from handshake start. */
const SESSION_TIMEOUT_MS = 30 * 60 * 1000;

/** Maximum number of chunks to accept (prevents memory DoS); the source checks the same bound. */
const MAX_CHUNKS = MIGRATION_MAX_CHUNKS;

/** Maximum total plaintext size across all chunks (500 MiB); the source checks the same bound. */
const MAX_TOTAL_BYTES = MIGRATION_MAX_TOTAL_BYTES;

/**
 * Ceiling for the reassembled flat-file memory bundle. A legitimate tree is
 * `scopeDirs × 4 namespaces × MAX_MEMORY_FILE_BYTES`, so this allows 64 scopes.
 */
const MAX_MEMORY_BUNDLE_BYTES = 64 * 1024 * 1024;
/**
 * Ledger COUNT cap. One merge writes one ledger, so this is generous for a real instance
 * and still bounds the file/inode blast radius the byte cap alone leaves open.
 */
const MAX_MERGE_LEDGERS = 50_000;

/** Whitelist of allowed database file names — prevents path traversal via crafted manifests.
 *  engine.db (Foundation Rework v2 subject-graph) is portable user data — mirrors the export set. */
// DERIVED — the importer's whitelist is the exporter's set, so a database can never be
// shipped by one side and refused by the other.
const ALLOWED_DB_NAMES = new Set<string>(MIGRATE_SQLITE_DBS);

/** An artifact id as ArtifactStore's SAFE_ID makes it; the restore writes `<id>.html` for no other key. */
const ARTIFACT_ID = /^[a-f0-9]{8}$/;

const SWEEPS_NOT_A_DIRECTORY = 'Refusing to restore merge ledgers: ~/.lynox/sweeps is not a real directory.';
const portableNotADirectory = (dir: string): string => `Refusing to restore ${dir}: it is not a real directory.`;

/** Config fields the importer will accept — defense-in-depth re-validation (matches exporter allowlist). */
/**
 * The declared chunk types as a lookup. `setManifest` refuses anything outside it, which is the
 * only point where an export from a NEWER lynox can be told apart from a corrupt one.
 */
const KNOWN_CHUNK_TYPES: ReadonlySet<string> = new Set(MIGRATION_CHUNK_TYPES);

const SAFE_CONFIG_FIELDS = new Set([
  'default_tier', 'thinking_mode', 'effort_level',
  'max_session_cost_usd', 'max_daily_cost_usd', 'max_monthly_cost_usd',
  'embedding_provider', 'memory_extraction', 'memory_half_life_days',
  'plugins',
]);

// ── Importer ──

/** An import refused at once because a restore or another import holds the restore lock. */
export class RestoreLockedError extends Error {
  readonly heldBy: RestoreLockHolder;
  constructor(heldBy: RestoreLockHolder, unchecked = false) {
    super(restoreLockRefusal(heldBy, 'import', unchecked));
    this.name = 'RestoreLockedError';
    this.heldBy = heldBy;
  }
}

export class MigrationImporter {
  private readonly lynoxDir: string;
  private readonly vaultKey: string;
  private session: MigrationSession | null = null;
  /**
   * The ceiling on one reassembled portable-directory bundle (base64). Production never sets it;
   * it exists so a test can REACH the bound, as `MigrationExporter`'s `portableDirLimits` does:
   * the real one is 128 MiB.
   */
  private readonly portableBundleMaxBytes: number;
  /**
   * The numbers a plaintext store is checked against at `setManifest` (`migration-ceiling.ts`).
   * Production reads them as `/api/health` publishes them; a test lowers them.
   */
  private readonly ceiling: () => MigrationCeiling;
  /**
   * Whether `setManifest` takes a store as plaintext. Off in production: the memory a re-encrypt
   * needs grows with the number and shortness of the values, which the source chooses, and the
   * factor the ceiling rule uses is one run, not a bound. It stays off until the source half has
   * measured the factor and the rule holds against values the source chooses; a test turns it on.
   */
  private readonly acceptPlainStores: boolean;

  constructor(options: {
    lynoxDir?: string | undefined;
    vaultKey: string;
    portableBundleMaxBytes?: number | undefined;
    migrationCeiling?: MigrationCeiling | undefined;
    acceptPlainStores?: boolean | undefined;
  }) {
    this.lynoxDir = options.lynoxDir ?? getLynoxDir();
    this.vaultKey = options.vaultKey;
    this.portableBundleMaxBytes = options.portableBundleMaxBytes ?? MAX_PORTABLE_DIR_BYTES * 2;
    const ceiling = options.migrationCeiling;
    this.ceiling = ceiling ? () => ceiling : migrationCeiling;
    this.acceptPlainStores = options.acceptPlainStores === true;
  }

  /** Whether a migration session is currently active. */
  get isActive(): boolean {
    if (!this.session) return false;
    // A session a restore runs on stays until the restore's own cleanup or the process's end.
    if (!this.session.heldForRestore && Date.now() - this.session.createdAt > SESSION_TIMEOUT_MS) {
      this.cleanup();
      return false;
    }
    return true;
  }

  // ── Phase 2: Handshake ──

  /**
   * Start the ECDH handshake — generate server keypair and signed payload.
   * The client will use the public key for key agreement.
   *
   * Signature is keyed off the per-session migration token, which both sides
   * hold after the bootstrap. Binding the signature to this shared secret
   * lets the client detect a substituted server public key (MITM).
   *
   * @param migrationToken - 64-hex-char migration token verified by the caller
   * @returns Payload to send to the client
   * @throws If a session is already active
   */
  startHandshake(migrationToken: string): HandshakeServerPayload {
    if (this.isActive) {
      throw new Error('Migration session already active. Finalize or cleanup first.');
    }

    const keypair = generateEphemeralKeypair();
    const challengeNonce = randomBytes(32);
    const serverPubKey = serializePublicKey(keypair.publicKey);

    const signingKey = deriveSigningKey(migrationToken);
    const signature = signHandshake(serverPubKey, signingKey);
    zeroize(signingKey); // Key material no longer needed

    const id = randomBytes(16).toString('hex');
    this.session = {
      id,
      keypair,
      challengeNonce,
      transferKey: null,
      manifest: null,
      receivedChunks: new Map(),
      tokenConsumed: false,
      createdAt: Date.now(),
      heldForRestore: false,
    };
    // The session ends once it has expired, whether or not a request comes in after it: the data
    // it received is released on time, not when the next attempt arrives. One past the timeout, as
    // `isActive` counts it. It names the session by its id only, so an ended session's keys are not
    // kept alive by it, and a later session is left as it is.
    // run-group-starter: fired once, unref'd; it only releases this session's data and reports no spend.
    setTimeout(() => {
      if (this.session?.id === id && !this.session.heldForRestore) this.cleanup();
    }, SESSION_TIMEOUT_MS + 1).unref();

    return {
      serverPubKey,
      signature,
      challengeNonce: challengeNonce.toString('hex'),
      acceptsPlainStores: this.acceptPlainStores,
      sessionId: id,
    };
  }

  /**
   * End the session the source names, if it has not received a manifest yet: the source stopped
   * before sending its data, and a new attempt should not wait for the session to expire.
   * Synchronous, so nothing can set a manifest between the check and the cleanup.
   * - `aborted`: the session was this one and had no manifest; it is gone.
   * - `none`: there is no session, or another one (a newer attempt's) — left as it is.
   * - `in-transfer`: the session has its manifest; a running transfer is not cut off.
   */
  abortBeforeManifest(sessionId: string): 'aborted' | 'none' | 'in-transfer' {
    if (!this.isActive || !this.session || this.session.id !== sessionId) return 'none';
    if (this.session.manifest !== null) return 'in-transfer';
    this.cleanup();
    return 'aborted';
  }

  /**
   * Complete the handshake — receive client's public key and derive transfer key.
   *
   * @param clientPubKeyB64 - Client's ephemeral X25519 public key (base64)
   * @throws If no session or handshake already completed
   */
  completeHandshake(clientPubKeyB64: string): void {
    if (!this.session) {
      throw new Error('No migration session — call startHandshake() first.');
    }
    if (this.session.transferKey) {
      throw new Error('Handshake already completed.');
    }

    const clientPubKey = deserializePublicKey(clientPubKeyB64);
    this.session.transferKey = deriveTransferKey(
      this.session.keypair.privateKey,
      clientPubKey,
      this.session.challengeNonce,
    );
  }

  // ── Phase 3: Receive chunks ──

  /**
   * Set the manifest for this migration session.
   * Must be called before receiving any data chunks.
   *
   * @throws If manifest hash verification fails
   */
  setManifest(manifest: MigrationManifest): void {
    if (!this.session?.transferKey) {
      throw new Error('Handshake not completed — cannot accept manifest.');
    }

    if (!verifyManifestHash(manifest)) {
      throw new Error('Manifest hash verification failed — data may be tampered.');
    }

    // Validate chunk count (DoS prevention)
    if (manifest.totalChunks > MAX_CHUNKS) {
      throw new Error(`Too many chunks: ${String(manifest.totalChunks)} > ${String(MAX_CHUNKS)}`);
    }

    // Validate total data size (DoS prevention)
    const totalSize = manifest.chunks.reduce((sum, c) => sum + c.originalSize, 0);
    if (totalSize > MAX_TOTAL_BYTES) {
      throw new Error(`Total data size exceeds limit: ${String(totalSize)} > ${String(MAX_TOTAL_BYTES)}`);
    }

    for (const chunk of manifest.chunks) {
      // A type this build does not know means the export came from a NEWER lynox. Refusing
      // here — before a single chunk is transferred — is the whole point: the alternative is
      // what shipped versions do, which is to accept everything, restore what they recognise,
      // and report `done` with the manifest's chunk count. A partial instance that looks
      // complete is worse than a migration that refuses to start, and the message has to name
      // the type, because otherwise the operator cannot tell "too old" from "corrupt".
      if (!KNOWN_CHUNK_TYPES.has(chunk.type)) {
        // The type is echoed because the operator cannot act without it — and it is BOUNDED
        // and QUOTED at the source, not one function away. `errorResponse` does mask and cap
        // at 600 chars on the way out, but a throw site that relies on its caller for that is
        // safe only for as long as every caller keeps doing it; two sibling errors in this
        // file already lean on the same single mitigation. `JSON.stringify` also escapes
        // control characters, so a crafted type cannot forge a line wherever this text lands.
        //
        // The wording states what the code KNOWS. An earlier draft said the export "was
        // written by a newer lynox" — which a corrupt or hostile manifest produces just as
        // well, so the sentence asserted a cause the check cannot establish. Naming both and
        // ranking them is the difference between a diagnosis and a guess.
        throw new Error(
          `Unknown chunk type ${JSON.stringify(String(chunk.type).slice(0, 64))} in the `
          + `manifest. Most likely this export was written by a newer lynox than the target `
          + `instance — update the target instance before migrating. Otherwise the manifest is `
          + `corrupt. Either way, restoring now would silently leave out everything this `
          + `build cannot place.`,
        );
      }

      // Validate DB names against whitelist (path traversal prevention). The plaintext path is
      // for engine.db and history.db only: the two stores whose columns this build re-encrypts.
      if (chunk.type === 'sqlite_db' || chunk.type === 'sqlite_db_plain') {
        const baseName = chunk.name.split(':')[0]!;
        if (!ALLOWED_DB_NAMES.has(baseName) || (chunk.type === 'sqlite_db_plain' && !isPlainStore(baseName))) {
          throw new Error(`Disallowed database name: "${baseName}"`);
        }
      }
    }

    this.checkPlainManifest(manifest);

    this.session.manifest = manifest;
  }

  /**
   * The plaintext path's checks at `setManifest`, before any chunk is transferred and before the
   * engine shuts down:
   * - a store travels once: as `sqlite_db` or as `sqlite_db_plain`, never as both (the two would
   *   stage to one path and swap partially);
   * - a plaintext store's column list is on its first part only and names only columns this
   *   build re-encrypts; the sweeps form fields are on the first sweeps part only;
   * - the merge ledgers' form follows engine.db's: plaintext cells with a plaintext engine.db,
   *   raw with a raw one, so a rollback compares cells under one key;
   * - each plaintext store fits this instance's memory by the ceiling rule (`storePath`), with
   *   the numbers this instance publishes; engine.db's ledgers fit the sweeps cap in both forms.
   * A source that follows the rule never trips these: it chose the path with the same numbers,
   * over the chunks as they travel. A plaintext store's size is its framed payload (length, header,
   * image), so the source decides after it has decrypted and knows its lists; deciding on the
   * image alone would put an honest store near the bound over it here.
   */
  private checkPlainManifest(manifest: MigrationManifest): void {
    const isFirst = (c: MigrationChunkMeta): boolean => !c.name.includes(':part') || c.name.endsWith(':part0');
    const base = (c: MigrationChunkMeta): string => c.name.split(':')[0]!;

    const typesByStore = new Map<string, Set<MigrationChunkType>>();
    for (const c of manifest.chunks) {
      if (c.columns !== undefined && !(c.type === 'sqlite_db_plain' && isFirst(c))) {
        throw new Error(`The manifest carries a column list on ${JSON.stringify(c.name.slice(0, 64))}, which is not the first part of a plaintext store.`);
      }
      if ((c.ledgerForm !== undefined || c.ledgerRawBytes !== undefined) && !(c.type === 'sweeps' && isFirst(c))) {
        throw new Error(`The manifest carries a ledger form on ${JSON.stringify(c.name.slice(0, 64))}, which is not the first part of the merge ledgers.`);
      }
      if (c.type !== 'sqlite_db' && c.type !== 'sqlite_db_plain') continue;
      const store = base(c);
      typesByStore.set(store, (typesByStore.get(store) ?? new Set()).add(c.type));
      if (c.type === 'sqlite_db_plain' && isFirst(c)) checkPlainColumns(store as PlainStore, c.columns);
    }
    for (const [store, types] of typesByStore) {
      if (types.size > 1) throw new Error(`The manifest carries ${store} both raw and as plaintext.`);
    }
    if (!this.acceptPlainStores && [...typesByStore.values()].some((t) => t.has('sqlite_db_plain'))) {
      throw new Error('The manifest carries a store as plaintext, which the target instance does not take yet; the source has to send it raw.');
    }
    for (const [store, types] of typesByStore) {
      if (types.has('sqlite_db_plain') && !manifest.chunks.some(c => c.type === 'sqlite_db_plain' && base(c) === store && isFirst(c))) {
        throw new Error(`The manifest carries ${store} as plaintext without its first part.`);
      }
    }

    const sweepsFirst = manifest.chunks.find(c => c.type === 'sweeps' && isFirst(c));
    const sweepsTravel = manifest.chunks.filter(c => c.type === 'sweeps').reduce((n, c) => n + c.originalSize, 0);
    if (sweepsFirst?.ledgerForm !== undefined && sweepsFirst.ledgerForm !== 'plain') {
      throw new Error('The manifest names a ledger form the target instance does not know.');
    }
    const ledgersPlain = sweepsFirst?.ledgerForm === 'plain';
    const enginePlain = typesByStore.get('engine.db')?.has('sqlite_db_plain') ?? false;
    if (sweepsFirst && ledgersPlain !== enginePlain) {
      throw new Error(`The manifest carries the merge ledgers ${ledgersPlain ? 'as plaintext' : 'raw'} but engine.db ${enginePlain ? 'as plaintext' : 'raw'}; both must take the same path.`);
    }
    const rawBytes = sweepsFirst?.ledgerRawBytes;
    if (ledgersPlain && !(typeof rawBytes === 'number' && Number.isSafeInteger(rawBytes) && rawBytes >= 0)) {
      throw new Error('The manifest carries the merge ledgers as plaintext without their raw size.');
    }
    if (!ledgersPlain && rawBytes !== undefined) {
      throw new Error('The manifest carries a raw size for merge ledgers that travel raw.');
    }

    const plainStores = [...typesByStore].filter(([, t]) => t.has('sqlite_db_plain')).map(([s]) => s);
    if (plainStores.length === 0) return;
    // The sizes as the source counted them: the sweeps chunk at the larger of its two forms in the
    // bundle, and at its raw form in the rest. The rest is the original size of every chunk that
    // is not a database, as the measurement of its factor counted it.
    const sweepsRaw = ledgersPlain ? rawBytes! : sweepsTravel;
    const total = manifest.chunks.reduce((n, c) => n + c.originalSize, 0);
    const bundleBytes = total - sweepsTravel + Math.max(sweepsTravel, sweepsRaw);
    const restBytes = manifest.chunks
      .filter(c => c.type !== 'sqlite_db' && c.type !== 'sqlite_db_plain' && c.type !== 'sweeps')
      .reduce((n, c) => n + c.originalSize, 0) + sweepsRaw;
    const ceiling = this.ceiling();
    for (const store of plainStores) {
      const storeBytes = manifest.chunks.filter(c => c.type === 'sqlite_db_plain' && base(c) === store).reduce((n, c) => n + c.originalSize, 0);
      if (storePath(ceiling, { bundleBytes, restBytes, storeBytes }) !== 'plain') {
        throw new Error(`The manifest carries ${store} as plaintext, but with this bundle it does not fit the target instance's memory to be re-encrypted (${String(ceiling.import_limit_mb)} MiB). The source has to send it as it does for an older instance.`);
      }
    }
    if (enginePlain && ledgersPlain && Math.max(sweepsTravel, sweepsRaw) > MAX_MEMORY_BUNDLE_BYTES) {
      throw new Error(`The manifest carries the merge ledgers as plaintext above their cap (${String(MAX_MEMORY_BUNDLE_BYTES)} bytes); with them engine.db has to travel raw.`);
    }
  }

  /**
   * Receive and decrypt a single chunk.
   * Verifies AAD binding (seq + manifest hash) and plaintext checksum.
   *
   * @returns Verification info for this chunk
   * @throws On decryption failure, checksum mismatch, or out-of-order delivery
   */
  receiveChunk(chunk: EncryptedChunk): { seq: number; name: string; verified: boolean } {
    if (!this.session?.transferKey || !this.session.manifest) {
      throw new Error('Handshake and manifest required before receiving chunks.');
    }

    const { manifest, transferKey, receivedChunks } = this.session;

    // Reject duplicate chunks
    if (receivedChunks.has(chunk.seq)) {
      throw new Error(`Duplicate chunk: seq ${String(chunk.seq)}`);
    }

    // Validate seq is within manifest range
    if (chunk.seq < 0 || chunk.seq >= manifest.totalChunks) {
      throw new Error(`Invalid chunk seq ${String(chunk.seq)} — expected 0..${String(manifest.totalChunks - 1)}`);
    }

    // Decrypt (AES-256-GCM with AAD verification)
    const plaintext = decryptChunk(chunk, transferKey, manifest.manifestHash);

    // Verify checksum against manifest
    const expectedMeta = manifest.chunks.find(c => c.seq === chunk.seq);
    if (!expectedMeta) {
      throw new Error(`No manifest entry for chunk seq ${String(chunk.seq)}`);
    }

    // The declared size is what the ceiling at `setManifest` judged; a chunk shorter or longer
    // than it would make that check say nothing. `decryptChunk` caps a chunk at its maximum, not
    // at its declared size.
    if (plaintext.length !== expectedMeta.originalSize) {
      throw new Error(
        `Size mismatch for chunk "${expectedMeta.name}" (seq ${String(chunk.seq)}): ` +
        `declared ${String(expectedMeta.originalSize)}, got ${String(plaintext.length)}`,
      );
    }

    const actualChecksum = sha256(plaintext);
    if (actualChecksum !== expectedMeta.checksum) {
      throw new Error(
        `Checksum mismatch for chunk "${expectedMeta.name}" (seq ${String(chunk.seq)}): ` +
        `expected ${expectedMeta.checksum}, got ${actualChecksum}`,
      );
    }

    receivedChunks.set(chunk.seq, plaintext);

    return { seq: chunk.seq, name: expectedMeta.name, verified: true };
  }

  /** `manifestCarriesWorkspace`, for the route, which loads this module lazily. */
  manifestCarriesWorkspace(manifest: MigrationManifest): boolean {
    return manifestCarriesWorkspace(manifest);
  }

  /**
   * Whether the assembled, decrypted bundles carry a workspace (PRD D7, walker 3): a
   * `portable_dir` bundle whose `dir` is `workspace`, or whose `dir` is not its chunk name's base.
   * The importer groups chunks by the manifest name but restores by `bundle.dir`, so a chunk named
   * `apis` can carry the workspace past the manifest route. Read in memory; writes nothing. A
   * bundle that does not parse is left to `prepareRest`, which refuses it.
   */
  bundlesCarryWorkspace(): boolean {
    if (!this.session?.manifest) return false;
    const { manifest, receivedChunks } = this.session;
    const byBase = new Map<string, Array<{ meta: MigrationChunkMeta; data: Buffer }>>();
    for (const c of this.groupChunksByType(manifest.chunks, receivedChunks).portable_dir) {
      const base = c.meta.name.split(':')[0]!;
      byBase.set(base, [...(byBase.get(base) ?? []), c]);
    }
    for (const [base, parts] of byBase) {
      if (base === 'workspace') return true;
      // The same bound `prepareRest` applies, before anything is parsed: a bundle over it is
      // refused there, before any write, and is not worth holding in memory twice here.
      if (parts.reduce((n, c) => n + c.data.length, 0) > this.portableBundleMaxBytes) continue;
      let bundle: Record<string, unknown> | null;
      try {
        bundle = asObject(JSON.parse(reassemble(parts).toString('utf-8')));
      } catch {
        continue;
      }
      if (bundle !== null && bundle['dir'] !== base) return true;
    }
    return false;
  }

  /**
   * Whether the bundle brings stamped data, what a chat read through a store connection: a stamped
   * table or a drop not yet wiped in datastore.db, or a keyword card in engine.db. A shell that does
   * not run apart from lynox reaches the data dir, so such data is not kept there and the import is
   * refused. Judged on every image staging would write ({@link stagedImageOf}) and on a plaintext
   * engine.db as it arrives; an image that cannot be read to tell counts. Read in memory; writes
   * nothing.
   */
  bundleCarriesStampedData(): boolean {
    if (!this.session?.manifest) return false;
    const byType = this.groupChunksByType(this.session.manifest.chunks, this.session.receivedChunks);
    const isHolding = (name: string): name is StampHoldingDb => Object.hasOwn(STAMP_HOLDING_DBS, name);
    for (const c of byType.sqlite_db) {
      const store = c.meta.name.split(':')[0]!;
      if (!isHolding(store)) continue;
      const image = stagedImageOf(c.meta, c.data, byType.sqlite_db);
      if (image === null) continue;
      try {
        if (stampedDataInDbBytes(image, store)) return true;
      } finally {
        if (image !== c.data) image.fill(0);
      }
    }
    const plain = byType.sqlite_db_plain.filter(c => c.meta.name.split(':')[0] === 'engine.db');
    if (plain.length > 0) {
      // As `prepareStores` joins and decodes it; one that does not decode counts.
      const payload = reassemble(plain);
      try {
        let body: Buffer;
        try {
          body = decodePlainPayload(payload, 'engine.db', isListedValue).body;
        } catch {
          return true;
        }
        if (stampedDataInDbBytes(body, 'engine.db')) return true;
      } finally {
        if (plain.length > 1) payload.fill(0);
      }
    }
    return false;
  }

  /**
   * Check if all chunks have been received.
   */
  isComplete(): boolean {
    if (!this.session?.manifest) return false;
    return this.session.receivedChunks.size === this.session.manifest.totalChunks;
  }

  /**
   * Keep the session past its expiry for the restore that is about to run on it: the caller has
   * taken the restore lock and ends with `cleanup` or with the process. Without this, the expiry
   * could release the data while the engine shuts down for the restore.
   */
  holdForRestore(): void {
    if (this.session) this.session.heldForRestore = true;
  }

  // ── Phase 3 continued: Restore ──

  /**
   * Restore all received data to the local data directory.
   * Must be called after all chunks are received.
   *
   * Under the restore lock (`restore-lock.ts`: in this process, and through a lock file in the data
   * dir for other processes), shared with the backup restore. Without `lockHeld`, it takes the
   * lock here: while a restore or another import holds it, this one is refused at once
   * (`RestoreLockedError`). With `lockHeld`, the caller has already taken it for an import and
   * hands it over; the import checks that it is held for an import and does not take it
   * again. Either way, an import that throws releases it, and one that succeeds leaves it held: its
   * caller ends the process right after, so the engine opens the imported files.
   *
   * @param onProgress - Optional progress callback
   * @param options.lockHeld - The caller already holds the restore lock for an import
   * @returns Verification summary
   * @throws If not all chunks received, the restore lock is held, or restoration fails
   */
  restore(onProgress?: ImportProgressCallback | undefined, options: { lockHeld?: boolean } = {}): ImportVerification {
    if (!this.session?.manifest || !this.isComplete()) {
      throw new Error('Cannot restore — not all chunks received.');
    }
    if (options.lockHeld === true) {
      if (restoreLockHolder() !== 'import' || restoreLockFile() !== join(this.lynoxDir, RESTORE_LOCK_FILE)) {
        throw new Error('Cannot restore: the caller does not hold the restore lock for an import on this data directory.');
      }
    } else {
      const heldBy = takeRestoreLock('import', this.lynoxDir);
      if (heldBy !== null) throw new RestoreLockedError(heldBy.holder, heldBy.unchecked);
    }
    try {
      return this.restoreLocked(onProgress);
    } catch (err) {
      releaseRestoreLock('import');
      throw err;
    }
  }

  private restoreLocked(onProgress: ImportProgressCallback | undefined): ImportVerification {
    if (!this.session?.manifest) throw new Error('Cannot restore: the migration session has no manifest.');
    // An import replaces engine.db and history.db whole, and with them the mark that fences a store
    // connection being erased and the record of what it still has to erase: refused while one is
    // open, before anything is read or replaced.
    if (erasureOpenInFile(join(this.lynoxDir, 'engine.db'))) {
      throw new Error(storeErasureImportRefusal());
    }

    const { manifest, receivedChunks } = this.session;
    const verification: ImportVerification = {
      secretsImported: 0,
      databasesRestored: [],
      artifactsImported: 0,
      memoryFilesImported: 0,
      mergeLedgersImported: 0,
      portableDirFilesImported: 0,
      configApplied: false,
    };

    // Process chunks by type in a safe order:
    // 1. SQLite databases (core data) — all of them staged and checked before any is swapped in
    // 2. Config, once the databases are in place
    // 3. Artifacts (supplementary)
    // 4. Memory (the flat-file store the memory_* tools read)
    // 5. Secrets (most sensitive — last, so we can abort without partial secret state)

    const chunksByType = this.groupChunksByType(manifest.chunks, receivedChunks);

    // Stamped data on an instance without shell isolation: the route refuses it before the engine
    // shuts down (`bundleCarriesStampedData`); asked again here for any other caller, before
    // anything is decoded, staged or replaced.
    if (shellIsolation().kind !== 'sidecar' && this.bundleCarriesStampedData()) {
      throw new Error(RESTORE_STAMPED_REFUSAL);
    }

    // Phase 1, before anything is replaced: every part after the databases is decoded and checked
    // (`prepareRest`), and so is what the destination holds where those parts go
    // (`checkDestination`, which names what it asks). What either refuses stops the restore here,
    // with every database, the config and the rest as they were. A write that fails after the
    // swap for another reason (permissions, space, I/O) still stops it there.
    const rest = this.prepareRest(chunksByType);
    // The plaintext stores, re-encrypted under this instance's key in memory: what is staged
    // below is ciphertext, as for a raw store. A refusal here also comes before any write.
    const plainStores = this.prepareStores(chunksByType.sqlite_db_plain);
    this.checkDestination(rest);

    // 1. SQLite databases, in two phases. The first stages every copy and checks it and the
    // database it replaces; if anything fails there, every database and the config stay as they
    // were. The second swaps them all in.
    const staged = this.stageDatabases([...chunksByType.sqlite_db, ...plainStores], (meta) => {
      onProgress?.({ phase: 'restoring', currentChunk: meta.seq, totalChunks: manifest.totalChunks, currentName: meta.name });
    });
    // An instance that holds the exact marker keeps it (cut S3-E): the bundle's engine.db and
    // history.db replace the files that carry it and its copy. Read before the swap, written into
    // the staged copies, so the marker lands with them or the import stops here with nothing
    // replaced. A copy the bundle brings for another instance is left as it is (`history-markers.ts`).
    const instanceId = controlPlaneFromEnv()?.instanceId ?? null;
    try {
      if (exactHeldInFiles(join(this.lynoxDir, 'engine.db'), join(this.lynoxDir, 'history.db'), instanceId, isProvisionedInstance())) {
        for (const { baseName, tmpPath } of staged) {
          if (baseName === 'engine.db' || baseName === 'history.db') writeExactMarkerInFile(tmpPath, baseName, instanceId);
        }
      }
    } catch (err) {
      for (const { tmpPath } of staged) dropStagedCopy(tmpPath);
      throw err;
    }
    const columns: EncryptedColumnsReport[] = [];
    for (const { baseName, tmpPath, destPath, unreadable, columns: report } of staged) {
      // The unreadable database goes first, its `-wal` with it: the copy must not land next to it.
      if (unreadable) moveAsideUnreadable(destPath);
      renameSync(tmpPath, destPath);
      verification.databasesRestored.push(baseName);
      if (report) columns.push(report);
    }
    if (rest.sweeps?.columns) columns.push(rest.sweeps.columns);
    if (columns.length > 0) verification.encryptedColumns = columns;

    // 2. Config
    for (const { meta, fields } of rest.config) {
      onProgress?.({ phase: 'restoring', currentChunk: meta.seq, totalChunks: manifest.totalChunks, currentName: 'config' });
      this.restoreConfig(fields);
      verification.configApplied = true;
    }

    // 3. Artifacts
    for (const artifacts of rest.artifacts) {
      onProgress?.({ phase: 'restoring', currentChunk: artifacts.meta.seq, totalChunks: manifest.totalChunks, currentName: 'artifacts' });
      verification.artifactsImported = this.restoreArtifacts(artifacts.index, artifacts.files);
    }

    // 4. Memory (flat-file store) — one call for the whole set, so a split
    // payload is reassembled once instead of last-write-wins per chunk.
    if (rest.memory) {
      onProgress?.({ phase: 'restoring', currentChunk: rest.memory.meta.seq, totalChunks: manifest.totalChunks, currentName: 'memory' });
      verification.memoryFilesImported = this.restoreMemory(rest.memory.files);
    }

    // 4b. Merge ledgers — the reversal records for `subjects_merge`. After memory and
    // before secrets: they reference subject ids that live in engine.db, already
    // restored in step 1, so a ledger landing here is usable the moment it lands.
    if (rest.sweeps) {
      onProgress?.({ phase: 'restoring', currentChunk: rest.sweeps.meta.seq, totalChunks: manifest.totalChunks, currentName: 'sweeps' });
      verification.mergeLedgersImported = this.restoreSweeps(rest.sweeps.files);
    }

    // 4c. Generic portable directories (`apis/`, `workspace/`) — opaque file trees, so
    // they carry no ordering constraint against the databases. Grouped and reassembled by
    // directory in `prepareRest`.
    const portableSkipped: string[] = [];
    /** The profile files the import reads (`*.json` directly in apis/) that this restore wrote. */
    const profileFiles: Array<{ file: string; id: string | null }> = [];
    for (const { meta, dir, entries } of rest.portable) {
      onProgress?.({ phase: 'restoring', currentChunk: meta.seq, totalChunks: manifest.totalChunks, currentName: dir });
      verification.portableDirFilesImported += this.restorePortableDir(dir, entries, portableSkipped, profileFiles);
    }
    if (portableSkipped.length > 0) verification.portableDirSkipped = portableSkipped;

    // 5. Secrets (most sensitive — last)
    for (const { meta, secrets, data } of rest.secrets) {
      onProgress?.({ phase: 'restoring', currentChunk: meta.seq, totalChunks: manifest.totalChunks, currentName: 'secrets' });
      verification.secretsImported = this.restoreSecrets(secrets, data);
    }

    // 5b. Store connections (Appendix B, B10): their binding was made under the source's vault
    // key and their tokens reach no store here, so each is dropped and the customer connects the
    // store again. Every destination, managed or not; after the secrets, so the vault holds what
    // is removed. A token slot of a store profile goes; the client pair stays.
    const written: { written: (WrittenSecret & { forced: boolean })[]; inUse: string[] } = { written: [], inUse: [] };
    const reconnect = ApiStore.stripStoreConnectionsOnImport(join(this.lynoxDir, 'engine.db'), join(this.lynoxDir, 'apis'), this.vaultKey, written);
    if (reconnect.length > 0) {
      const vaultPath = join(this.lynoxDir, 'vault.db');
      if (existsSync(vaultPath)) {
        const vault = new SecretVault({ path: vaultPath, masterKey: this.vaultKey });
        try {
          // A slot a kept profile reads stays, derived or recorded: a `-`/`_` partner shares the
          // derived pair, and any profile may name a slot an exchange once wrote.
          const inUse = new Set(written.inUse);
          for (const id of reconnect) {
            for (const name of [accessTokenKey(id), refreshTokenKey(id)]) if (!inUse.has(name)) vault.delete(name);
          }
          // Of a recorded slot only the value the exchange wrote, and never a protected name: what
          // sits there now may be the customer's own. A kept profile naming the slot holds it,
          // except against a store a mandate connected (`forced`), as in `purgeRecordedTokens`.
          // Unlike there, a slot only an unreadable row names is not held: such a row is skipped.
          for (const w of written.written) {
            if (isProtectedSecretWrite(w.name) || (inUse.has(w.name) && !w.forced)) continue;
            const value = vault.get(w.name);
            if (value !== null && tokenFingerprint(value) === w.fp) vault.delete(w.name);
          }
        } finally {
          vault.close();
        }
      }
      verification.reconnectStores = reconnect;
    }

    // 5c. Profile files that came without an engine.db are named in the destination's: its import
    // may be recorded as over (it ran, or everything was erased), and the next start would pass them
    // over without a word. Only the files written here, so a file left in apis/ from before, one of
    // an erased connection included, stays unread. A bundle with an engine.db brings its own state.
    if (profileFiles.length > 0 && !verification.databasesRestored.includes('engine.db')) {
      ApiStore.recordBroughtProfileFiles(join(this.lynoxDir, 'engine.db'), this.vaultKey, profileFiles);
    }

    // 6. Re-gate (MANAGED destination only): a migrated api connection's
    // custom_endpoint_ack is a per-instance BYOK-endpoint acceptance that must
    // NOT be inherited — strip it so any custom endpoint re-triggers the
    // disclosure gate before reuse (the engine.db analog of restoreConfig's
    // SAFE_CONFIG_FIELDS strip). A self-hosted import keeps the ack (same data
    // owner). It runs before anything lands, not here: on engine.db's staged copy in
    // step 1 (`stageDatabase`) and on each `apis/*.json` as step 4c writes it
    // (`restorePortableDir`). The route has no rollback, so a strip at the end left
    // every ack on disk whenever a step before it threw, and the next boot read it.

    // 6b. The SAME re-gate for the flat `apis/*.json` profiles, which now travel too.
    // Without this the gate has a hole with a precise shape: a source from BEFORE the
    // connections cutover ships `apis/` and no `engine.db`, so the engine.db re-gate never runs, the
    // destination boots with empty `connections`, `importFromDirectoryIfNeeded` reads the
    // flat JSON — and the ack rides in intact, defeating the managed BYOK-endpoint
    // disclosure gate for an operator who never saw the dialog. Same condition, same
    // reasoning, same idempotence; a self-hosted destination keeps the ack because it is
    // the same data owner.
    // The bundle's own files carry no ack by now (step 4c strips it as it writes them); this
    // pass is for the entries that were on the destination before the restore.
    // The import reads every `apis/*.json` it can, following a link, so a file this pass cannot
    // read or rewrite would keep its ack: the restore refuses instead of reporting success. The
    // same pass ran as a check in phase 1, so what it refuses there stops the restore before
    // anything is replaced; here it refuses what changed since, and an entry of the same name as
    // one the bundle carries whose write step 4c passed over. The refused entry and its ack stay
    // where they are. A link is refused rather than followed, since rewriting
    // through it writes outside the data dir. A directory and a file that does not parse are
    // passed over: the import passes the one over and holds the other with the same parser.
    if (readEnvAlias('LYNOX_BILLING_TIER')) regateFlatProfiles(join(this.lynoxDir, 'apis'), 'strip');

    onProgress?.({ phase: 'done', currentChunk: manifest.totalChunks, totalChunks: manifest.totalChunks, currentName: '' });

    return verification;
  }

  // ── Phase 4: Finalize ──

  /**
   * Clean up migration session — zeroize keys, release memory.
   * Call after successful restore OR on error/timeout.
   */
  cleanup(): void {
    if (!this.session) return;

    // Zeroize transfer key
    if (this.session.transferKey) {
      zeroize(this.session.transferKey);
    }

    // Zeroize challenge nonce
    zeroize(this.session.challengeNonce);

    // Clear received data from memory
    for (const [, buf] of this.session.receivedChunks) {
      buf.fill(0);
    }
    this.session.receivedChunks.clear();

    this.session = null;
  }

  // ── Private restore methods ──

  private groupChunksByType(
    metas: MigrationChunkMeta[],
    data: Map<number, Buffer>,
  ): Record<MigrationChunkType, Array<{ meta: MigrationChunkMeta; data: Buffer }>> {
    // DERIVED from the declared list, not restated. The hand-written table was the defect:
    // a type in the union with no bucket here fell through `if (group)` without a word, and a
    // v2.14.2 importer reading a v2.15 export lost `sweeps` and two `portable_dir` chunks that
    // way while reporting `done` at 5 of 5 (measured 2026-09-24 across two real trees).
    const groups = Object.fromEntries(
      MIGRATION_CHUNK_TYPES.map((t) => [t, [] as Array<{ meta: MigrationChunkMeta; data: Buffer }>]),
    ) as Record<MigrationChunkType, Array<{ meta: MigrationChunkMeta; data: Buffer }>>;

    for (const meta of metas) {
      const buf = data.get(meta.seq);
      if (!buf) continue;
      // No `if (group)` guard, and its absence is the point: `meta.type` is a declared type and
      // every declared type has a bucket above, so the lookup cannot miss. A guard here would
      // re-create the silent drop it is meant to prevent.
      groups[meta.type].push({ meta, data: buf });
    }

    return groups;
  }

  /**
   * Phase 1 for every part after the databases: reassemble, bound and decode it, and check its
   * shape. Refused here, before anything is replaced: a payload that does not parse, a bound, a
   * payload a later step reads as an object that is not one, an artifact whose content is not a
   * string, and a secret the vault cannot take. A part the later step would pass over (an
   * undeclared portable directory, no `files`) is passed over here, as before.
   */
  private prepareRest(chunksByType: Record<MigrationChunkType, Array<{ meta: MigrationChunkMeta; data: Buffer }>>): PreparedRest {
    const malformed = (what: string): Error => new Error(`Refusing to restore: the ${what} in the bundle is malformed — import aborted before anything was replaced.`);
    const decode = (data: Buffer): unknown => JSON.parse(data.toString('utf-8'));

    const config = chunksByType.config.map(({ meta, data }) => {
      const fields = asObject(decode(data));
      if (!fields) throw malformed('config');
      return { meta, fields };
    });

    const artifacts = chunksByType.artifacts.map(({ meta, data }) => {
      const bundle = asObject(decode(data));
      const files = asObject(bundle?.['files']);
      const index = bundle?.['index'];
      if (!Array.isArray(index) || !files) throw malformed('artifacts');
      // The content of an id the restore writes must be a string: `writeFileSync` throws on most else.
      if (Object.entries(files).some(([id, content]) => ARTIFACT_ID.test(id) && typeof content !== 'string')) throw malformed('artifacts');
      return { meta, index: index as unknown[], files };
    });

    // Memory and merge ledgers: reassembly + decode + parse holds several copies of the payload
    // at once. MAX_TOTAL_BYTES (500 MiB) bounds the whole transfer, not this one bundle, so bound
    // it here: a real memory tree is scopes × 4 × MAX_MEMORY_FILE_BYTES, i.e. 64 MiB already
    // allows 64 scope directories. The exporter splits an oversized bundle into `<name>:partN`.
    const filesBundle = (chunks: Array<{ meta: MigrationChunkMeta; data: Buffer }>, label: string): { meta: MigrationChunkMeta; files: Record<string, unknown> | null } | null => {
      if (chunks.length === 0) return null;
      const totalBytes = chunks.reduce((n, c) => n + c.data.length, 0);
      if (totalBytes > MAX_MEMORY_BUNDLE_BYTES) {
        throw new Error(`${label} bundle too large: ${String(totalBytes)} > ${String(MAX_MEMORY_BUNDLE_BYTES)}`);
      }
      const bundle = asObject(decode(reassemble(chunks)));
      if (!bundle) throw malformed(label.toLowerCase());
      return { meta: chunks[0]!.meta, files: asObject(bundle['files']) };
    };
    const memory = filesBundle(chunksByType.memory, 'Memory');
    const sweeps = this.prepareLedgers(chunksByType.sweeps, filesBundle);
    // Bound the ledger FILE COUNT, not only the bytes. A minimal entry costs ~43 bytes, so the
    // byte cap alone permits ~1.4M files — each one a separate write, and each one then
    // copied + SHA-256'd + manifested by every future backup, which would brick the
    // backup path from a single import.
    if (sweeps?.files) {
      const fileCount = Object.keys(sweeps.files).length;
      if (fileCount > MAX_MERGE_LEDGERS) {
        throw new Error(`Too many merge ledgers: ${String(fileCount)} > ${String(MAX_MERGE_LEDGERS)}`);
      }
    }

    // Portable directories, grouped BY DIRECTORY, not per chunk: `splitIntoChunks` turns a bundle
    // over MAX_CHUNK_BYTES into `workspace:part0`, `workspace:part1`, …, and one of those parts
    // alone does not parse.
    const portableByDir = new Map<string, Array<{ meta: MigrationChunkMeta; data: Buffer }>>();
    for (const c of chunksByType.portable_dir) {
      const base = c.meta.name.split(':')[0]!;
      portableByDir.set(base, [...(portableByDir.get(base) ?? []), c]);
    }
    const portable: PreparedRest['portable'] = [];
    for (const parts of portableByDir.values()) {
      // Sum the REASSEMBLED payload, not individual chunks: `encryptChunk` already caps each
      // chunk at MAX_CHUNK_BYTES, so a per-chunk sum could never reach this limit. The bundle is
      // base64, so the ceiling is expressed on the encoded size the importer holds in memory.
      const totalBytes = parts.reduce((n, c) => n + c.data.length, 0);
      if (totalBytes > this.portableBundleMaxBytes) {
        throw new Error(`Portable directory bundle too large: ${String(totalBytes)} > ${String(this.portableBundleMaxBytes)}`);
      }
      const bundle = asObject(decode(reassemble(parts)));
      if (!bundle) throw malformed('portable directory');
      const dir = bundle['dir'];
      const files = asObject(bundle['files']);
      // The directory name comes from the bundle, so it is attacker-shaped: accept only the
      // ones this build declares portable, never whatever the payload asks for.
      if (typeof dir !== 'string' || !GENERIC_PORTABLE_DIRS.includes(dir) || !files) continue;
      const entries = Object.entries(files);
      if (entries.length > MAX_PORTABLE_DIR_ENTRIES) {
        throw new Error(`Too many entries in ${dir}: ${String(entries.length)} > ${String(MAX_PORTABLE_DIR_ENTRIES)}`);
      }
      portable.push({ meta: parts[0]!.meta, dir, entries });
    }

    // Each secret as `restoreSecrets` takes it. What it passes over (an entry without a name or a
    // value) stays passed over; what would make it throw is refused here: a `null` entry, a value
    // the vault cannot encrypt, and a name, scope or TTL its insert cannot take. Without this, that
    // throw came after the swap, with some secrets already written.
    const bindable = (v: unknown): boolean => v === undefined || v === null || typeof v === 'string' || typeof v === 'number';
    const secrets = chunksByType.secrets.map(({ meta, data }) => {
      const list = decode(data);
      if (!Array.isArray(list)) throw malformed('secrets');
      for (const item of list) {
        if (item === null) throw malformed('secrets');
        if (typeof item !== 'object') continue;
        const { name, value, scope, ttlMs, googleMailboxRemoved } = item as Record<string, unknown>;
        if (!name || !value) continue;
        if (typeof value !== 'string' || !bindable(name) || !bindable(ttlMs)) throw malformed('secrets');
        if (googleMailboxRemoved !== undefined && typeof googleMailboxRemoved !== 'boolean') throw malformed('secrets');
        if (scope !== undefined && scope !== null && !(typeof scope === 'string' && Object.hasOwn(SECRET_SCOPES, scope))) throw malformed('secrets');
      }
      return { meta, secrets: list as ExportedSecret[], data };
    });

    return { config, artifacts, memory, sweeps, portable, secrets };
  }

  /**
   * The merge ledgers. Raw, as before. In plaintext form (4.6) the payload is framed like a
   * plaintext store's; every contact cell not listed as failed on the source is re-encrypted
   * under engine.db's key here, and the re-encrypted bundle must be exactly as large as the raw
   * form the source declared, and within the cap. A refusal comes before any database is swapped.
   */
  private prepareLedgers(
    chunks: Array<{ meta: MigrationChunkMeta; data: Buffer }>,
    raw: (chunks: Array<{ meta: MigrationChunkMeta; data: Buffer }>, label: string) => { meta: MigrationChunkMeta; files: Record<string, unknown> | null } | null,
  ): PreparedRest['sweeps'] {
    const first = chunks.find(c => !c.meta.name.includes(':part') || c.meta.name.endsWith(':part0'));
    if (first?.meta.ledgerForm !== 'plain') return raw(chunks, 'Merge-ledger');
    const malformed = (): Error => new Error('Refusing to restore: the plaintext merge ledgers in the bundle are malformed — import aborted before anything was replaced.');
    const totalBytes = chunks.reduce((n, c) => n + c.data.length, 0);
    if (totalBytes > MAX_MEMORY_BUNDLE_BYTES) {
      throw new Error(`Merge-ledger bundle too large: ${String(totalBytes)} > ${String(MAX_MEMORY_BUNDLE_BYTES)}`);
    }
    const payload = reassemble(chunks);
    try {
      const { header, body } = decodePlainPayload(payload, 'merge ledgers', isListedLedgerCell);
      let bundle: Record<string, unknown> | null;
      try { bundle = asObject(JSON.parse(body.toString('utf-8'))); } catch { throw malformed(); }
      const files = asObject(bundle?.['files']);
      if (!files) throw malformed();
      const key = deriveEngineEncKey(this.vaultKey);
      try {
        const { files: reencrypted, counts } = reencryptLedgers(files, header, { key });
        const size = Buffer.byteLength(JSON.stringify({ files: reencrypted }), 'utf-8');
        if (size !== first.meta.ledgerRawBytes) {
          throw new Error(`Refusing to restore merge ledgers: re-encrypted they take ${String(size)} bytes, the source declared ${String(first.meta.ledgerRawBytes)} — import aborted before anything was replaced.`);
        }
        if (size > MAX_MEMORY_BUNDLE_BYTES) {
          throw new Error(`Merge-ledger bundle too large: ${String(size)} > ${String(MAX_MEMORY_BUNDLE_BYTES)}`);
        }
        return { meta: first.meta, files: reencrypted, columns: { what: 'merge ledgers', path: 'plain', ...counts } };
      } finally {
        zeroize(key);
      }
    } finally {
      if (chunks.length > 1) payload.fill(0);
    }
  }

  /**
   * Phase 1 for the destination: what it holds where the parts after the databases go. Refused
   * here: a link or file where sweeps/ or a portable directory belongs, a workspace root that
   * cannot be opened, and a flat profile step 6b would refuse. The steps that write ask the
   * directory checks again, for what changed in between.
   */
  private checkDestination(rest: PreparedRest): void {
    const at = (rel: string): string => join(this.lynoxDir, rel);

    if (rest.sweeps?.files) {
      refuseUnlessRealDirectory(at('sweeps'), SWEEPS_NOT_A_DIRECTORY);
    }
    for (const { dir } of rest.portable) {
      if (dir === 'workspace') {
        // Defence in depth behind the routes (PRD D7, walker 3), here in phase 1: refused before
        // any database is swapped in, so "nothing was changed" holds. Not by opening the root.
        if (shellIsolation().kind === 'sidecar') throw new Error(importRefusal());
        // Opening the root is what the write step does first; absent, it is made there.
        leaseWorkspaceFor(this.lynoxDir)?.release();
        continue;
      }
      refuseUnlessRealDirectory(at(dir), portableNotADirectory(dir));
    }

    // Step 6b, as a check: the bundle's own top-level `apis/*.json` replace the entries of the
    // same name, so those are not asked.
    if (readEnvAlias('LYNOX_BILLING_TIER')) {
      const replaced = new Set<string>();
      for (const { dir, entries } of rest.portable) {
        if (dir !== 'apis') continue;
        for (const [rel, b64] of entries) {
          if (typeof b64 === 'string' && isPortableDirEntryName(rel) && !rel.includes('/') && rel.endsWith('.json')) replaced.add(rel);
        }
      }
      regateFlatProfiles(at('apis'), 'check', replaced);
    }
  }

  /**
   * Restore secrets into the instance's vault.
   * Decrypts from transfer, re-encrypts with instance's vault key.
   */
  private restoreSecrets(secrets: ExportedSecret[], data: Buffer): number {
    const vaultPath = join(this.lynoxDir, 'vault.db');
    const vault = new SecretVault({ path: vaultPath, masterKey: this.vaultKey });

    try {
      let count = 0;
      for (const secret of secrets) {
        // Validate: skip empty or missing values
        if (!secret.name || !secret.value) continue;

        vault.set(secret.name, secret.value, secret.scope, secret.ttlMs);
        count++;
        if (secret.name === GOOGLE_OAUTH_TOKENS_KEY && typeof secret.googleMailboxRemoved === 'boolean') {
          this.restoreGoogleMailboxRemoved(secret.googleMailboxRemoved);
        }
      }

      return count;
    } finally {
      vault.close();
      // Zeroize plaintext secrets buffer
      data.fill(0);
    }
  }

  /**
   * The owner's removal of the Google mailbox, set to the source's value with the token it belongs
   * to: the mail state is not migrated, and without this a mailbox removed on the source would be
   * attached again by the target's boot. A bundle from an older source carries no value and leaves
   * the target's mark as it is. Best effort: the token is already written.
   */
  private restoreGoogleMailboxRemoved(removed: boolean): void {
    const path = join(this.lynoxDir, 'mail-state.db');
    if (!removed && !existsSync(path)) return;
    let state: MailStateDb | undefined;
    try {
      state = new MailStateDb({ path });
      state.setGoogleMailboxRemoved(removed);
    } catch (err: unknown) {
      process.stderr.write(`[lynox:migration] The removal of the Google mailbox could not be carried over: ${err instanceof Error ? err.name : 'error'}\n`);
    } finally {
      state?.close();
    }
  }

  /**
   * Phase 1 of the database restore: stage every database of the bundle and check it and the
   * database it replaces. Nothing in the data directory is replaced here; if anything fails, every
   * staged copy goes and the error is thrown.
   */
  private stageDatabases(
    chunks: Array<{ meta: MigrationChunkMeta; data: Buffer }>,
    onChunk: (meta: MigrationChunkMeta) => void,
  ): StagedDatabase[] {
    const staged: StagedDatabase[] = [];
    try {
      for (const { meta, data } of chunks) {
        onChunk(meta);
        const copy = this.stageDatabase(meta, data, chunks);
        if (copy) staged.push(copy);
      }
      for (const copy of staged) copy.unreadable = this.drainDestination(copy.baseName, copy.destPath);
    } catch (err: unknown) {
      for (const copy of staged) dropStagedCopy(copy.tmpPath);
      throw err;
    }
    return staged;
  }

  /**
   * The database a staged copy will replace. Its `-wal` and `-shm` belong to the path, not to the
   * file, so a `-wal` left there would be replayed onto the copy. A checkpoint and a close drain it
   * into the old file, and SQLite removes the `-wal` when the last connection closes: one that is
   * still there afterwards means another connection holds the database open, and the restore stops.
   * A `-wal` a crash left on a database nothing opens any more is drained here, not refused.
   * Without a `-wal` there is nothing to replay and no holder to find (the four databases open in
   * WAL mode, and an open connection keeps its `-wal`), so the destination is not opened at all
   * and is replaced as it is.
   * Returns true when SQLite cannot read the file as a database (corrupt, or not a database): that
   * one is moved aside in phase 2. Any failure to open or checkpoint it after that stops the restore.
   */
  private drainDestination(baseName: string, destPath: string): boolean {
    // A directory cannot be renamed over; phase 2 would fail on it after swapping others in.
    if (lstatSync(destPath, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`${baseName} in the data directory is a directory — import aborted.`);
    }
    if (!existsSync(`${destPath}-wal`)) return false;
    // Read-only first: a read-write connection that closes on a file which is no database
    // (SQLITE_NOTADB) deletes the `-wal` beside it, a read-only one leaves it, and that `-wal` is
    // to go aside with the file.
    if (cannotReadAsDatabase(destPath)) return true;
    const db = new Database(destPath);
    try {
      db.pragma('wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }
    if (existsSync(`${destPath}-wal`)) {
      throw new Error(`${baseName} is still open elsewhere — import aborted.`);
    }
    return false;
  }

  /**
   * Stage one SQLite database of the bundle next to the one it replaces (`<db>.migration-tmp`),
   * check its integrity and, for engine.db, re-gate it.
   * Handles multi-part databases (split during export if >8 MB).
   */
  private stageDatabase(
    meta: MigrationChunkMeta,
    data: Buffer,
    allDbChunks: Array<{ meta: MigrationChunkMeta; data: Buffer }>,
  ): StagedDatabase | null {
    // Parse db name — may be "history.db" or "history.db:part0"
    const baseName = meta.name.split(':')[0]!;

    // Defense-in-depth: re-validate DB name (also checked in setManifest)
    if (!ALLOWED_DB_NAMES.has(baseName)) {
      throw new Error(`Disallowed database name: "${baseName}"`);
    }

    // For multi-part: only the first part (part0) is processed, with all parts assembled
    const finalData = stagedImageOf(meta, data, allDbChunks);
    if (finalData === null) return null;

    // Write to temp file and verify integrity; the swap is phase 2's
    const destPath = join(this.lynoxDir, baseName);
    const tmpPath = `${destPath}.migration-tmp`;

    dropStagedCopy(tmpPath);
    writeFileSync(tmpPath, finalData, { mode: FILE_MODE_PRIVATE });

    // Verify SQLite integrity before replacing
    if (!verifySqliteIntegrity(tmpPath)) {
      dropStagedCopy(tmpPath);
      throw new Error(`SQLite integrity check failed for ${baseName} — import aborted.`);
    }

    // The re-gate of step 6 (managed destination only), on the staged copy: the engine.db that
    // lands never carries a migrated custom_endpoint_ack, so a later step that throws cannot
    // leave one behind. If it fails, the staged copy goes and the database in place stays.
    if (baseName === 'engine.db' && readEnvAlias('LYNOX_BILLING_TIER')) {
      try {
        ApiStore.regateMigratedApiConnections(tmpPath, this.vaultKey);
      } catch (err: unknown) {
        dropStagedCopy(tmpPath);
        // The store's own advice is about a data directory; this is a staged copy, now gone.
        const cause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
        const what = cause instanceof Error ? cause.message.split('\n')[0] : String(cause);
        throw new Error(
          `The restored ${baseName} could not be prepared for this instance (${what}); the staged copy was dropped and the ${baseName} in place was not replaced.`,
          { cause: err },
        );
      }
    }

    // How the encrypted columns arrived: a plaintext store carries its counts from the
    // re-encryption; a raw one is counted on the staged copy, read-only.
    let columns: EncryptedColumnsReport | undefined = this.plainCounts.get(baseName);
    if (!columns && isPlainStore(baseName)) {
      columns = { what: baseName, path: 'raw', reencrypted: 0, failedOnSource: 0, carriedUnreadable: countEncryptedPlainColumns(tmpPath, baseName) };
    }

    return { baseName, tmpPath, destPath, unreadable: false, columns };
  }

  /** Counts of the plaintext stores this restore re-encrypted (`prepareStores`), by store. */
  private plainCounts = new Map<string, EncryptedColumnsReport>();

  /**
   * Re-encrypt every `sqlite_db_plain` store under this instance's key, in memory (4.3): join its
   * parts, split its payload, re-encrypt the columns its meta names with a round trip, serialize.
   * Returns each as a single ciphertext entry for the staging the raw path uses. Nothing is
   * written; a refusal leaves the data directory as it was.
   */
  private prepareStores(chunks: Array<{ meta: MigrationChunkMeta; data: Buffer }>): Array<{ meta: MigrationChunkMeta; data: Buffer }> {
    this.plainCounts = new Map();
    // A process that ended between a re-encrypt's `VACUUM INTO` and its cleanup leaves the scratch
    // directory behind (ciphertext only); the next import removes it.
    for (const entry of existsSync(this.lynoxDir) ? readdirSync(this.lynoxDir) : []) {
      if (entry.startsWith('.rekey-')) rmSync(join(this.lynoxDir, entry), { recursive: true, force: true });
    }
    const byStore = new Map<string, Array<{ meta: MigrationChunkMeta; data: Buffer }>>();
    for (const c of chunks) {
      const store = c.meta.name.split(':')[0]!;
      byStore.set(store, [...(byStore.get(store) ?? []), c]);
    }
    const out: Array<{ meta: MigrationChunkMeta; data: Buffer }> = [];
    for (const [store, parts] of byStore) {
      if (!isPlainStore(store)) throw new Error(`Disallowed database name: "${store}"`);
      const first = parts.find(c => !c.meta.name.includes(':part') || c.meta.name.endsWith(':part0'))!;
      // The same list `setManifest` checked before any chunk arrived (the meta is the manifest's),
      // so this cannot refuse what it let through; the refusal's "None of the data was
      // transferred" holds only there, before the chunks.
      const columns = checkPlainColumns(store, first.meta.columns);
      const payload = reassemble(parts);
      try {
        const { header, body } = decodePlainPayload(payload, store, isListedValue);
        const key = store === 'engine.db' ? deriveEngineEncKey(this.vaultKey) : deriveHistoryEncKey(this.vaultKey);
        try {
          const { image, counts } = reencryptImage(body, store, columns, header, { key, scratchDir: this.lynoxDir });
          this.plainCounts.set(store, { what: store, path: 'plain', ...counts });
          out.push({ meta: { ...first.meta, type: 'sqlite_db', name: store, originalSize: image.length, columns: undefined }, data: image });
        } finally {
          zeroize(key);
        }
      } finally {
        // A joined copy holds plaintext the session's cleanup does not reach.
        if (parts.length > 1) payload.fill(0);
      }
    }
    return out;
  }

  /**
   * Restore artifacts (index + content files).
   */
  private restoreArtifacts(index: unknown[], files: Record<string, unknown>): number {
    const artifactsDir = join(this.lynoxDir, 'artifacts');
    mkdirSync(artifactsDir, { recursive: true, mode: DIR_MODE_PRIVATE });

    // Write index
    writeFileSync(join(artifactsDir, 'index.json'), JSON.stringify(index, null, 2), {
      encoding: 'utf-8',
      mode: FILE_MODE_PRIVATE,
    });

    // Write content files with path traversal protection
    for (const [id, content] of Object.entries(files)) {
      // Validate ID format (must match ArtifactStore's SAFE_ID pattern); `prepareRest` refused a
      // bundle where the content of such an id is not a string.
      if (!ARTIFACT_ID.test(id)) continue;
      const filePath = resolve(artifactsDir, `${id}.html`);
      // Defense-in-depth: ensure resolved path is still within artifacts dir
      if (!filePath.startsWith(artifactsDir)) continue;
      writeFileSync(filePath, content as string, {
        encoding: 'utf-8',
        mode: FILE_MODE_PRIVATE,
      });
    }

    return index.length;
  }

  /**
   * Restore the flat-file memory tree (`memory/<scopeDir>/<namespace>.txt`).
   *
   * Both path segments are validated independently against the shapes the
   * exporter can produce, so a hand-crafted bundle cannot write outside the
   * memory directory even before the resolved-path check below. Unrecognised
   * keys are skipped, never coerced.
   *
   * @returns the number of files written
   */
  private restoreMemory(files: Record<string, unknown> | null): number {
    if (!files) return 0;

    const memoryDir = join(this.lynoxDir, 'memory');
    const memoryPrefix = memoryDir + sep;
    let written = 0;

    for (const [key, content] of Object.entries(files)) {
      if (typeof content !== 'string') continue;

      const parsed = parsePortableMemoryKey(key);
      if (!parsed) continue;
      const { scopeDir, fileName } = parsed;

      const scopePath = resolve(memoryDir, scopeDir);
      const filePath = resolve(scopePath, fileName);
      // Defense-in-depth: the resolved path must sit strictly inside memory/.
      // A bare startsWith(memoryDir) would also accept a sibling `memoryEVIL/`.
      if (!filePath.startsWith(memoryPrefix)) continue;

      mkdirSync(scopePath, { recursive: true, mode: DIR_MODE_PRIVATE });
      // Route through the same trim every `Memory` write uses, so a restored file
      // is never larger than one the store could have produced itself —
      // `loadScoped` reads it whole into the model's context. Parity, not a hard
      // cap: `trimMemoryContent` cannot shrink a single line, and neither can
      // `Memory`, so a one-line giant stays possible on both paths.
      writeFileSync(filePath, trimMemoryContent(content), { encoding: 'utf-8', mode: FILE_MODE_PRIVATE });
      written++;
    }

    return written;
  }

  /**
   * Restore the merge ledgers. Their bounds (bytes, file count) are checked in `prepareRest`,
   * before any database is replaced.
   */
  private restoreSweeps(files: Record<string, unknown> | null): number {
    if (!files) return 0;

    const sweepsDir = join(this.lynoxDir, 'sweeps');
    const sweepsPrefix = sweepsDir + sep;

    // A bundle arrives from another machine and its contents are attacker-shaped in the
    // threat model this importer already assumes. Two symlink shapes defeat a purely
    // lexical path check, so both are closed before anything is written:
    //   1. `sweeps/` ITSELF a symlink — `resolve()` is lexical and `mkdirSync(recursive)`
    //      no-ops on an existing link, so every ledger would land outside the data dir
    //      while `startsWith(sweepsPrefix)` still passed. Phase 1 refuses it first.
    //   2. an individual `merge-*.json` already a symlink — `writeFileSync` opens
    //      O_CREAT|O_TRUNC, which FOLLOWS, so bundle content would overwrite the target.
    refuseUnlessRealDirectory(sweepsDir, SWEEPS_NOT_A_DIRECTORY);

    let written = 0;

    for (const [fileName, content] of Object.entries(files)) {
      if (typeof content !== 'string') continue;
      // The writer's own name shape, which admits a basename only — so a crafted
      // bundle cannot smuggle `../` or an absolute path through this key.
      if (!isMergeLedgerFileName(fileName)) continue;

      // The filename says "merge ledger"; that is not evidence the payload is one. The
      // export doc-comment claims sweep/archive ledgers are deliberately not carried, and
      // enforcing that on the NAME alone leaves a `phase: 'archive'` body importable under
      // a `merge-*.json` name — which `subject-sweep --rollback` then dispatches on by
      // name. Cheap to close, so close it.
      let parsed: unknown;
      try { parsed = JSON.parse(content); } catch { continue; }
      const led = parsed as { version?: unknown; phase?: unknown };
      if (led?.version !== 1 || led.phase !== 'merge') continue;

      const filePath = resolve(sweepsDir, fileName);
      // Defense-in-depth, exactly as the memory restore does it: the resolved path must
      // sit strictly inside sweeps/. A bare startsWith would also accept `sweepsEVIL/`.
      if (!filePath.startsWith(sweepsPrefix)) continue;

      mkdirSync(sweepsDir, { recursive: true, mode: DIR_MODE_PRIVATE });
      // Drop any existing entry rather than truncating it: `writeFileSync` follows a
      // symlink, so writing onto one would put bundle content into its target. unlink
      // removes the LINK, and 'wx' then refuses to follow anything raced in afterwards.
      try { unlinkSync(filePath); } catch { /* not there — the normal case */ }
      writeFileSync(filePath, content, { encoding: 'utf-8', mode: FILE_MODE_PRIVATE, flag: 'wx' });
      written++;
    }

    return written;
  }

  /**
   * Restore one generic portable directory. Every guard the sweeps restore earned from an
   * adversarial round applies here too, for the same reasons: the bundle comes from another
   * machine, `writeFileSync` follows symlinks, `resolve()` is purely lexical, and
   * `mkdirSync(recursive)` no-ops on an existing link.
   */
  private restorePortableDir(dir: string, entries: Array<[string, unknown]>, skipped: string[], profileFiles: Array<{ file: string; id: string | null }>): number {
    if (dir === 'workspace') return this.restoreWorkspace(entries, skipped);

    const root = join(this.lynoxDir, dir);
    const rootPrefix = root + sep;
    refuseUnlessRealDirectory(root, portableNotADirectory(dir));

    // The root itself, once — the per-segment walk below deliberately does NOT use
    // `recursive`, so it cannot create a chain through a link, and therefore cannot create
    // the root either.
    mkdirSync(root, { recursive: true, mode: DIR_MODE_PRIVATE });

    // Managed destination: a profile file's custom_endpoint_ack is not inherited (see step 6 of
    // `restore`), so it is left out of what is written rather than removed after the fact.
    const regate = dir === 'apis' && Boolean(readEnvAlias('LYNOX_BILLING_TIER'));

    let written = 0;
    for (const [rel, b64] of entries) {
      if (typeof b64 !== 'string') continue;
      if (!isPortableDirEntryName(rel)) continue;

      const filePath = resolve(root, rel);
      if (!filePath.startsWith(rootPrefix)) continue;

      // EVERY ancestor, not just the immediate parent. `resolve()` is lexical and
      // `existsSync` FOLLOWS links, so checking only `dirname(filePath)` misses a link one
      // level up: with `apis/sub` a symlink, the key `sub/deeper/pwn.txt` resolves to a
      // path that still starts with the root, and `mkdirSync(recursive)` then creates
      // `deeper` THROUGH the link and the write lands outside the data dir. Entries are
      // written in object order, so an earlier entry could also plant the link the next
      // one walks through — hence the check runs per entry, not once up front.
      const segments = rel.split('/');
      let cursor = root;
      let ancestorEscape = false;
      for (const segment of segments.slice(0, -1)) {
        cursor = join(cursor, segment);
        let st;
        try { st = lstatSync(cursor); } catch { st = null; }   // absent — mkdir will create it
        if (st && !st.isDirectory()) { ancestorEscape = true; break; }
        if (!st) mkdirSync(cursor, { mode: DIR_MODE_PRIVATE });
      }
      if (ancestorEscape) continue;

      // unlink first, then 'wx': writeFileSync opens O_CREAT|O_TRUNC and FOLLOWS a symlink,
      // so writing onto one would put bundle content into its target.
      let content: Buffer = Buffer.from(b64, 'base64');
      // The files the import reads: `*.json` directly in apis/.
      const isProfileFile = dir === 'apis' && dirname(filePath) === root && rel.endsWith('.json');
      if (regate && isProfileFile) content = withoutEndpointAck(content);

      try { unlinkSync(filePath); } catch { /* not there — the normal case */ }
      try {
        writeFileSync(filePath, content, { mode: FILE_MODE_PRIVATE, flag: 'wx' });
      } catch { continue; } // raced, or the parent vanished
      written++;
      if (isProfileFile) profileFiles.push({ file: rel, id: profileIdIn(content) });
    }
    return written;
  }

  /**
   * The workspace bundle, written through the root's anchor: the root may live outside the data
   * dir. Every file is staged inside the root and then renamed over its target, so a link on the
   * way is refused and a link at the target is replaced, never written through; files the
   * bundle does not carry stay. An entry whose path the root cannot take as a file — a file or
   * a link where a directory belongs, a directory where the file goes, or a path the bundle
   * also uses as a directory — is skipped and named, as the by-name import did per entry.
   */
  private restoreWorkspace(entries: Array<[string, unknown]>, skipped: string[]): number {
    // Defence in depth behind the manifest route and the check on the assembled bundles: in shell
    // sidecar mode nothing is staged into the shared tree (PRD D7, walker 3).
    if (shellIsolation().kind === 'sidecar') throw new Error(importRefusal());
    const lease = leaseWorkspaceFor(this.lynoxDir, { create: true });
    if (lease === null) throw new Error('Refusing to restore workspace: the workspace root could not be made.');
    try {
      const anchor = lease.access.anchor;
      const fileKeys = new Set<string>();
      const dirKeys = new Set<string>();
      const accepted: Array<[string, string]> = [];
      // What the target holds at a path, asked once. Below an absent directory nothing is asked:
      // the stage makes it fresh, and the primitive cannot walk into what is not there.
      const onTarget = new Map<string, 'absent' | 'dir' | 'other'>();
      const kindOf = (rel: string): 'absent' | 'dir' | 'other' => {
        let kind = onTarget.get(rel);
        if (kind === undefined) {
          const st = statEntry(anchor, rel);
          kind = st === null ? 'absent' : st.type === 'dir' ? 'dir' : 'other';
          onTarget.set(rel, kind);
        }
        return kind;
      };
      const takes = (rel: string): boolean => {
        const parts = rel.split('/');
        // A name the file system would store as other bytes (a lone surrogate) or refuse (over 255
        // bytes) is skipped here: in the stage it would fail the whole set, possibly mid-commit.
        if (parts.some(part => Buffer.from(part, 'utf8').toString('utf8') !== part || Buffer.byteLength(part, 'utf8') > 255)) return false;
        const prefixes = parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('/'));
        // A file the bundle already placed on the way, at any depth: asked before the target is,
        // because an absent directory below ends the walk early.
        if (prefixes.some(prefix => fileKeys.has(prefix))) return false;
        for (const prefix of prefixes) {
          const kind = kindOf(prefix);
          if (kind === 'absent') return !dirKeys.has(rel);   // everything below is made fresh
          if (kind !== 'dir') return false;
        }
        if (dirKeys.has(rel)) return false;
        return kindOf(rel) !== 'dir';
      };
      for (const [rel, b64] of entries) {
        if (typeof b64 !== 'string') continue;
        if (!isPortableDirEntryName(rel)) continue;
        let ok: boolean;
        try { ok = takes(rel); } catch { ok = false; }   // a link on the way: refused by the anchor
        if (!ok) { skipped.push(`workspace/${rel}`); continue; }
        fileKeys.add(rel);
        const parts = rel.split('/');
        for (let i = 1; i < parts.length; i++) dirKeys.add(parts.slice(0, i).join('/'));
        accepted.push([rel, b64]);
      }
      if (accepted.length === 0) return 0;
      removeStaleStages(anchor, '');
      const source = function* (): Iterable<StageEntry> {
        for (const [rel, b64] of accepted) yield { rel, data: Buffer.from(b64, 'base64') };
      };
      const staged = stageIn(anchor, '', source(), { fileMode: FILE_MODE_PRIVATE, dirMode: DIR_MODE_PRIVATE });
      staged.commit();
      return staged.files;
    } finally {
      lease.release();
    }
  }

  /**
   * Apply sanitized config values (merge into existing config, don't replace).
   */
  private restoreConfig(imported: Record<string, unknown>): void {
    const configPath = join(this.lynoxDir, 'config.json');

    // Defense-in-depth: re-validate imported fields against allowlist
    // Even though the exporter already filters, a crafted bundle could contain anything
    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(imported)) {
      if (SAFE_CONFIG_FIELDS.has(key)) {
        sanitized[key] = value;
      }
    }

    if (Object.keys(sanitized).length === 0) return;

    let existing: Record<string, unknown> = {};
    if (existsSync(configPath)) {
      try {
        existing = JSON.parse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
      } catch { /* start fresh */ }
    }

    // Merge: imported safe fields win for overlapping keys
    const merged = { ...existing, ...sanitized };

    writeFileSync(configPath, JSON.stringify(merged, null, 2), {
      encoding: 'utf-8',
      mode: FILE_MODE_PRIVATE,
    });
  }
}

