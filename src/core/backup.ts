/**
 * Backup manager — bulletproof backup and restore for ~/.lynox/.
 *
 * Uses VACUUM INTO for crash-safe SQLite copies, recursive directory copy
 * for Knowledge Graph, and optional AES-256-GCM encryption.
 *
 * All operations are designed to be safe during concurrent lynox operation.
 */

import { accessSync, closeSync, type Dirent, type Stats, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, statfsSync, statSync, readdirSync, copyFileSync, rmSync, readFileSync, writeFileSync, writeSync, renameSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { snapshotSqlite } from './sqlite-snapshot.js';
import { backupCheckDir, computeFileChecksum, STALE_CHECK_MS, sweepStaleChecks, computeManifestChecksum, verifyBackup } from './backup-verify.js';
import { canonicalMac, canonicalMacMatches, deriveBackupKey, deriveListProofKey, deriveManifestKey, encryptFile, decryptBuffer, isEncryptedBackupBuffer, manifestMac, manifestMacMatches } from './backup-crypto.js';
import type { BackupFileEntry, VerifyResult } from './backup-verify.js';
import { BACKUP_LIST_PROOF_FILE, BACKUP_LIST_PROOF_TMP, BACKUP_SQLITE_DBS, BACKUP_COPY_DIRS, BACKUP_COPY_FILES } from './data-dir-inventory.js';
import { leaseWorkspaceFor } from './workspace-access.js';
import { WorkspaceRootError } from './workspace-root.js';
import { shellIsolation, type ShellIsolation } from './shell-isolation.js';
import { OMITTED_SIDECAR, restoreRefusal } from './sidecar-refusals.js';
import { erasureFailedInFile, erasureOpenInFile, erasureStampInFile, storeErasureBackupRefusal, storeErasureRestoreRefusal } from './containment-erasure.js';
import { RESTORE_STAMPED_REFUSAL, STAMP_HOLDING_DBS, stampedDataInDbBytes, type StampHoldingDb } from './stamped-presence.js';
import { stampedArtifactsDir } from './stamped-paths.js';
import { stampedLeftOutOf, stripStampedFromCopy, type StampedCopyStore, type StampedLeftOut } from './stamped-copy.js';
import { containedLeftOutAny, containedLeftOutOf, ledgersInDir, NO_CONTAINED_LEFT_OUT, reportIdsInDir, stripContainedFromCopies, type ContainedLeftOut } from './contained-copy.js';
import { isErrorTextReducedForProcess, processErrorText } from './error-egress.js';
import { oneLineForLog } from './profile-value-shape.js';

/**
 * `: <reason>` for a log line about a failed backup or upload, or nothing while the process
 * reduces error text (an exact connection is held). The reason can quote a workspace file name
 * and, for an upload, Google's answer, so it is put on one line: a file name with a line break in
 * it does not write a log line of its own.
 */
export function backupFailureDetail(reason: string | undefined, fallback: string): string {
  return isErrorTextReducedForProcess() ? '' : `: ${oneLineForLog(reason ?? fallback, 1000)}`;
}

/**
 * At startup: when the version in `versionFile` differs from `currentVersion`, take the
 * pre-update backup (which also applies the retention period, see `backupBeforeUpdate`), then
 * record the current version. An unknown current version does neither. A backup that fails
 * leaves the recorded version as it was, so the next start takes it again instead of moving on
 * without a way back.
 */
export async function backupOnVersionChange(
  manager: Pick<BackupManager, 'backupBeforeUpdate'>,
  versionFile: string,
  currentVersion: string,
  log: (line: string) => void,
): Promise<void> {
  if (currentVersion === 'unknown') return;
  const lastVersion = existsSync(versionFile) ? readFileSync(versionFile, 'utf-8').trim() : null;
  if (lastVersion && lastVersion !== currentVersion) {
    log(`[lynox] Version changed (${lastVersion} → ${currentVersion}) — creating pre-update backup...\n`);
    const result = await manager.backupBeforeUpdate(lastVersion);
    if (result.success) {
      log(`[lynox] Pre-update backup created: ${result.path}\n`);
      if (result.pruned > 0) log(`[lynox] Removed ${String(result.pruned)} backup(s) older than the retention period\n`);
    } else {
      log(`[lynox] Pre-update backup failed${backupFailureDetail(result.error, 'unknown')}; the next start tries again\n`);
      return;
    }
  }
  writeFileSync(versionFile, currentVersion, { mode: 0o600 });
}

export { OMITTED_SIDECAR };
import { releaseRestoreLock, restoreLockCode, restoreLockRefusal, takeRestoreLock } from './restore-lock.js';
export { IMPORT_REFUSED_FOR_RESTORE, IMPORT_RUNNING, RESTORE_REFUSED_FOR_IMPORT, RESTORE_RUNNING } from './restore-lock.js';
import { closeAnchor, copyOut, FOLD_PROBE_NAME, isRestoreStageName, isStageName, listDir, namesFoldAt, openAnchor, removeStaleStages, stageIn, statEntry, unlinkAt, WorkspaceAccessError, type StageEntry, type StagedWrite, type WorkspaceAnchor } from './workspace-fd.js';

/**
 * The inventory row the workspace root serves. The root may live outside the data dir, so it is
 * copied out of and staged into its anchor (`workspace-access.ts`), never joined onto the data
 * dir; in the archive its files keep the `workspace/` prefix, so a backup taken before the root
 * moved restores the same way.
 */
const WORKSPACE = 'workspace';
const WORKSPACE_PREFIX = `${WORKSPACE}/`;

/**
 * Whether a manifest entry names a path a restore may join onto the backup and the data dir:
 * relative, and every component a plain name. Checked per component, not on the resolved
 * target: `memory/../workspace/x` resolves inside the data dir and still leaves its own
 * entry, past the workspace root's anchor that only takes `workspace/…`.
 */
export function isRestorableEntryPath(path: unknown): path is string {
  if (typeof path !== 'string' || path.includes('\0')) return false;
  // The empty component also refuses '' and an absolute path, whose first component is empty.
  return path.split('/').every(part => part.length > 0 && part !== '.' && part !== '..');
}

/** The first entry whose path a restore must not use, or null when every one is plain. */
function unrestorableEntry(files: unknown): string | null {
  if (!Array.isArray(files)) return '(files is not a list)';
  for (const entry of files as Array<{ path?: unknown } | null>) {
    const path = entry?.path;
    if (!isRestorableEntryPath(path)) return JSON.stringify(path) ?? String(path);
  }
  return null;
}

/**
 * Why an entry of the backup must not be read, or null. Every component below the backup folder is
 * asked with `lstat`: a link there would lead the read, and the verify pass that reports sizes, to
 * a file outside the backup. The backup folder itself may be a link (a backups dir moved elsewhere).
 * A missing component is not this check's to report: the verify pass names it. Any other failure
 * to ask refuses: what cannot be checked is not read.
 */
export function backupSourceProblem(backupPath: string, entry: Pick<BackupFileEntry, 'path' | 'type'>): string | null {
  return sourceProblem(backupPath, entry)?.text ?? null;
}

/** {@link backupSourceProblem}, with `unchecked` when the reason is that a component could not be asked. */
function sourceProblem(backupPath: string, entry: Pick<BackupFileEntry, 'path' | 'type'>): { text: string; unchecked: boolean } | null {
  const shownAs = (text: string): { text: string; unchecked: boolean } => ({ text, unchecked: false });
  const parts = entry.path.split('/');
  let at = backupPath;
  for (let i = 0; i < parts.length; i++) {
    at = join(at, parts[i] as string);
    const shown = parts.slice(0, i + 1).join('/');
    let st;
    try {
      st = lstatSync(at);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      return { text: `${shown} could not be checked inside the backup (${typeof code === 'string' ? code : 'unknown error'})`, unchecked: true };
    }
    if (st.isSymbolicLink()) return shownAs(`${shown} is a link inside the backup`);
    const last = i === parts.length - 1;
    if (!last || entry.type === 'directory') {
      if (!st.isDirectory()) return shownAs(`${shown} is not a folder inside the backup`);
    } else if (!st.isFile()) {
      return shownAs(`${shown} is not a plain file inside the backup`);
    }
  }
  return null;
}

/**
 * The largest `manifest.json` a `BackupManager` writes and reads from its backups folder. One value
 * on both sides: `createBackup`
 * refuses by name to write a larger one, so no backup reports success that a restore would then
 * refuse. Generous, because no backup limits how many files it holds: the largest manifest
 * measured (937 entries, 195'189 bytes, about 210 bytes an entry) fits more than 300 times, about
 * 320'000 entries. It bounds what a file planted in the backups folder costs in memory: the
 * restore, the verify, the list and prune read the whole manifest.
 */
export const MANIFEST_MAX_BYTES = 64 * 1024 * 1024;

/** What `createBackup` says when the manifest it built is over its bound; nothing is kept. */
function manifestOverBound(bytes: number, max: number): string {
  return `The backup's file list (manifest.json) would be ${String(bytes)} bytes, over the bound of ${String(max)} bytes — no backup was written`;
}

/**
 * A backup's `manifest.json`, read without following a link: it is read before any entry, and by
 * the list, whose answer carries its fields — a link would lead that read to a file of this machine.
 */
type ManifestRead = { ok: true; raw: Buffer } | { ok: false; why: 'missing' | 'link' | 'too-large' | 'not-file' | 'unreadable' };
function readManifestFile(manifestPath: string, max: number): ManifestRead {
  let fd: number;
  try {
    // As the list's proof file is opened: a link fails the open (`O_NOFOLLOW`), and a FIFO is not
    // waited on (`O_NONBLOCK`); only a plain file is read, up to the size it had at the open.
    fd = openSync(manifestPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { ok: false, why: code === 'ENOENT' ? 'missing' : code === 'ELOOP' ? 'link' : 'unreadable' };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { ok: false, why: 'not-file' };
    // Refused by the size at the open, before a buffer of that size exists: a sparse file would
    // otherwise allocate its whole size in memory. `createBackup` holds the same bound.
    if (st.size > max) return { ok: false, why: 'too-large' };
    const buf = Buffer.alloc(st.size);
    let length = 0;
    for (let n = 1; n > 0 && length < buf.length; length += n) n = readSync(fd, buf, length, buf.length - length, length);
    return { ok: true, raw: buf.subarray(0, length) };
  } catch {
    return { ok: false, why: 'unreadable' };
  } finally {
    closeSync(fd);
  }
}

/** Whether a folder has a `manifest.json` that could not be read for want of access or an I/O error. */
function manifestUnreadable(dir: string): boolean {
  const read = readManifestFile(join(dir, 'manifest.json'), MANIFEST_MAX_BYTES);
  return !read.ok && read.why === 'unreadable';
}

/** What the restore and the verify say about a `manifest.json` they could not take. */
function manifestRefusal(why: 'missing' | 'link' | 'too-large' | 'not-file' | 'unreadable', max: number): string {
  if (why === 'link') return 'manifest.json is a link inside the backup';
  if (why === 'too-large') return `manifest.json is larger than ${String(max)} bytes`;
  return 'Invalid manifest.json';
}

/**
 * The first entry `backupSourceProblem` refuses, as its reason, or null. A reason that is only a
 * component that could not be asked (`unchecked`) gives way to a later one that is shown.
 */
function backupSourceRefusal(backupPath: string, files: readonly BackupFileEntry[]): { text: string; unchecked: boolean } | null {
  let first: { text: string; unchecked: boolean } | null = null;
  for (const entry of files) {
    const problem = sourceProblem(backupPath, entry);
    if (problem === null) continue;
    if (!problem.unchecked) return problem;
    first ??= problem;
  }
  return first;
}

/**
 * Read a backup file once and check THOSE bytes against its entry. The restore verifies the
 * archive first and stages it later, with the safety backup in between; a file swapped in that
 * window would be copied unchecked if it were read again by name. In an encrypted backup every
 * file must be ciphertext: a plaintext one needs no key to plant.
 */
function readEntryBytes(srcFile: string, entry: BackupFileEntry, encrypted: boolean): Buffer {
  let raw: Buffer;
  try {
    // Opened as `readManifestFile` opens: a link set after `backupSourceProblem` ran fails the open
    // (ELOOP), and a FIFO swapped in is not waited on (`O_NONBLOCK`) — a wait here would hold the
    // whole process. Only a file of the entry's size is read, and only up to that size, so a larger
    // one costs no buffer of its size; the checksum below is over exactly the bytes read. The size
    // also turns away a FIFO or a device (size 0) for any entry that is not empty, and an empty
    // entry reads nothing; a folder fails the read. So no separate `isFile` is asked here.
    const fd = openSync(srcFile, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (st.size !== entry.size_bytes) throw new Error('not the file that was verified');
      const buf = Buffer.alloc(st.size);
      let length = 0;
      for (let n = 1; n > 0 && length < buf.length; length += n) n = readSync(fd, buf, length, buf.length - length, length);
      raw = buf.subarray(0, length);
    } finally {
      closeSync(fd);
    }
  } catch {
    // The verify pass found it; gone now means changed, not "skip it and report success".
    throw new Error(`Backup file changed after it was verified — refusing to restore: ${entry.path}`);
  }
  if (raw.length !== entry.size_bytes || createHash('sha256').update(raw).digest('hex') !== entry.checksum_sha256) {
    throw new Error(`Backup file changed after it was verified — refusing to restore: ${entry.path}`);
  }
  if (encrypted && !isEncryptedBackupBuffer(raw)) {
    throw new Error(`Backup is encrypted but holds a file that is not — refusing to restore: ${entry.path}`);
  }
  return raw;
}

/** Metadata stored alongside every backup. */
export interface BackupManifest {
  version: string;
  created_at: string;
  lynox_dir: string;
  encrypted: boolean;
  files: BackupFileEntry[];
  checksum: string;
  /**
   * What the backup left out by design. `workspace: 'omitted-sidecar'`: made in shell sidecar
   * mode, where the engine does not walk the shared workspace tree (`copyWorkspaceOut`). Absent
   * means everything was covered, as in every backup made before this field existed. Covered by
   * the MAC like every field but `auth`, so it is authenticated only when `auth` is present.
   *
   * `stamped_left_out`: how many stamped collections (`tables`) and keyword cards (`cards`), what a
   * chat wrote after reading through a store connection, the backup left out of its copies of
   * `datastore.db` and `engine.db` (`stamped-copy.ts`). Written only when either is above 0.
   *
   * `contained_left_out`: what the backup left out of its copies of what the contained sinks erase
   * for a contained chat or bulk run (`contained-copy.ts`), counts only. Written only when any is above 0.
   */
  coverage?: { workspace?: typeof OMITTED_SIDECAR | undefined; stamped_left_out?: StampedLeftOut | undefined; contained_left_out?: ContainedLeftOut | undefined } | undefined;
  /**
   * Proof of origin: an HMAC over the rest of the manifest, keyed from the vault key. Written by
   * every engine that has a vault key, encrypted backup or not. The manifest carries every file's
   * checksum, so the MAC covers the files' bytes as well as their list and the `encrypted` flag.
   */
  auth?: { alg: 'hmac-sha256'; mac: string } | undefined;
}

/**
 * Whether a backup's origin could be shown before a restore. `verified`: its MAC matches this
 * vault key. `none`: it carries no MAC (made before backups were signed, or the MAC was removed).
 * `mismatch`: it carries one that does not match (changed, or made under another vault key).
 * `no-key`: this engine has no vault key to check with.
 */
export type BackupProvenance = 'verified' | 'none' | 'mismatch' | 'no-key';

/**
 * A backup as `listBackups` shows it (`GET /api/backups` leaves `files` out unless `?files=1` asks).
 * `file_count` and `total_bytes` sum up the manifest's `files`, so a reader that needs only the
 * totals does not have to walk the list.
 */
export type BackupListEntry = BackupManifest & {
  backup_id: string;
  provenance: BackupProvenance;
  file_count: number;
  total_bytes: number;
};

/** The list's file of kept answers is read only below this size; a larger one is not trusted to be ours. */
const LIST_PROOF_MAX_BYTES = 1024 * 1024;

type KeptProvenance = { digest: string; provenance: BackupProvenance };

/**
 * The entries of the list's file of kept answers, or null when the file is not one this vault key
 * wrote: wrong shape, other version, or a MAC that does not match. An entry of a shape this code
 * does not write is left out. `no-key` is never kept (without a key nothing is), so it is refused.
 */
function readListProof(value: unknown, key: Buffer): Map<string, KeptProvenance> | null {
  if (typeof value !== 'object' || value === null) return null;
  const { v, entries, mac } = value as { v?: unknown; entries?: unknown; mac?: unknown };
  if (v !== 1 || typeof mac !== 'string' || !/^[0-9a-f]{64}$/.test(mac)) return null;
  if (typeof entries !== 'object' || entries === null || Array.isArray(entries)) return null;
  if (!canonicalMacMatches({ v, entries }, mac, key)) return null;
  const out = new Map<string, KeptProvenance>();
  for (const [name, entry] of Object.entries(entries as Record<string, unknown>)) {
    const { digest, provenance } = (typeof entry === 'object' && entry !== null ? entry : {}) as { digest?: unknown; provenance?: unknown };
    // A digest is only ever compared for equality with a sha256 the list just computed.
    if (typeof digest !== 'string') continue;
    if (provenance !== 'verified' && provenance !== 'none' && provenance !== 'mismatch') continue;
    out.set(name, { digest, provenance });
  }
  return out;
}

/** The totals of a manifest's `files`; an entry without a usable size counts as 0 bytes. */
function fileTotals(files: unknown): { file_count: number; total_bytes: number } {
  if (!Array.isArray(files)) return { file_count: 0, total_bytes: 0 };
  let total = 0;
  for (const f of files as unknown[]) {
    const size = typeof f === 'object' && f !== null ? (f as { size_bytes?: unknown }).size_bytes : undefined;
    if (typeof size === 'number' && Number.isFinite(size) && size > 0) total += size;
  }
  return { file_count: files.length, total_bytes: total };
}

export interface RestoreOptions {
  /**
   * Restore although the backup's origin is not shown. Every restore path needs a way to say this
   * (the HTTP route, the web UI, this API), or old backups and backups of a keyless engine could
   * never be restored at all.
   */
  allowUnverified?: boolean | undefined;
}

const UNVERIFIED_REASON: Record<Exclude<BackupProvenance, 'verified'>, string> = {
  none: 'This backup has no proof of origin: it was made before backups were signed, or its signature was removed.',
  mismatch: 'This backup\'s proof of origin does not match this vault key: the backup was changed, or it was made under another vault key.',
  'no-key': 'No vault key is available, so this backup\'s origin cannot be checked.',
};

export interface BackupResult {
  success: boolean;
  path: string;
  manifest: BackupManifest;
  duration_ms: number;
  error?: string | undefined;
  /**
   * Workspace entries not in the backup: symlinks, FIFOs, sockets and devices (never followed or
   * copied), and names that are not valid UTF-8 (they cannot be addressed by path). Archive paths,
   * `workspace/...`. Empty when everything was copied.
   */
  skipped?: string[] | undefined;
  /** Set when the workspace was left out because the engine runs in shell sidecar mode; the manifest's `coverage` says the same. */
  workspace?: typeof OMITTED_SIDECAR | undefined;
  /** `store_erasure_open`: refused because a store connection's data is being erased; the copy would carry it on past the erasure. */
  code?: 'store_erasure_open' | undefined;
  /** Set when stamped data was left out of the copies; the manifest's `coverage` says the same. */
  stamped_left_out?: StampedLeftOut | undefined;
  /** Set when what the contained sinks erase was left out of the copies; the manifest's `coverage` says the same. */
  contained_left_out?: ContainedLeftOut | undefined;
}

export interface RestoreResult {
  success: boolean;
  pre_restore_backup_path: string;
  files_restored: number;
  duration_ms: number;
  error?: string | undefined;
  /**
   * `unverified_backup`: refused because the backup's origin is not shown; confirm with `allowUnverified`.
   * `workspace_sidecar_mode`: refused because the backup holds workspace files and the engine runs in shell sidecar mode.
   * `restore_in_progress` / `import_in_progress`: refused at once because a restore or a migration import holds the restore lock.
   * `restore_lock_unchecked`: refused at once because the restore lock is held by a process this one cannot check; the error names the lock file.
   * `store_erasure_open`: refused because a store connection's data is being erased; the restore would replace that erasure's record.
   * `stamped_without_isolation`: refused because the backup holds data a chat read through a store connection (stamped tables or keyword cards) and the shell of this instance is not isolated.
   */
  code?: 'unverified_backup' | 'workspace_sidecar_mode' | 'restore_in_progress' | 'import_in_progress' | 'restore_lock_unchecked' | 'store_erasure_open' | 'stamped_without_isolation' | undefined;
  provenance?: BackupProvenance | undefined;
  /**
   * Entries the restore did not write: a name outside the inventory, or one renamed since the
   * backup was made. Archive paths. Empty when every entry was restored. A restore temp that a
   * crashed restore left in a backed-up directory (`STAGING_TEMP`, the generic stage shape) is
   * neither written nor named here: it is nobody's file. A file whose name has the restore's own
   * stage shape is named here, and its reason in `skipped_reasons`.
   */
  skipped?: string[] | undefined;
  /** Why an entry in `skipped` was not written, for the entries with a reason of their own; keyed by archive path. */
  skipped_reasons?: Record<string, string> | undefined;
  /** What the restored backup's manifest says it left out of stamped data (`coverage.stamped_left_out`), when it says so. */
  stamped_left_out?: StampedLeftOut | undefined;
  /** What the restored backup's manifest says it left out of contained chats and bulk runs (`coverage.contained_left_out`), when it says so. */
  contained_left_out?: ContainedLeftOut | undefined;
}

export interface BackupConfig {
  backupDir: string;
  retentionDays: number;
  encrypt: boolean;
  /** Google Drive uploader instance (optional — set when Google auth is available). */
  gdriveUploader?: import('./backup-upload-gdrive.js').GDriveBackupUploader | undefined;
  /**
   * The largest `manifest.json` this manager writes and reads, in bytes; `MANIFEST_MAX_BYTES` when
   * omitted. One value for both sides, so a backup it reports as made is one it can read back.
   * A positive whole number; anything else throws at construction. (A manifest fetched from Drive
   * is read by the uploader, not by this bound; a restore of it reads it here again.)
   */
  manifestMaxBytes?: number | undefined;
  /**
   * Asked at EVERY upload, not once at wiring: may this backup be uploaded at all?
   *
   * The engine hands in a closure over its live config, so revoking the opt-in takes effect in
   * the running process instead of at the next restart. Omitted means yes, which is the right
   * default for an embedder that attaches an uploader deliberately and has no such setting.
   */
  uploadAllowed?: (() => boolean) | undefined;
  /**
   * A bound in days no setting widens, or none. With it every prune keeps a backup at most this
   * long: a longer or switched-off retention counts as this bound, the way back across a version
   * change holds only within it, and a folder the prune cannot read as a backup goes by its age
   * once it carries a backup's name. A prune always leaves the newest; {@link BackupManager.refreshNewest}
   * takes a fresh one before the newest passes the bound, so that it goes as well. The engine sets
   * it on an instance the hosting provisioned, from the environment, which no setting reaches.
   */
  maxAgeDays?: number | undefined;
  /**
   * Other folders that hold this instance's backups, pruned under {@link maxAgeDays} as well: a
   * folder backups went to before `backupDir` was changed. Each folder keeps its own newest and its
   * own way back, and only folders with a backup's name are touched in them. Without a bound they
   * are left alone.
   */
  formerBackupDirs?: readonly string[] | undefined;
}

/** The name `createBackup` gives a backup's folder, and its temp while it is written. */
const BACKUP_FOLDER_NAME = /^\d{4}-\d{2}-\d{2}T\d{8}Z(?:-\d+)?(?:\.tmp)?$/;

/**
 * The temps of the backups this process is writing now, by path, whatever manager writes them. A
 * temp of that name that is not here was left by a backup that stopped (a crash, a kill), and can
 * hold a full copy of the stores, stamped data included: the next backup removes it.
 */
const BACKUP_TEMPS_IN_FLIGHT = new Set<string>();

/**
 * How long nothing in a backup's temp must have changed before the next backup removes it. No
 * backup has a time limit of its own, so the bound leans on the one for a backup check's copy
 * ({@link STALE_CHECK_MS}, 24 hours): a running backup writes into its temp's files for as long as
 * it copies, and no copy, also of a large database on a slow disk, goes a day without writing. A
 * temp of another process's backup that still runs therefore stays; the in-flight set covers this
 * process's own.
 */
const STALE_BACKUP_TEMP_MS = STALE_CHECK_MS;

/**
 * The newest mtime in a folder: its own and that of everything under it, walked without following
 * links (a link counts by its own mtime). Null when any entry cannot be read, which counts as fresh.
 */
function newestMtimeIn(path: string): number | null {
  try {
    const st = lstatSync(path);
    let newest = st.mtimeMs;
    if (st.isDirectory()) {
      for (const name of readdirSync(path)) {
        const inner = newestMtimeIn(join(path, name));
        if (inner === null) return null;
        if (inner > newest) newest = inner;
      }
    }
    return newest;
  } catch {
    return null;
  }
}

/**
 * Whether two paths name the same backup folder: compared where they lead, so a trailing slash, a
 * link or a relative path is the same folder. A folder that does not exist is compared by its
 * resolved path.
 */
export function sameBackupFolder(a: string, b: string): boolean {
  const where = (p: string): string => {
    try { return realpathSync(p); } catch { return resolve(p); }
  };
  return where(a) === where(b);
}

/** `days` calendar days before `at`. */
function daysBefore(at: Date, days: number): Date {
  const d = new Date(at);
  d.setDate(d.getDate() - days);
  return d;
}

/**
 * Since when a folder that cannot be read as a backup is there: the older of the date in its name
 * and its own. A removal that stopped half way takes the manifest and leaves a fresh folder date.
 * A name without a valid date, or with one in the future, says nothing: then the folder's own counts.
 */
function unreadSince(dir: string, name: string): Date {
  const own = lstatSync(join(dir, name)).mtime;
  const at = /^(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})(\d{2})/.exec(name);
  const named = at === null ? NaN : Date.parse(`${at[1]!}T${at[2]!}:${at[3]!}:${at[4]!}Z`);
  return named < own.getTime() ? new Date(named) : own;
}

/** How long a backup found removable is not asked again: the walk reads its whole tree. */
const REMOVABLE_RECHECK_MS = 24 * 60 * 60_000;

/** The sticky bit of a file mode (`S_ISVTX`), which `fs.constants` does not carry. */
const STICKY_BIT = 0o1000;

/**
 * Whether this process may remove the folder `name` in `dir`: the folder it sits in can be written
 * and searched, every folder inside it can be read and searched, and each one that holds something
 * can be written; in a sticky folder an entry goes only for the owner of it or of the folder. A link
 * is not followed: it goes as a link. Names are walked as bytes, so a name that is not UTF-8 is asked
 * like any other. Only what the file modes say: a flag or a mount that refuses the removal is not
 * seen, nor a folder swapped for a link in the instant between its lstat and its listing. The folder itself gone
 * meanwhile counts as removable; anything else that cannot be asked, inside it too, counts as not.
 */
function removable(dir: string, name: string): boolean {
  const uid = process.getuid?.();
  const sep = Buffer.from('/');
  const at = (parent: Buffer, child: Buffer): Buffer => Buffer.concat([parent, sep, child]);
  const mayUnlink = (parent: Buffer, parentStat: Stats, child: Buffer): boolean =>
    uid === undefined || uid === 0 || (parentStat.mode & STICKY_BIT) === 0 || parentStat.uid === uid || lstatSync(at(parent, child)).uid === uid;
  const walk = (path: Buffer): boolean => {
    const own = lstatSync(path);
    if (!own.isDirectory()) return true;
    accessSync(path, fsConstants.R_OK | fsConstants.X_OK);
    const entries = readdirSync(path, { withFileTypes: true, encoding: 'buffer' });
    if (entries.length === 0) return true;
    accessSync(path, fsConstants.W_OK);
    for (const entry of entries) {
      if (!mayUnlink(path, own, entry.name)) return false;
      if (entry.isDirectory() && !walk(at(path, entry.name))) return false;
    }
    return true;
  };
  const top = Buffer.from(dir);
  const self = Buffer.from(name);
  try {
    try {
      lstatSync(at(top, self));
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT';
    }
    accessSync(top, fsConstants.W_OK | fsConstants.X_OK);
    return mayUnlink(top, statSync(top), self) && walk(at(top, self));
  } catch {
    return false;
  }
}

/** The bound of {@link BackupConfig.maxAgeDays} on an instance the hosting provisioned. */
export const PROVISIONED_BACKUP_MAX_AGE_DAYS = 30;

/**
 * How long before {@link BackupConfig.maxAgeDays} is reached a prune removes a backup. The prune
 * runs once an hour, so without it a backup would outlive the bound by up to an hour; two hours
 * leave room for one round that waits.
 */
export const BACKUP_BOUND_MARGIN_MS = 2 * 60 * 60_000;

/**
 * How long before the bound {@link BackupManager.checksHeld} says that a check which could not run
 * keeps backups past it: five days, so on day 25 of 30 there is time to make the check possible,
 * take a fresh backup and remove the surplus by hand.
 */
export const BACKUP_HOLD_WARN_MS = 5 * 24 * 60 * 60_000;

/**
 * Which backups a prune under the bound keeps past it, from {@link BackupManager.keeper}: `newest`,
 * the newest, because it is usable or nothing is past the bound; `older`, the newest usable one,
 * named, because the ones after it are found broken or could not be checked; `none`, the newest,
 * because none checked is usable; `hold`, none goes, because a former folder holds one past the
 * bound while none here is usable. `unchecked` names the ones after the kept one whose check could
 * not run: they stay too, whatever their age.
 */
type Keeper =
  | { kind: 'newest' }
  | { kind: 'older'; name: string; unchecked: readonly string[] }
  | { kind: 'none'; unchecked: readonly string[] }
  | { kind: 'hold' };

/** How long a check that could not run is not tried again: once per hourly round, not once per question. */
const UNCHECKED_RETRY_MS = 30 * 60_000;

/**
 * In the data dir while a fresh backup is owed: {@link BackupManager.removePastBound} removed the
 * last ones at the bound because an open store erasure held the fresh one back. In the data dir and
 * not the backup folder: that one may not exist after a change of the setting, and a full erasure
 * of the data dir takes the note with it. It is no file a backup copies.
 */
export const FRESH_BACKUP_OWED = '.backup-fresh-owed';

// DERIVED, not restated. These three lists and the migration set used to be maintained
// independently and drifted: on 2026-08-20 the merge ledger was in neither, `artifacts/`
// was in migration only, and `apis/`, `workspace/` and a hand-placed `files/` holding a
// customer contract were in neither. `data-dir-inventory.ts` is now the single table both
// paths read, and it must state a REASON for anything it does not carry.
const SQLITE_DBS = BACKUP_SQLITE_DBS;
const COPY_DIRS = BACKUP_COPY_DIRS;
const COPY_FILES = BACKUP_COPY_FILES;

/**
 * The temp an earlier restore staged a data-dir entry to, by name, beside its target:
 * `<name>.<16 hex>.restore-staging`. Restores now stage through `stageIn` (`.lynox-stage-…`); this
 * shape is still swept, since a crashed restore of an earlier version may have left one, and still
 * kept out of what a restore writes. Only this exact shape is reserved: a user's own
 * `notes.restore-staging` is restored like any other file.
 */
const STAGING_TEMP = /\.[0-9a-f]{16}\.restore-staging$/;

/** Why an entry whose name has the restore's own stage shape is not written back (`skipped_reasons`). */
export const RESTORE_STAGE_SKIPPED = 'its name looks like one of the restore\'s own temporary files, which a restore deletes as leftovers; it was not restored and stays in the backup';

/**
 * Whether `path` is a data-dir entry whose name has the restore's own stage shape. Only outside the
 * workspace: the data-dir set stages under that shape and the restore sweeps it there, while the
 * workspace set stages under the generic shape and never sweeps this one.
 */
function isDataDirRestoreStage(path: string): boolean {
  return !path.startsWith(WORKSPACE_PREFIX) && isRestoreStageName(path.slice(path.lastIndexOf('/') + 1));
}

/**
 * A temp of a write in flight or a crashed one: the older restore temp, or the fd module's generic
 * stage (`.lynox-stage-<24 hex>`, which the artifact store writes, and the workspace restore). A
 * backup taken while one was in flight holds it; it is nobody's file, so it is neither written back
 * nor named. Not the restore's own data-dir temp (`isDataDirRestoreStage`): a data-dir file of that
 * shape is not written back either, since the next restore would sweep it, but it is named in
 * `skipped`, so a file of the user's that happens to carry the name does not vanish without a word.
 * So is the fold probe's file (`FOLD_PROBE_NAME`): written back, the next probe in its folder would
 * remove it as a crash's leftover.
 */
function isTempName(path: string): boolean {
  const leaf = path.slice(path.lastIndexOf('/') + 1);
  return STAGING_TEMP.test(path) || isStageName(leaf) || FOLD_PROBE_NAME.test(leaf);
}

/**
 * Whether a restore writes this entry: only where `createBackup` writes, a database or file of the
 * inventory under its own name, or a path inside one of its directories. A path that is plain but
 * lands anywhere else (`http-secret`, `vault.key`, `plugins/…`) is what the inventory keeps OUT of
 * a backup, and a manifest anyone with write access to the backup can extend would otherwise bring
 * it back. Exact case on purpose: on a filesystem that folds case, `Workspace/x` would reach the
 * workspace by name, past its root's anchor. A name ending in the staging suffix would collide with
 * the temp of its neighbour.
 */
function isBackedUpEntryPath(path: string): boolean {
  if (isTempName(path) || isDataDirRestoreStage(path)) return false;
  const slash = path.indexOf('/');
  if (slash === -1) return SQLITE_DBS.includes(path) || COPY_FILES.includes(path);
  return COPY_DIRS.includes(path.slice(0, slash));
}

/**
 * The first path the manifest names twice. Both copies pass the check of the archive, and the second
 * staging deletes the first one's temp, so the swap failed halfway, after earlier files were already
 * replaced. Compared as strings.
 */
function duplicateEntry(paths: readonly string[]): string | null {
  const seen = new Set<string>();
  for (const path of paths) {
    if (seen.has(path)) return path;
    seen.add(path);
  }
  return null;
}

/**
 * Every pair of paths that a filesystem folding case or the Unicode form would make collide:
 * two names for one file (`memory/X` and `memory/x`, NFC `é` and NFD `é`), and a file one entry
 * names where another needs a folder (`memory/A` beside `memory/a/b`: staging the second makes the
 * folder, and the swap's rename onto it fails after earlier files were replaced). On a filesystem
 * that does not fold, each is a path of its own. The first path of a pair is the one whose folder
 * decides. (The same string as a file and as a folder cannot both be in an archive.)
 */
function foldedPairs(paths: readonly string[]): Array<[string, string]> {
  const fold = (p: string): string => p.normalize('NFC').toUpperCase().toLowerCase();
  const files = new Map<string, string>();
  const pairs: Array<[string, string]> = [];
  for (const path of paths) {
    const other = files.get(fold(path));
    if (other !== undefined && other !== path) pairs.push([other, path]);
    else files.set(fold(path), path);
  }
  for (const path of paths) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const file = files.get(fold(parts.slice(0, i).join('/')));
      if (file !== undefined) pairs.push([file, path]);
    }
  }
  return pairs;
}

/**
 * The folder whose filesystem decides for `relDir`: itself, or the nearest one above it that exists
 * (a folder the restore creates inherits how its parent treats names). Never above `root`.
 */
function nearestExistingDir(root: string, relDir: string): string {
  let dir = join(root, relDir);
  while (dir !== root && dir.startsWith(root + '/')) {
    try { if (lstatSync(dir).isDirectory()) return dir; } catch { /* not there yet: one up */ }
    dir = dirname(dir);
  }
  return root;
}

/**
 * Whether the filesystem holding `dir` folds names: one file written under a lower-case name with an
 * accent in NFC form, then looked up in upper case and in NFD form. Either lookup that finds it folds.
 * By name: only where the platform has no fd-relative open (Windows), and only after the restore has
 * checked that no folder on the way is a link. Everywhere else the restore asks `namesFoldAt`.
 */
export function filesystemFoldsNames(dir: string, exists: (path: string) => boolean = existsSync): boolean {
  const base = `.lynox-fold-probe-${randomBytes(6).toString('hex')}-\u00e9a`;
  const probe = join(dir, base);
  writeFileSync(probe, '', { flag: 'wx', mode: 0o600 });
  try {
    return exists(join(dir, base.toUpperCase())) || exists(join(dir, base.normalize('NFD')));
  } finally {
    rmSync(probe, { force: true });
  }
}

/**
 * Remove what a crashed restore left in the folder `relDir` below the anchor, without following a
 * link: files and links of exactly the restore's own stage shape (`.lynox-restore-stage-<24 hex>`,
 * which only a restore writes, and a crash between staging and the swap leaves behind), of
 * `STAGING_TEMP`'s (an earlier version's), or of the fold probe's. Not recursive. Not the fd
 * module's generic `.lynox-stage-` temps: the artifact store writes those in `artifacts/` while it
 * runs. A folder that is not there yet, or whose parent is not, holds nothing to remove.
 */
function removeStagingTemps(anchor: WorkspaceAnchor, relDir: string): void {
  if (relDir !== '') {
    let type: string | undefined;
    try {
      type = statEntry(anchor, relDir)?.type;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (type !== 'dir') return;
  }
  for (const e of listDir(anchor, relDir)) {
    if (e.type === 'dir') continue;
    if (!isRestoreStageName(e.name) && !STAGING_TEMP.test(e.name) && !FOLD_PROBE_NAME.test(e.name)) continue;
    try {
      unlinkAt(anchor, relDir === '' ? e.name : `${relDir}/${e.name}`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
}

/** A pair `foldedPairOn` found: the filesystem folds it, or it could not be asked (`error`, what was thrown). */
type FoldPair = { readonly a: string; readonly b: string } & ({ readonly folds: true } | { readonly folds: false; readonly error: unknown });

/**
 * The first pair of `paths` (relative to one root) that the filesystem takes for one name, asked in
 * the folder of each pair (a filesystem can fold per folder: ext4 `chattr +F`, per-directory case
 * sensitivity on NTFS). `folds(relDir)` answers for the nearest folder that exists; when it throws,
 * the pair comes back with what it threw. Null when no pair folds.
 */
function foldedPairOn(
  paths: readonly string[],
  nearest: (relDir: string) => string,
  folds: (dir: string) => boolean,
): FoldPair | null {
  const seen = new Map<string, boolean>();
  for (const [a, b] of foldedPairs(paths)) {
    let foldsHere: boolean;
    try {
      const dir = nearest(dirname(a) === '.' ? '' : dirname(a));
      const known = seen.get(dir);
      foldsHere = known ?? folds(dir);
      seen.set(dir, foldsHere);
    } catch (err: unknown) {
      return { a, b, folds: false, error: err };
    }
    if (foldsHere) return { a, b, folds: true };
  }
  return null;
}

/**
 * The refusal for a pair `foldedPairOn` found: the filesystem folds them, or it could not be asked,
 * worded by what stopped the asking. `prefix` goes before the backup's names of the pair (`workspace/`
 * for the workspace set, whose paths are relative to its root); `place` turns a path relative to the
 * root that was asked into the path the user finds on this machine (absolute under the workspace
 * root, which may live outside the data dir).
 */
function foldRefusal(pair: FoldPair, prefix = '', place: (rel: string) => string = rel => rel): string {
  const a = JSON.stringify(prefix + pair.a);
  const b = JSON.stringify(prefix + pair.b);
  if (pair.folds) {
    return `This backup holds ${a} and ${b}, and this machine's filesystem takes them for one name: it does not tell upper from lower case, or two ways of writing the same letter, apart. ` +
      'Restoring would fail halfway, so the restore was refused; nothing was replaced. ' +
      'To restore this backup, use a machine whose filesystem tells these names apart (Linux usually does), or rename one of the two where the backup was made and back up again.';
  }
  const head = `Could not check whether this machine's filesystem tells ${a} and ${b} apart`;
  const err = pair.error;
  if (err instanceof BlockedFolderError) {
    const p = JSON.stringify(place(err.rel));
    return err.kind === 'link'
      ? `${head}: ${p} is a link on this machine, and the restore does not write through links. So the restore was refused; nothing was replaced. ` +
        `To restore this backup, remove the link ${p} (what it points to stays where it is), then start the restore again.`
      : `${head}: ${p} is a file on this machine, where the backup has a folder. So the restore was refused; nothing was replaced. ` +
        `To restore this backup, move or rename the file ${p}, then start the restore again.`;
  }
  const reason = err instanceof WorkspaceRootError ? err.reason : undefined;
  if (reason?.kind === 'open') {
    const root = JSON.stringify(reason.path);
    return `${head}: the workspace folder ${root} could not be opened${reason.errno !== null ? ` (${reason.errno})` : ''}. So the restore was refused; nothing was replaced. ` +
      `Check that ${root} exists and that lynox may open it, then start the restore again.`;
  }
  if (reason?.kind === 'moved') {
    const root = JSON.stringify(reason.path);
    return `${head}: the workspace folder ${root} is no longer the folder lynox opened at start; it was moved, replaced or removed. So the restore was refused; nothing was replaced. ` +
      'Restart lynox, then start the restore again.';
  }
  const raw = (err as { code?: unknown } | null)?.code;
  const code = typeof raw === 'string' ? raw : null;
  return `${head}${code !== null ? ` (${code})` : ''}, so the restore was refused; nothing was replaced. ` +
    `Check that lynox can create a file in the folder of ${a} (a full disk or a missing permission are the usual causes), then start the restore again.`;
}

/**
 * Stage `source` below `root` by name, where the platform has no fd-relative open (Windows): what a
 * restore did before it wrote through an anchor. Each file to a fresh temp beside its target
 * (exclusive), renamed over it on commit. A link set after the checks is followed here.
 */
function stageByName(root: string, source: Iterable<StageEntry>): StagedWrite {
  const staged: Array<{ tmp: string; dest: string }> = [];
  const removeTemps = (from: number): void => {
    for (const { tmp } of staged.slice(from)) { try { rmSync(tmp, { force: true }); } catch { /* best-effort */ } }
  };
  let bytes = 0;
  // Each folder is swept once, before this restore writes a temp into it: its own temps have the
  // shape the sweep removes.
  const swept = new Set<string>();
  try {
    for (const entry of source) {
      const dest = join(root, entry.rel);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      if (!swept.has(dirname(dest))) {
        swept.add(dirname(dest));
        for (const name of readdirSync(dirname(dest))) {
          if (STAGING_TEMP.test(name) && !lstatSync(join(dirname(dest), name)).isDirectory()) rmSync(join(dirname(dest), name), { force: true });
        }
      }
      const tmp = `${dest}.${randomBytes(8).toString('hex')}.restore-staging`;
      writeFileSync(tmp, entry.data, { mode: 0o600, flag: 'wx' });
      staged.push({ tmp, dest });
      bytes += entry.data.length;
    }
  } catch (err) {
    removeTemps(0);
    throw err;
  }
  let settled = false;
  return {
    files: staged.length,
    bytes,
    commit(): void {
      if (settled) throw new Error('staged write already committed or aborted');
      settled = true;
      for (let i = 0; i < staged.length; i++) {
        const { tmp, dest } = staged[i] as { tmp: string; dest: string };
        try {
          renameSync(tmp, dest);
        } catch (err) {
          removeTemps(i);
          throw err;
        }
      }
    },
    abort(): void {
      if (settled) return;
      settled = true;
      removeTemps(0);
    },
  };
}

/** An error's text without the fd paths the anchored writes go through: the user reads it, and they name no file. */
function withoutFdPaths(message: string): string {
  return message.replace(/\/(?:proc\/(?:self|thread-self|\d+)|dev)\/fd\/\d+(?:\/|(?=['"\s)]|$))/g, '');
}

/** A folder on the way to where the restore writes is a link, or a file (or another non-folder), on this machine. */
class BlockedFolderError extends Error {
  constructor(readonly rel: string, readonly kind: 'link' | 'file') {
    super(`${rel} is ${kind === 'link' ? 'a link' : 'not a folder'} on this machine`);
    this.name = 'BlockedFolderError';
  }
}

/**
 * The nearest folder below the anchor that exists on the way to `relDir`; '' is the anchor itself.
 * Walked down from the anchor, one component at a time, without following a link: a link, or a
 * file, where `relDir` needs a folder throws `BlockedFolderError` naming that component (a folder
 * the restore would make below it, or write through it, would land elsewhere or fail).
 */
function nearestExistingRel(anchor: WorkspaceAnchor, relDir: string): string {
  if (relDir === '' || relDir === '.') return '';
  const parts = relDir.split('/');
  let nearest = '';
  for (let i = 1; i <= parts.length; i++) {
    const rel = parts.slice(0, i).join('/');
    let type: string | undefined;
    try {
      type = statEntry(anchor, rel)?.type;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    if (type === undefined) return nearest;
    if (type === 'symlink') throw new BlockedFolderError(rel, 'link');
    if (type !== 'dir') throw new BlockedFolderError(rel, 'file');
    nearest = rel;
  }
  return nearest;
}

/**
 * Why a live path cannot take an entry, checked before anything is staged: a symbolic link on the
 * way inside the data directory (writing through it would land outside), a file where the backup
 * has a folder, or a directory where the backup has a file (the swap's rename would fail after
 * earlier files were already replaced). With `linksOnly`, only a link on the way (writing through it
 * would land outside): what must be known before the fold probe writes its file there. The folder
 * and file checks run after the fold check, since on a filesystem that folds they look up the other
 * name of a folded pair and would give the wrong reason.
 */
function liveTargetProblem(lynoxDir: string, entryPath: string, linksOnly = false): string | null {
  const parts = entryPath.split('/');
  let at = lynoxDir;
  for (let i = 0; i < parts.length; i++) {
    at = join(at, parts[i] as string);
    let st;
    try {
      st = lstatSync(at);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    const last = i === parts.length - 1;
    if (!last && st.isSymbolicLink()) return `${parts.slice(0, i + 1).join('/')} is a link on this machine; the restore does not write through it`;
    if (linksOnly) {
      if (!last && !st.isDirectory()) return null;
      continue;
    }
    if (!last && !st.isDirectory()) return `${parts.slice(0, i + 1).join('/')} is a file on this machine, the backup has a folder there`;
    if (last && st.isDirectory()) return `${entryPath} is a folder on this machine, the backup has a file there`;
  }
  return null;
}

/** What {@link BackupManager.createBackup} answers while a store connection's data is being erased. */
function erasureRefused(lynoxDir: string, start: number): BackupResult {
  return {
    success: false,
    path: '',
    manifest: { version: 'unknown', created_at: '', lynox_dir: lynoxDir, encrypted: false, files: [], checksum: '' },
    duration_ms: Date.now() - start,
    code: 'store_erasure_open',
    // An erasure that failed waits for the owner to start it again, not for time to pass.
    error: storeErasureBackupRefusal(undefined, erasureFailedInFile(join(lynoxDir, 'engine.db'))),
  };
}

export class BackupManager {
  private readonly lynoxDir: string;
  /** Where a database's integrity check copies it, in the data dir (`backupCheckDir`). */
  private readonly checkDir: string;
  private readonly backupDir: string;
  private readonly retentionDays: number;
  private readonly maxAgeDays: number | undefined;
  private readonly formerBackupDirs: readonly string[];
  /** Until when a backup folder found removable is not asked again ({@link removalHeld}). */
  private readonly removableUntil = new Map<string, number>();
  private readonly encrypt: boolean;
  private readonly vaultKey: string | null;
  /** The bound on `manifest.json`, the same for writing it and for every read of it. */
  private readonly manifestMax: number;
  private _gdriveUploader: import('./backup-upload-gdrive.js').GDriveBackupUploader | null;
  private readonly _uploadAllowed: () => boolean;
  /** Backups and restores running now; read by the Art. 17 erasure, which refuses while one is. */
  private _running = 0;
  /**
   * The list's provenance per backup, so `listBackups` does not canonicalize and MAC every manifest
   * on every call. Keyed by the backup's folder name; valid while the manifest's bytes hash to the
   * digest they were checked under. Bound to the content, not to the file's times: a write through
   * `mmap` into a page already dirty, or a write in the same tick of a coarse clock, changes
   * neither mtime nor ctime. Only the list reads it: a restore checks the manifest it is about to
   * act on afresh.
   */
  private readonly _listProvenance = new Map<string, KeptProvenance>();
  /**
   * The same answers kept across restarts, in `BACKUP_LIST_PROOF_FILE` at the backup dir's root,
   * MACed under a key from the vault key: the first list after a start checks only what changed.
   * Read once per manager; written after a list that changed what is kept. A file this key did not
   * write, or none, means every manifest is checked afresh. Not in any backup's folder, so a Drive
   * upload of a backup does not carry it.
   */
  private _listProofRead = false;
  private _listProofChanged = false;

  constructor(lynoxDir: string, config: BackupConfig, vaultKey: string | null) {
    this.lynoxDir = lynoxDir;
    this.checkDir = backupCheckDir(lynoxDir);
    this.backupDir = config.backupDir;
    this.retentionDays = config.retentionDays;
    this.maxAgeDays = config.maxAgeDays;
    this.formerBackupDirs = config.formerBackupDirs ?? [];
    // `!!vaultKey`, not `vaultKey !== null`. The two differ on exactly one value — the empty
    // string — and they used to sit in different places: this line said `!== null`, while the
    // encryption pass in `createBackup` asks for a truthy key. `LYNOX_VAULT_KEY=` (set, empty)
    // survives the `?? null` in the engine as `''`, so with an explicit `backup_encrypt: true`
    // this field went true while nothing was encrypted. An empty string is not key material.
    this.encrypt = config.encrypt && !!vaultKey;
    this.vaultKey = vaultKey;
    this._gdriveUploader = config.gdriveUploader ?? null;
    this._uploadAllowed = config.uploadAllowed ?? (() => true);
    // Checked: `NaN` or `Infinity` would lift the bound on both sides without a word, and 0 would
    // fail every backup.
    const max = config.manifestMaxBytes ?? MANIFEST_MAX_BYTES;
    if (!Number.isSafeInteger(max) || max <= 0) throw new RangeError(`manifestMaxBytes must be a positive whole number of bytes, not ${String(max)}`);
    this.manifestMax = max;
  }

  /** Set Google Drive uploader (can be set after construction when auth becomes available). */
  setGDriveUploader(uploader: import('./backup-upload-gdrive.js').GDriveBackupUploader): void {
    this._gdriveUploader = uploader;
  }

  /** Get Google Drive uploader (or null). */
  getGDriveUploader(): import('./backup-upload-gdrive.js').GDriveBackupUploader | null {
    return this._gdriveUploader;
  }

  // ── Create Backup ──

  /**
   * Whether a backup or a restore is running. Both await between copying and finishing, so
   * one that started before the erasure would write the stores' old content back after it:
   * a backup into `backups/`, a restore into the data dir itself.
   */
  get busy(): boolean { return this._running > 0; }

  /** Names of backups in the folder in use that passed their check in this process. */
  private readonly _whole = new Set<string>();
  /** Names of backups in the folder in use found broken in this process; a backup is never written again. */
  private readonly _broken = new Set<string>();
  /** Backups in the folder in use whose check could not run, by when (ms) it did not. */
  private readonly _unchecked = new Map<string, number>();

  private _uploading = 0;
  private _uploadsPaused = 0;

  /** Whether a Drive upload is in flight right now — not a backup that might reach one later. */
  get uploading(): boolean { return this._uploading > 0; }

  /**
   * Hold back Drive uploads until the returned release is called. Disconnecting Google
   * deletes the uploaded backups and then revokes the token; a backup that uploaded in
   * between — after its folder was listed, before the token was gone — would leave a copy
   * the deletion never saw. A backup that reaches the upload step while this is held keeps
   * its local copy and skips the upload. Counted, so overlapping holds release correctly.
   */
  pauseUploads(): () => void {
    this._uploadsPaused++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this._uploadsPaused--;
    };
  }

  /**
   * Refused while a store connection's data is being erased, whoever asks: a scheduled backup, the
   * one before an update, the owner's, the hourly one. The copy would carry that data on past the
   * erasure, for as long as the backup is kept. A mark that cannot be read counts as open. The
   * erasure takes no lock, so the record is read again once the copy is written, before it is
   * checked or kept: a mark open then, or an erasure marked and released meanwhile, removes the copy.
   */
  async createBackup(opts: { readonly keepUnverified?: boolean } = {}): Promise<BackupResult> {
    this._running++;
    try {
      const seen = this.storeErasureSeen();
      if (seen === null) {
        // Refused, but a temp an earlier backup left still goes: it may hold a full copy of the
        // stores, the data under erasure included, and writing nothing does not need it.
        this.removeStaleTemps();
        return erasureRefused(this.lynoxDir, Date.now());
      }
      return await this._createBackup(opts.keepUnverified === true, seen);
    } finally {
      this._running--;
    }
  }

  /**
   * The backup the engine takes when it starts on a new version, followed by the retention
   * prune. Without the prune here, backups taken at version changes were only ever removed by
   * a scheduled backup task, so an instance without one kept a full copy per update. The prune
   * runs only after a successful backup: a failed one leaves every earlier backup in place.
   *
   * Besides the newest, this prune keeps the one before it and every backup that
   * `previousVersion` or the version now starting took, whatever their age. The engine takes
   * this backup after the database migrations have run, so the one just taken already carries
   * the new version's schema and is not the way back; a backup the previous version took is.
   * Going back is a version change too: then the version now starting is the one returned to,
   * and its backups are what the owner restores. Without this they would go once past the
   * retention period, e.g. on an update after a long pause.
   *
   * What it does not cover: a backup of an older version that was restored under the previous
   * version is not protected as such and can go once past the retention period, and without a
   * bound the scheduled backup task's prune keeps only the newest. Under a bound the prune keeps
   * the way back itself, whoever calls it (see `pruneBackups`).
   */
  async backupBeforeUpdate(previousVersion: string): Promise<BackupResult & { pruned: number }> {
    const result = await this.createBackup();
    if (!result.success) return { ...result, pruned: 0 };
    return { ...result, pruned: this.pruneBackups(undefined, [previousVersion, result.manifest.version]) };
  }

  private async _createBackup(keepUnverified: boolean, seen: string): Promise<BackupResult> {
    const start = Date.now();
    const now = new Date();
    let timestamp = now.toISOString().replace(/[:.]/g, '').slice(0, 19) + 'Z';
    // Avoid collision if two backups run within the same second, and with a temp left under the name
    let finalDir = join(this.backupDir, timestamp);
    let suffix = 1;
    while (existsSync(finalDir) || existsSync(`${finalDir}.tmp`)) {
      timestamp = `${now.toISOString().replace(/[:.]/g, '').slice(0, 19)}Z-${String(suffix)}`;
      finalDir = join(this.backupDir, timestamp);
      suffix++;
    }
    const tmpDir = join(this.backupDir, `${timestamp}.tmp`);
    BACKUP_TEMPS_IN_FLIGHT.add(tmpDir);
    this.removeStaleTemps();
    const files: BackupFileEntry[] = [];
    const skipped: string[] = [];
    let workspace: typeof OMITTED_SIDECAR | undefined;
    const stampedLeftOut: StampedLeftOut = { tables: 0, cards: 0 };
    let containedLeftOut: ContainedLeftOut = { ...NO_CONTAINED_LEFT_OUT };
    // The entries of the files the contained strip may change: their size and checksum are taken
    // only after it ran, in the order the files were copied.
    const owed = new Set<BackupFileEntry>();
    const later = (path: string, type: 'sqlite' | 'file'): void => {
      const entry: BackupFileEntry = { path, size_bytes: 0, checksum_sha256: '', type };
      files.push(entry);
      owed.add(entry);
    };

    try {
      mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

      // 1. SQLite databases — VACUUM INTO for crash-safe copies
      for (const dbName of SQLITE_DBS) {
        const srcPath = join(this.lynoxDir, dbName);
        if (!existsSync(srcPath)) continue;

        const destPath = join(tmpDir, dbName);
        this.vacuumInto(srcPath, destPath);
        // Before the entry's checksum and the encryption: what is hashed, sealed and uploaded is
        // the copy without stamped data. A throw fails the backup; the temp dir goes below.
        if (dbName === 'datastore.db' || dbName === 'engine.db') {
          const left = this.stripStampedCopy(destPath, dbName);
          stampedLeftOut.tables += left.tables;
          stampedLeftOut.cards += left.cards;
        }
        later(dbName, 'sqlite');
      }

      // 2. Memory + Sessions — recursive copy
      for (const dirName of COPY_DIRS) {
        if (dirName === WORKSPACE) {
          const copied = this.copyWorkspaceOut(tmpDir, files);
          if (copied === OMITTED_SIDECAR) workspace = OMITTED_SIDECAR;
          else skipped.push(...copied);
          continue;
        }
        const srcDir = join(this.lynoxDir, dirName);
        if (!existsSync(srcDir) || !statSync(srcDir).isDirectory()) continue;

        const destDir = join(tmpDir, dirName);
        this.copyDirRecursive(srcDir, destDir);
        files.push({ path: dirName, size_bytes: 0, checksum_sha256: '', type: 'directory' });
        for (const entry of this.walkDir(destDir)) {
          const relPath = `${dirName}/${relative(destDir, entry)}`;
          later(relPath, 'file');
        }
      }

      // 4. Config file
      for (const fileName of COPY_FILES) {
        const srcFile = join(this.lynoxDir, fileName);
        if (!existsSync(srcFile)) continue;
        copyFileSync(srcFile, join(tmpDir, fileName));
        later(fileName, 'file');
      }

      // 4b. After the last copy, before any checksum, the manifest, the encryption and the upload:
      // what the contained sinks erase leaves every copy (`contained-copy.ts`). A throw fails the
      // backup; the temp dir goes below. Then each entry is taken from its file as it is now, and
      // the entry of a file the strip left out goes.
      containedLeftOut = this.stripContainedCopies(tmpDir);
      for (let i = files.length - 1; i >= 0; i--) {
        const entry = files[i]!;
        if (!owed.has(entry)) continue;
        if (entry.type !== 'sqlite' && !existsSync(join(tmpDir, entry.path))) {
          files.splice(i, 1);
          continue;
        }
        Object.assign(entry, this.fileEntry(tmpDir, entry.path, entry.type === 'sqlite' ? 'sqlite' : 'file'));
      }

      // 5. Encryption (optional)
      //
      // `this.encrypt` is safe to read as "this archive IS ciphertext" only because the
      // constructor derives it with the same predicate this branch asks for. An earlier draft
      // also carried a separate `didEncrypt`, set inside this branch, so the manifest would
      // record the pass rather than the intent. It was removed: with one predicate the two are
      // identical, no mutation could tell them apart, and a redundancy no test can see is worse
      // than none — it makes the coverage look larger than it is. The `&& this.vaultKey` below is
      // type narrowing for `deriveBackupKey`, not a second condition.
      if (this.encrypt && this.vaultKey) {
        const key = deriveBackupKey(this.vaultKey);
        for (const entry of files) {
          if (entry.type === 'directory') continue;
          const filePath = join(tmpDir, entry.path);
          if (!existsSync(filePath)) continue;
          encryptFile(filePath, filePath, key);
          // Update checksum and size after encryption
          entry.checksum_sha256 = computeFileChecksum(filePath);
          entry.size_bytes = statSync(filePath).size;
        }
      }

      // 6. Read version
      let version = 'unknown';
      try {
        const { fileURLToPath } = await import('node:url');
        const { dirname } = await import('node:path');
        const thisDir = dirname(fileURLToPath(import.meta.url));
        const pkgPath = join(thisDir, '..', '..', 'package.json');
        if (existsSync(pkgPath)) {
          const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version?: string };
          if (pkg.version) version = pkg.version;
        }
      } catch { /* best effort */ }

      // 7. Build manifest
      const stampedAny = stampedLeftOut.tables + stampedLeftOut.cards > 0;
      const containedAny = containedLeftOutAny(containedLeftOut);
      const checksum = computeManifestChecksum(files.filter(f => f.type !== 'directory'));
      const manifest: BackupManifest = {
        version,
        created_at: new Date().toISOString(),
        lynox_dir: this.lynoxDir,
        encrypted: this.encrypt,
        files,
        checksum,
        ...(workspace !== undefined || stampedAny || containedAny ? {
          coverage: {
            ...(workspace !== undefined ? { workspace } : {}),
            ...(stampedAny ? { stamped_left_out: { ...stampedLeftOut } } : {}),
            ...(containedAny ? { contained_left_out: { ...containedLeftOut } } : {}),
          },
        } : {}),
      };
      // Truthy, not `!== null`, as in the constructor: an empty string is not key material.
      if (this.vaultKey) {
        manifest.auth = { alg: 'hmac-sha256', mac: manifestMac({ ...manifest }, deriveManifestKey(this.vaultKey)) };
      }

      const manifestText = JSON.stringify(manifest, null, 2);
      const manifestBytes = Buffer.byteLength(manifestText);
      // The bound every read holds: over it, fail by name here (the catch below removes the temp)
      // rather than report a backup that restore, verify and the list would refuse.
      if (manifestBytes > this.manifestMax) throw new Error(manifestOverBound(manifestBytes, this.manifestMax));
      writeFileSync(join(tmpDir, 'manifest.json'), manifestText, { mode: 0o600 });

      // 8. Atomic rename tmp → final
      renameSync(tmpDir, finalDir);

      // An erasure that began while the copy was made: the copy does not stay, checked or not, nor go up to Drive.
      if (this.storeErasureSeen() !== seen) {
        // Broken before anything else. Then it goes back to its temp name, still in flight, so no list
        // takes it, after a restart either; a removal that fails leaves a temp that goes after 24 h
        // unchanged, at the next backup. If that rename fails, it is removed under its own name, manifest first.
        this._broken.add(timestamp);
        let gone = finalDir;
        try {
          renameSync(finalDir, tmpDir);
          gone = tmpDir;
        } catch { /* removed under its own name below */ }
        try {
          rmSync(join(gone, 'manifest.json'), { force: true });
          rmSync(gone, { recursive: true, force: true });
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code ?? 'unknown error';
          process.stderr.write(gone === tmpDir
            ? `[lynox:backup] A backup made while a store connection's data began to be erased could not be removed (${code}) — it is no longer listed, and goes after 24 h unchanged, at the next backup\n`
            : `[lynox:backup] A backup made while a store connection's data began to be erased could not be removed (${code}) — remove the newest backup folder by hand\n`);
        }
        return erasureRefused(this.lynoxDir, start);
      }

      // 9. Verify (skip SQLite integrity for encrypted backups — files are ciphertext)
      const verifiableFiles = files.filter(f => f.type !== 'directory');
      const verifyFiles = this.encrypt
        ? verifiableFiles.map(f => f.type === 'sqlite' ? { ...f, type: 'file' as const } : f)
        : verifiableFiles;
      const verification = verifyBackup(finalDir, verifyFiles, this.checkDir);
      if (!verification.valid) {
        // Under a bound it does not stay: as the newest it would send the good one before it away.
        // The copy a restore takes first does: it goes on, and this is all there is of what it replaces.
        let path = finalDir;
        if (this.maxAgeDays !== undefined && !keepUnverified) {
          rmSync(finalDir, { recursive: true, force: true });
          path = '';
        }
        return {
          success: false,
          path,
          manifest,
          duration_ms: Date.now() - start,
          error: `Verification failed: ${verification.errors.join('; ')}`,
        };
      }
      this._whole.add(timestamp);

      // 10. Upload to Google Drive (best-effort — local backup is the primary)
      //
      // The conditions, each asked where it can change:
      //
      //   `_uploadAllowed()`   — the user's opt-in, evaluated HERE rather than at boot.
      //   `manifest.encrypted` — whether this archive is ciphertext.
      //   (tier)               — asked where `driveBackupAllowed()` is called, in `Engine.init`,
      //                          because it is derived from the environment and cannot change in
      //                          a running process. Deliberately NOT in `_uploadAllowed()` too:
      //                          checking it in both places was a compensating pair that no
      //                          single mutant could expose.
      //
      // ⚠ BEFORE REUSING THIS CLASS: an uploader attached by an EMBEDDER is gated by NEITHER of
      // them. Not by tier, which lives at the engine's wiring; and not by consent, because
      // `uploadAllowed` defaults to `() => true` for a caller that does not pass one — which is
      // the right default for someone who attaches an uploader deliberately, and the more
      // dangerous half to not know. What makes it safe inside this product is that the engine
      // passes the predicate and attaches nothing on a provisioned instance. An embedder gets
      // only the encryption condition for free.
      //
      // Why the opt-in is asked at upload time and not once at wiring: the engine's `init()` runs
      // once, so a gate there enforces "the setting was true at the last boot", not "the user
      // wants this now". Revoking `backup_gdrive` would have kept uploading until the process
      // restarted — fail-open, and the same class `_reconcileBugsink` exists to close for the
      // privacy toggle. A predicate handed in at construction reads the engine's live config on
      // every call, so a RELOAD takes effect at once and in both directions.
      //
      // ⚠ "A reload", precisely: nothing watches `config.json`. `Engine.reloadUserConfig` is what
      // makes a change live, and `PUT /api/config` is the route that calls it — so a change made
      // that way takes effect at once, and a HAND-EDITED file does not until something calls that
      // route or the process restarts. `features/backup.md` states both halves for users.
      //
      // Deliberately named rather than counted: every stale claim this file has carried was a
      // COUNT or a POSITION ("three ways", "exactly two callers", "the wiring below"). A sentence
      // that names a symbol can go incomplete; one that counts goes false.
      //
      // `manifest.encrypted` is the property and not a correlate because ONE predicate decides
      // encryption: the constructor's `config.encrypt && !!vaultKey` is exactly what step 5 acts
      // on. Reading the environment variable here would be the proxy — that answers whether a key
      // exists somewhere, not whether THIS archive was encrypted.
      //
      // ⚠ What "encrypted" does NOT cover: `manifest.json` is written in step 7, AFTER the
      // encryption pass, and the uploader walks the directory rather than `files[]`, so the
      // manifest goes up in the clear — file paths, sizes, checksums and the data directory's
      // absolute path. `features/backup.md` says so under "What Drive can see"; it is a property
      // of the design (the remote listing parses that manifest), not an oversight.
      if (this._gdriveUploader) {
        if (this._uploadsPaused > 0) {
          process.stderr.write(
            '[lynox:backup] Google Drive upload skipped — Google is being disconnected. '
            + 'The local backup is intact.\n',
          );
        } else if (!this._uploadAllowed()) {
          // Nothing to say: not opting in is the normal state, and a line here would fire on
          // every backup of every instance that never asked for an upload.
        } else if (!manifest.encrypted) {
          process.stderr.write(
            '[lynox:backup] Google Drive upload skipped — this backup is not encrypted. '
            + 'Set LYNOX_VAULT_KEY to a non-empty value (and do not set backup_encrypt to false) '
            + 'to upload. The local backup is intact.\n',
          );
        } else {
          // The result is NOT discarded, and that is the point: the real uploader does not throw
          // on a refusal — a missing `drive.file` scope, an API error and a network failure all
          // come back as `{ success: false, error }`. Discarding it made every genuine upload
          // failure silent while the code claimed its refusals were written, which is the same
          // defect one level up.
          this._uploading++;
          try {
            const result = await this._gdriveUploader.upload(finalDir, manifest);
            if (!result.success) {
              process.stderr.write(`[lynox:backup] Google Drive upload failed — local backup is intact${backupFailureDetail(result.error, 'unknown error')}\n`);
            }
          } catch (err: unknown) {
            // A throw is the unexpected path; the uploader reports refusals by return value.
            process.stderr.write(`[lynox:backup] Google Drive upload failed — local backup is intact: ${processErrorText(err)}\n`);
          } finally {
            this._uploading--;
          }
        }
      }

      if (skipped.length > 0) {
        process.stderr.write(`[lynox:backup] ${String(skipped.length)} workspace entries are not in this backup (links, special files or names that are not UTF-8): ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? ', …' : ''}\n`);
      }
      if (workspace !== undefined) {
        process.stderr.write('[lynox:backup] The workspace files are not in this backup: in shell sidecar mode lynox does not read the shared workspace tree. Back them up where the workspace is managed.\n');
      }
      return {
        success: true, path: finalDir, manifest, duration_ms: Date.now() - start,
        ...(skipped.length > 0 ? { skipped } : {}),
        ...(workspace !== undefined ? { workspace } : {}),
        ...(manifest.coverage?.stamped_left_out !== undefined ? { stamped_left_out: { ...manifest.coverage.stamped_left_out } } : {}),
        ...(manifest.coverage?.contained_left_out !== undefined ? { contained_left_out: { ...manifest.coverage.contained_left_out } } : {}),
      };
    } catch (err: unknown) {
      // Cleanup temp dir on failure
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ok */ }
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        path: '',
        manifest: { version: 'unknown', created_at: '', lynox_dir: this.lynoxDir, encrypted: false, files: [], checksum: '' },
        duration_ms: Date.now() - start,
        error: msg,
      };
    } finally {
      BACKUP_TEMPS_IN_FLIGHT.delete(tmpDir);
    }
  }

  /** engine.db's erasure record as a backup compares it (`erasureStampInFile`): null while a mark is open or it cannot be read; a seam for tests. */
  protected storeErasureSeen(): string | null {
    return erasureStampInFile(join(this.lynoxDir, 'engine.db'));
  }

  // ── Restore ──

  /**
   * Whether the filesystem holding the data-dir folder `relDir` folds names (`namesFoldAt`, through
   * the data dir's anchor); a seam for tests on one that does not.
   */
  protected namesFold(anchor: WorkspaceAnchor, relDir: string): boolean {
    return namesFoldAt(anchor, relDir);
  }

  /**
   * Restore a backup over the data dir. Under the restore lock (`restore-lock.ts`: in this process,
   * and through a lock file in the data dir for other processes), shared with the migration import: a second restore, or an import, is refused at once while it is
   * held. A second restore would take a second safety backup of a data dir the first is about to
   * replace, then replace it again, and the first one's restart would cut it off. After a restore
   * that succeeded the lock stays held: the caller ends the process so the engine opens the restored
   * files, and until then nothing may replace them again. A restore that failed releases it.
   */
  async restoreBackup(backupPath: string, options: RestoreOptions = {}): Promise<RestoreResult> {
    let heldBy: ReturnType<typeof takeRestoreLock>;
    try {
      heldBy = takeRestoreLock('restore', this.lynoxDir);
    } catch (err) {
      // A lock file that cannot be written: refused like any failure, as a result rather than a throw.
      return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: 0, error: err instanceof Error ? err.message : 'The restore lock could not be taken.' };
    }
    if (heldBy !== null) {
      return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: 0, code: restoreLockCode(heldBy.holder, heldBy.unchecked), error: restoreLockRefusal(heldBy.holder, 'restore', heldBy.unchecked) };
    }
    let succeeded = false;
    this._running++;
    try {
      const result = await this._restoreBackup(backupPath, options);
      succeeded = result.success;
      return result;
    } finally {
      this._running--;
      // Held on success until the process exits; released on any failure.
      if (!succeeded) releaseRestoreLock('restore');
    }
  }

  /** A handle on the data dir as resolved now; a seam for tests on a platform without one, or an open that fails. */
  protected openDataDirAnchor(): WorkspaceAnchor {
    return openAnchor(realpathSync(this.lynoxDir));
  }

  /** Whether the filesystem holding the data-dir folder `dir` folds names, asked by name (`filesystemFoldsNames`); a seam for tests. */
  protected namesFoldByName(dir: string): boolean {
    return filesystemFoldsNames(dir);
  }

  /** Whether the filesystem holding the workspace folder `relDir` folds names (`namesFoldAt`); a seam for tests. */
  protected workspaceNamesFold(anchor: WorkspaceAnchor, relDir: string): boolean {
    return namesFoldAt(anchor, relDir);
  }

  /**
   * The first pair of the data-dir set `paths` that the filesystem folds, asked through an anchor on
   * the data dir as resolved now (closed again here). Where the platform has no fd-relative open
   * (Windows), asked by name, as the restore there writes by name.
   */
  private dataDirFoldedPair(paths: readonly string[]): FoldPair | null {
    let anchor: WorkspaceAnchor;
    try {
      anchor = this.openDataDirAnchor();
    } catch (err: unknown) {
      if (err instanceof WorkspaceAccessError && err.code === 'UNSUPPORTED') {
        return foldedPairOn(paths, relDir => nearestExistingDir(this.lynoxDir, relDir), dir => this.namesFoldByName(dir));
      }
      const [a, b] = foldedPairs(paths)[0] as [string, string];
      return { a, b, folds: false, error: err };
    }
    try {
      return foldedPairOn(paths, relDir => nearestExistingRel(anchor, relDir), relDir => this.namesFold(anchor, relDir));
    } finally {
      closeAnchor(anchor);
    }
  }

  private async _restoreBackup(backupPath: string, options: RestoreOptions): Promise<RestoreResult> {
    const start = Date.now();

    // A restore replaces engine.db, and with it the mark that fences a store connection being
    // erased: the connection could be contained again and the erasure's record would be lost.
    if (erasureOpenInFile(join(this.lynoxDir, 'engine.db'))) {
      return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start, code: 'store_erasure_open', error: storeErasureRestoreRefusal(undefined, erasureFailedInFile(join(this.lynoxDir, 'engine.db'))) };
    }

    // Only a backup the list shows: a folder in the backup folder, under the name it stands there by.
    if (resolve(dirname(backupPath)) !== resolve(this.backupDir) || !this.listedName(basename(backupPath))) {
      return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start, error: 'Refusing to restore: not a backup the backup list shows. Nothing was replaced.' };
    }

    // Load and validate manifest
    const manifestPath = join(backupPath, 'manifest.json');
    if (!existsSync(manifestPath)) {
      return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start, error: 'Missing manifest.json' };
    }

    const read = readManifestFile(manifestPath, this.manifestMax);
    if (!read.ok && (read.why === 'link' || read.why === 'too-large')) {
      return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start, error: `Refusing to restore: ${manifestRefusal(read.why, this.manifestMax)}. Nothing was replaced.` };
    }

    let manifest: BackupManifest;
    try {
      if (!read.ok) throw new Error(read.why);
      manifest = JSON.parse(read.raw.toString('utf-8')) as BackupManifest;
    } catch {
      return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start, error: 'Invalid manifest.json' };
    }

    if (manifest === null || typeof manifest !== 'object') {
      return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start, error: 'Invalid manifest.json' };
    }

    // Before anything reads or writes by an entry's path: the manifest is not authenticated, and
    // a backup downloaded from Drive carries whatever its root's writers put there.
    const unrestorable = unrestorableEntry(manifest.files);
    if (unrestorable !== null) {
      return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start, error: `Backup manifest names a path outside the backup — refusing to restore: ${unrestorable}` };
    }

    // Before anything reads an entry (the verify pass, the key probe, staging): no link inside the
    // backup may lead a read to a file of this machine.
    const linked = backupSourceRefusal(backupPath, manifest.files);
    if (linked !== null) {
      return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start, error: `Refusing to restore: ${linked.text}. Nothing was replaced.` };
    }

    // Written only where `isBackedUpEntryPath` allows. The rest is named in the result, not refused: a
    // backup holding a name the inventory has since renamed must stay restorable.
    const isWritten = (entry: BackupFileEntry): boolean => entry.type !== 'directory' && isBackedUpEntryPath(entry.path);
    const written = manifest.files.filter(isWritten);
    // A restore temp left in a backed-up directory is nobody's file: not written, not named.
    const skipped = manifest.files.filter(entry => entry.type !== 'directory' && !isWritten(entry) && !isTempName(entry.path)).map(entry => entry.path);
    // A name of the restore's own stage shape is named with its reason: written back, the next
    // restore would sweep it from its folder as a crashed restore's leftover.
    const skippedReasons: Record<string, string> = {};
    for (const path of skipped) {
      if (isDataDirRestoreStage(path)) skippedReasons[path] = RESTORE_STAGE_SKIPPED;
    }
    const duplicate = duplicateEntry(written.map(entry => entry.path));
    if (duplicate !== null) {
      return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start, error: `Backup manifest names a path twice — refusing to restore: ${JSON.stringify(duplicate)}` };
    }

    // The manifest decides what is written and whether it is decrypted, and anyone who can write
    // into the backup (or the Drive folder it came from) can write the manifest. Without a MAC
    // under this vault key, the restore needs the caller's explicit word.
    const provenance = this.provenanceOf(manifest);
    if (provenance !== 'verified' && options.allowUnverified !== true) {
      return {
        success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start,
        code: 'unverified_backup', provenance,
        error: `${UNVERIFIED_REASON[provenance]} Restore it only if you know where it came from, and confirm the restore without proof of origin.`,
      };
    }

    // In shell sidecar mode nothing is staged into the shared tree (PRD D7, walker 4). Decided by
    // CONTENT, on the manifest whose origin was just checked: a backup made in this mode holds no
    // workspace entries (walker 1) and stays restorable. Entries outside the manifest are never
    // staged, so a backup cannot hide workspace files from this check.
    if (shellIsolation().kind === 'sidecar' && written.some(entry => entry.path.startsWith(WORKSPACE_PREFIX))) {
      return {
        success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start,
        code: 'workspace_sidecar_mode', error: restoreRefusal(),
      };
    }

    // Refuse to restore an encrypted backup with no key: the decrypt branch
    // below would be skipped and the raw ciphertext copied OVER the live
    // plaintext DBs, silently corrupting them. Fail before touching anything.
    if (manifest.encrypted && !this.vaultKey) {
      return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start, error: 'Backup is encrypted but no vault key is available — refusing to restore (would overwrite live data with ciphertext).' };
    }

    // A shell that does not run apart from lynox reaches the data dir, so stamped data (what a chat
    // read through a store connection: tables in datastore.db, keyword cards in engine.db) is not
    // kept there. A backup that holds it is refused before anything is written: before the verify
    // pass, which makes its check directory in the data dir, and before the safety backup. Read and
    // decrypted in memory. Bytes that are not the ones the manifest names are refused by the verify
    // pass below. Bytes that do not decrypt are refused by the key probe when they are its entry,
    // otherwise by the decrypt while staging, after the safety backup and before any live file is
    // replaced. A database that cannot be read to tell is refused here.
    if (shellIsolation().kind !== 'sidecar') {
      for (const store of Object.keys(STAMP_HOLDING_DBS) as StampHoldingDb[]) {
        const entry = written.find(e => e.path === store);
        if (entry === undefined) continue;
        let bytes: Buffer;
        try {
          const raw = readEntryBytes(join(backupPath, entry.path), entry, manifest.encrypted);
          bytes = manifest.encrypted && this.vaultKey ? decryptBuffer(raw, deriveBackupKey(this.vaultKey), entry.path) : raw;
        } catch {
          continue;
        }
        let stamped: boolean;
        try {
          stamped = stampedDataInDbBytes(bytes, store);
        } finally {
          if (manifest.encrypted) bytes.fill(0);
        }
        if (stamped) {
          return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start, code: 'stamped_without_isolation', error: RESTORE_STAMPED_REFUSAL };
        }
      }
    }

    // Verify the backup's own integrity (size + checksum + SQLite integrity)
    // BEFORE overwriting any live file — a truncated/corrupt archive must never
    // be promoted over good data. Mirror createBackup's verify: skip the SQLite
    // integrity check for encrypted files (they are ciphertext on disk).
    const verifiableFiles = manifest.files.filter(f => f.type !== 'directory');
    const verifyFiles = manifest.encrypted
      ? verifiableFiles.map(f => (f.type === 'sqlite' ? { ...f, type: 'file' as const } : f))
      : verifiableFiles;
    const preVerify = verifyBackup(backupPath, verifyFiles, this.checkDir);
    if (!preVerify.valid) {
      return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start, error: `Backup verification failed — refusing to restore: ${preVerify.errors.slice(0, 3).join('; ')}` };
    }

    // Validate the decryption key BEFORE the destructive loop. All files share
    // one derived key, so a WRONG/rotated key (present, but not matching) fails
    // AES-GCM auth on the first decrypt — but only MID-loop, after earlier files
    // were already written over live DBs. Pre-flight one decrypt in memory
    // and refuse on failure, so a wrong key can't partially corrupt
    // live data. (checksum verify above can't detect this — the ciphertext is
    // intact; only the key is wrong.)
    if (manifest.encrypted && this.vaultKey) {
      const probe = manifest.files.find(e => e.type !== 'directory');
      if (probe) {
        // Read as the restore reads every file (`readEntryBytes`): no link followed, no FIFO waited
        // on, only the bytes the verify pass checked. A file swapped in since is refused by name.
        let raw: Buffer;
        try {
          raw = readEntryBytes(join(backupPath, probe.path), probe, true);
        } catch (err) {
          return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start, error: err instanceof Error ? err.message : String(err) };
        }
        try {
          // In memory: no plaintext beside the backup, and a read-only backup is not taken for a wrong key.
          decryptBuffer(raw, deriveBackupKey(this.vaultKey), probe.path).fill(0);
        } catch {
          return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start, error: 'Backup decryption failed — the vault key does not match this backup; refusing to restore (avoids partially overwriting live data).' };
        }
      }
    }

    // Before the safety backup and before anything is staged: a target the swap could not take
    // would fail it halfway, after earlier files were already replaced. Both sets: `stageIn`
    // compares its paths as written.
    const dataDirEntries = written.filter(entry => !entry.path.startsWith(WORKSPACE_PREFIX));
    const workspaceEntries = written.filter(entry => entry.path.startsWith(WORKSPACE_PREFIX));
    // A link on the way first: the fold probe below writes a file in the folder of a pair.
    for (const entry of dataDirEntries) {
      const problem = liveTargetProblem(this.lynoxDir, entry.path, true);
      if (problem !== null) {
        return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start, error: `Refusing to restore: ${problem}. Nothing was replaced.` };
      }
    }
    // After the link checks above, and through the data dir's anchor: the probe file is made
    // without following a link, in the folder the pair would be written to.
    const dataPaths = dataDirEntries.map(entry => entry.path);
    if (foldedPairs(dataPaths).length > 0) {
      const dataPair = this.dataDirFoldedPair(dataPaths);
      if (dataPair !== null) {
        return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start, error: foldRefusal(dataPair) };
      }
    }
    // The workspace set is asked inside its root, through the root's anchor: the root may live
    // outside the data dir, on another filesystem. Only when a pair exists is the root made.
    const workspaceRels = workspaceEntries.map(entry => entry.path.slice(WORKSPACE_PREFIX.length));
    if (foldedPairs(workspaceRels).length > 0) {
      let workspacePair: FoldPair | null;
      // The folder a refusal names is found under the root the lease opened, by its absolute path.
      let rootPath: string | null = null;
      try {
        const lease = leaseWorkspaceFor(this.lynoxDir, { create: true });
        if (lease === null) throw new Error('the workspace root could not be made');
        try {
          const anchor = lease.access.anchor;
          rootPath = lease.access.root.path;
          workspacePair = foldedPairOn(workspaceRels, relDir => nearestExistingRel(anchor, relDir), relDir => this.workspaceNamesFold(anchor, relDir));
        } finally {
          lease.release();
        }
      } catch (err: unknown) {
        const [a, b] = foldedPairs(workspaceRels)[0] as [string, string];
        workspacePair = { a, b, folds: false, error: err };
      }
      if (workspacePair !== null) {
        const root = rootPath;
        const place = (rel: string): string => (root !== null ? join(root, rel) : `${WORKSPACE_PREFIX}${rel}`);
        return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start, error: foldRefusal(workspacePair, WORKSPACE_PREFIX, place) };
      }
    }
    // The folder and file checks after the fold checks: on a filesystem that folds, they would find
    // the other name of a folded pair and give the wrong reason.
    for (const entry of dataDirEntries) {
      const problem = liveTargetProblem(this.lynoxDir, entry.path);
      if (problem !== null) {
        return { success: false, pre_restore_backup_path: '', files_restored: 0, duration_ms: Date.now() - start, error: `Refusing to restore: ${problem}. Nothing was replaced.` };
      }
    }

    // Safety: attempt backup of current state before restore (best-effort, don't block restore on failure)
    let safetyPath = '';
    try {
      const safetyBackup = await this.createBackup({ keepUnverified: true });
      if (safetyBackup.success) {
        safetyPath = safetyBackup.path;
      }
      // If safety backup fails (e.g. corrupted DB from previous failed restore), proceed anyway
    } catch { /* safety backup is best-effort */ }

    try {
      let filesRestored = 0;
      const needsDecrypt = manifest.encrypted && this.vaultKey;
      const key = needsDecrypt ? deriveBackupKey(this.vaultKey!) : null;

      // Two-phase restore: STAGE every file to a sibling temp path first, then
      // SWAP them into place with atomic renames. The failure-prone work (decrypt
      // of a bad chunk, a copy hitting a full disk / I/O error) all runs in the
      // staging phase BEFORE any live file is touched — if staging throws, no
      // live file was written and the pre-restore safety backup remains the
      // recovery point. Each swap is atomic PER FILE (rename on the same
      // filesystem), so no single DB is ever left partial or half-written. A
      // crash between two renames could leave the SET half old / half new, but
      // every file stays individually consistent and the safety backup covers a
      // full recovery.
      // The data-dir set is written through a handle on the data dir, every folder on the way and
      // every file opened without following a link (`stageIn`), so a link set after the checks
      // above is refused, not written through. The handle is the data dir as resolved now.
      let dataStaged: StagedWrite | null = null;
      let workspaceStaged: { staged: StagedWrite; release: () => void } | null = null;
      let dataAnchor: WorkspaceAnchor | null;
      try {
        dataAnchor = this.openDataDirAnchor();
      } catch (err) {
        if (!(err instanceof WorkspaceAccessError && err.code === 'UNSUPPORTED')) throw err;
        dataAnchor = null;
      }
      try {
        try {
          // Checked again here: the safety backup ran in between, and so may anything else.
          for (const entry of dataDirEntries) {
            const problem = liveTargetProblem(this.lynoxDir, entry.path);
            if (problem !== null) throw new Error(`Refusing to restore: ${problem}. Nothing was replaced.`);
          }
          const swept = new Set<string>();
          for (const entry of dataDirEntries) {
            const relDir = dirname(entry.path) === '.' ? '' : dirname(entry.path);
            if (dataAnchor !== null && !swept.has(relDir)) { removeStagingTemps(dataAnchor, relDir); swept.add(relDir); }
          }
          const source = function* (): Iterable<StageEntry> {
            for (const entry of dataDirEntries) {
              const raw = readEntryBytes(join(backupPath, entry.path), entry, manifest.encrypted === true);
              yield { rel: entry.path, data: key !== null ? decryptBuffer(raw, key, entry.path) : raw };
            }
          };
          dataStaged = dataAnchor !== null
            ? stageIn(dataAnchor, '', source(), { fileMode: 0o600, dirMode: 0o700, temps: 'restore' })
            : stageByName(this.lynoxDir, source());
          // Staged only once the data-dir set is, and committed only after it is swapped: a
          // failure in staging EITHER set leaves every live file as it was.
          if (workspaceEntries.length > 0) workspaceStaged = this.stageWorkspaceIn(backupPath, workspaceEntries, key);
        } catch (stageErr) {
          // Staging failed before any live file was touched: drop the data-dir set's temps
          // (`stageIn` removes its own when it fails) and abort the whole restore.
          dataStaged?.abort();
          throw stageErr;
        }

        // Swap phase: one rename per file over the live files, in their folders' handles. All
        // bytes are already staged on the same filesystem, so each rename is atomic.
        try {
          dataStaged.commit();
          filesRestored += dataStaged.files;
        } catch (swapErr) {
          // The workspace set was never committed: its temps go, its live files stay.
          workspaceStaged?.staged.abort();
          workspaceStaged?.release();
          throw swapErr;
        }
      } finally {
        if (dataAnchor !== null) closeAnchor(dataAnchor);
      }
      if (workspaceStaged !== null) {
        try {
          workspaceStaged.staged.commit();
          filesRestored += workspaceStaged.staged.files;
        } finally {
          workspaceStaged.release();
        }
      }

      // What the backup left out of stamped data, as its manifest says: shown with the restore's result,
      // and, as in the list, only from a manifest whose origin was verified (the MAC covers `coverage`).
      const stampedLeft = provenance === 'verified' ? stampedLeftOutOf((manifest as { coverage?: unknown }).coverage) : null;
      const containedLeft = provenance === 'verified' ? containedLeftOutOf((manifest as { coverage?: unknown }).coverage) : null;
      // The view shows these once; a reload loses them, so they are also in the log.
      if (skipped.length > 0) {
        process.stderr.write(`[lynox:backup] restore did not write back ${String(skipped.length)} of the backup's entries (no current area matches their name; they stay in the backup): ${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? ', …' : ''}\n`);
      }
      return {
        success: true,
        pre_restore_backup_path: safetyPath,
        files_restored: filesRestored,
        duration_ms: Date.now() - start,
        skipped,
        ...(Object.keys(skippedReasons).length > 0 ? { skipped_reasons: skippedReasons } : {}),
        ...(stampedLeft !== null ? { stamped_left_out: stampedLeft } : {}),
        ...(containedLeft !== null ? { contained_left_out: containedLeft } : {}),
      };
    } catch (err: unknown) {
      return {
        success: false,
        pre_restore_backup_path: safetyPath,
        files_restored: 0,
        duration_ms: Date.now() - start,
        error: withoutFdPaths(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  /**
   * The provenance the list shows for one backup: from the cache while the manifest's bytes hash to
   * `digest`, the digest they were checked under; checked afresh and kept otherwise. The digest and
   * the manifest come from the same read.
   */
  private listProvenance(name: string, digest: string, manifest: BackupManifest): BackupProvenance {
    const cached = this._listProvenance.get(name);
    if (cached !== undefined && cached.digest === digest) return cached.provenance;
    const provenance = this.provenanceOf(manifest);
    this._listProvenance.set(name, { digest, provenance });
    this._listProofChanged = true;
    return provenance;
  }

  /** Take the kept answers from the file into the cache, once per manager; see `_listProofRead`. */
  private readListProofFile(vaultKey: string): void {
    this._listProofRead = true;
    const path = join(this.backupDir, BACKUP_LIST_PROOF_FILE);
    let fd: number | null = null;
    try {
      // One descriptor for the check and the read: a symlink is refused at open, a FIFO is not
      // waited on, and the bound holds on the bytes read, also for a file that grows meanwhile.
      fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
      if (!fstatSync(fd).isFile()) return;
      const buf = Buffer.alloc(LIST_PROOF_MAX_BYTES + 1);
      let length = 0;
      for (let n = 1; n > 0 && length < buf.length; length += n) n = readSync(fd, buf, length, buf.length - length, null);
      if (length > LIST_PROOF_MAX_BYTES) return;
      const kept = readListProof(JSON.parse(buf.subarray(0, length).toString('utf-8')) as unknown, deriveListProofKey(vaultKey));
      if (kept === null) return;
      for (const [name, entry] of kept) if (!this._listProvenance.has(name)) this._listProvenance.set(name, entry);
    } catch {
      // No file, or one that cannot be read: every manifest is checked afresh.
    } finally {
      if (fd !== null) try { closeSync(fd); } catch { /* the answers are already taken or not */ }
    }
  }

  /**
   * Write the kept answers to the file. A write that fails leaves the old file or none, and the
   * next start checks afresh what the file does not hold; it never fails the list.
   */
  private writeListProofFile(vaultKey: string): void {
    this._listProofChanged = false;
    // `Object.fromEntries` defines each name as an own property, `__proto__` included.
    const entries = Object.fromEntries([...this._listProvenance].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    const body = { v: 1, entries };
    const text = JSON.stringify({ ...body, mac: canonicalMac(body, deriveListProofKey(vaultKey)) });
    if (Buffer.byteLength(text) > LIST_PROOF_MAX_BYTES) return;
    const path = join(this.backupDir, BACKUP_LIST_PROOF_FILE);
    // A write cut off by a crash leaves its temporary file; the next write takes it away. One of
    // another process mid-write goes too, and that process's rename then fails like any write here.
    try {
      for (const name of readdirSync(this.backupDir)) {
        if (!BACKUP_LIST_PROOF_TMP.test(name)) continue;
        // One entry that cannot go (a directory of that name, say) does not stop the rest.
        try { rmSync(join(this.backupDir, name), { force: true }); } catch { /* it stays */ }
      }
    } catch { /* a leftover stays until the next write */ }
    const tmp = `${path}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
      renameSync(tmp, path);
    } catch {
      try { rmSync(tmp, { force: true }); } catch { /* nothing more to do */ }
    }
  }

  private provenanceOf(manifest: BackupManifest): BackupProvenance {
    if (!this.vaultKey) return 'no-key';
    const auth: unknown = manifest.auth;
    if (auth === undefined) return 'none';
    const mac = (auth as { alg?: unknown; mac?: unknown } | null)?.mac;
    if ((auth as { alg?: unknown } | null)?.alg !== 'hmac-sha256' || typeof mac !== 'string' || !/^[0-9a-f]{64}$/.test(mac)) return 'mismatch';
    return manifestMacMatches(manifest as unknown as Record<string, unknown>, mac, deriveManifestKey(this.vaultKey)) ? 'verified' : 'mismatch';
  }

  // ── List ──

  /**
   * Every backup's manifest, newest first, with its `provenance`: the same check a restore makes,
   * so the list can say whether a backup's `coverage` (or its absence) is shown at all. An unsigned
   * manifest's `coverage` is whatever its writer put there.
   */
  listBackups(): BackupListEntry[] {
    if (!existsSync(this.backupDir)) return [];

    const entries = readdirSync(this.backupDir, { withFileTypes: true });
    const manifests: BackupListEntry[] = [];
    const seen = new Set<string>();
    if (this.vaultKey && !this._listProofRead) this.readListProofFile(this.vaultKey);

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      // Incomplete backups (`.tmp`) and folders `createBackup` did not name are not backups: the same
      // rule `getBackupPath` and `restoreBackup` hold.
      if (!BACKUP_FOLDER_NAME.test(entry.name) || entry.name.endsWith('.tmp')) continue;
      const manifestPath = join(this.backupDir, entry.name, 'manifest.json');
      if (!existsSync(manifestPath)) continue;
      try {
        const read = readManifestFile(manifestPath, this.manifestMax);
        if (!read.ok) {
          // Left out like any unreadable manifest, but not silently: its size is the reason.
          if (read.why === 'too-large') process.stderr.write(`[lynox:backup] ${JSON.stringify(entry.name)}: ${manifestRefusal(read.why, this.manifestMax)} — left out of the list\n`);
          continue;
        }
        const raw = read.raw;
        const manifest = JSON.parse(raw.toString('utf-8')) as BackupManifest;
        seen.add(entry.name);
        // Without a vault key there is no MAC to check (`no-key`), so nothing to keep or to hash.
        const provenance = this.vaultKey
          ? this.listProvenance(entry.name, createHash('sha256').update(raw).digest('hex'), manifest)
          : this.provenanceOf(manifest);
        manifests.push({ ...manifest, backup_id: entry.name, provenance, ...fileTotals(manifest.files) });
      } catch {
        // Skip corrupt manifests
      }
    }
    // A backup that is gone takes its cached answer with it.
    for (const name of this._listProvenance.keys()) {
      if (seen.has(name)) continue;
      this._listProvenance.delete(name);
      this._listProofChanged = true;
    }
    if (this.vaultKey && this._listProofChanged) this.writeListProofFile(this.vaultKey);

    // Sort newest first
    manifests.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return manifests;
  }

  /**
   * Whether `name` is a backup the list can show: the name `createBackup` gives a finished backup's
   * folder (never its temp), standing byte for byte in the backup folder as a folder, not a link,
   * as `listBackups` asks it. The name's form refuses a case-folded name before the folder is read.
   */
  private listedName(name: string): boolean {
    if (!BACKUP_FOLDER_NAME.test(name) || name.endsWith('.tmp')) return false;
    try {
      return readdirSync(this.backupDir, { withFileTypes: true }).some(entry => entry.name === name && entry.isDirectory());
    } catch {
      return false;
    }
  }

  /** Resolve a backup ID (directory name) to its full path, or null if the list would not show it. */
  getBackupPath(backupId: string): string | null {
    if (!this.listedName(backupId)) return null;
    const dir = join(this.backupDir, backupId);
    const manifestPath = join(dir, 'manifest.json');
    if (!existsSync(manifestPath)) return null;
    return dir;
  }

  // ── Prune ──

  /**
   * Remove backups older than the retention period. The most recent backup always stays. With
   * `keepVersions`, so do the one before the most recent and every backup whose manifest names
   * one of those versions, whatever their age: the way back across a version change (see
   * `backupBeforeUpdate`). Under {@link BackupConfig.maxAgeDays} none of that outlives the bound
   * except the newest; within it the last backup of every uninterrupted run of one version stays,
   * whoever prunes and whatever it passes, and folders with a backup's name it cannot read go by
   * their age too. A version is the package version the manifest names: two builds that carry the
   * same one count as one run, and so does every backup whose version is not known. Under the
   * bound a backup dated in the future goes by its folder's age, and the folders in
   * {@link BackupConfig.formerBackupDirs} are pruned too, each on its own. It does not wait for a
   * restore that runs in another process.
   */
  pruneBackups(retentionDays?: number | undefined, keepVersions?: readonly string[] | undefined): number {
    // A database copy a check left when its process died goes with the backups, whatever their
    // retention: never in the way of the prune itself.
    try {
      sweepStaleChecks(this.checkDir);
    } catch (err) {
      process.stderr.write(`[lynox:backup] could not clear old check copies: ${(err as NodeJS.ErrnoException).code ?? 'unknown error'}\n`);
    }
    const max = this.maxAgeDays;
    const asked = retentionDays ?? this.retentionDays;
    if (max === undefined && asked <= 0) return 0;

    const now = new Date();
    const cutoff = this.cutoffAt(now, asked);
    const maxCutoff = this.boundAt(now);
    // Under a bound the older ones go only beside a backup that is shown to be whole, the newest
    // such one, and what comes after it only when it is found broken: a copy whose check could not
    // run must not send the last good one away, nor itself.
    const keeper: Keeper = max === undefined ? { kind: 'newest' } : this.keeper(cutoff);
    if (keeper.kind === 'hold') return 0;

    const inUse = this.pruneFolder(this.backupDir, cutoff, maxCutoff, keepVersions, false, true, keeper.kind === 'older' ? keeper.name : undefined, keeper.kind === 'newest' ? [] : keeper.unchecked);
    let pruned = inUse.pruned;
    if (max !== undefined) {
      for (const dir of this.formerBackupDirs) {
        // The folder in use under another name (a trailing slash, a link, a relative path) is not a
        // former one: pruned as such, its newest would lose its place.
        if (sameBackupFolder(dir, this.backupDir)) continue;
        try {
          // Nothing is written to a former folder again, so its newest would never age out: it is
          // kept past the bound only while the folder in use holds no backup it can read.
          pruned += this.pruneFolder(dir, cutoff, maxCutoff, keepVersions, true, !inUse.hasBackup).pruned;
        } catch { /* best effort: the folder in use is pruned either way */ }
      }
    }
    return pruned;
  }

  /** A backup older than this goes under the bound, {@link BACKUP_BOUND_MARGIN_MS} before it is reached. */
  private boundAt(at: Date): Date {
    return new Date(at.getTime() - (this.maxAgeDays ?? 0) * 24 * 60 * 60_000 + BACKUP_BOUND_MARGIN_MS);
  }

  /** The same for a retention of `days`. Under a bound a longer or switched-off one counts as the bound. */
  private cutoffAt(at: Date, days: number): Date {
    if (this.maxAgeDays === undefined) return daysBefore(at, days);
    const bound = this.boundAt(at);
    const asked = days > 0 ? daysBefore(at, days) : bound;
    return asked > bound ? asked : bound;
  }

  /**
   * Which backups stay past the bound in the folder in use when the prune removes what is past
   * `cutoff` ({@link Keeper}). The newest is checked first and then each one before it, until one is
   * usable; one found broken is passed over, one whose check could not run is passed over and kept.
   * The checks run only when something would go.
   */
  private keeper(cutoff: Date): Keeper {
    const { backups } = this.scanFolder(this.backupDir, false);
    const newest = backups[backups.length - 1];
    if (newest === undefined || this._whole.has(newest.name)) return { kind: 'newest' };
    const former = this.formerBackupDirs.filter((dir) => !sameBackupFolder(dir, this.backupDir));
    const formerPast = former.some((dir) => {
      try { return this.scanFolder(dir, true).backups.some((b) => b.createdAt < cutoff); } catch { return false; }
    });
    if (!formerPast && !backups.slice(0, -1).some((b) => b.createdAt < cutoff)) return { kind: 'newest' };
    const unchecked: string[] = [];
    for (let i = backups.length - 1; i >= 0; i--) {
      const name = backups[i]!.name;
      const state = this.checkState(name);
      if (state === 'unknown') unchecked.push(name);
      if (state !== 'usable') continue;
      return i === backups.length - 1 ? { kind: 'newest' } : { kind: 'older', name, unchecked };
    }
    // None here is usable; one in a former folder may be, and its folder is pruned without a check.
    return formerPast ? { kind: 'hold' } : { kind: 'none', unchecked };
  }

  /**
   * What the check of a backup in the folder in use finds: `usable`, shown whole, by its proof of
   * origin where there is a vault key and by the check of its files; `broken`, something in it is
   * shown broken or not of this instance; `unknown`, the check could not run. Asked once per backup
   * and process; `unknown` again after {@link UNCHECKED_RETRY_MS}.
   */
  private checkState(name: string): 'usable' | 'broken' | 'unknown' {
    if (this._whole.has(name)) return 'usable';
    if (this._broken.has(name)) return 'broken';
    const since = this._unchecked.get(name);
    if (since !== undefined && Date.now() - since < UNCHECKED_RETRY_MS) return 'unknown';
    const path = join(this.backupDir, name);
    let state: 'usable' | 'broken' | 'unknown';
    try {
      const read = readManifestFile(join(path, 'manifest.json'), this.manifestMax);
      if (!read.ok) {
        state = read.why === 'unreadable' ? 'unknown' : 'broken';
      } else {
        const origin = this.provenanceOf(JSON.parse(read.raw.toString('utf-8')) as BackupManifest);
        if (origin === 'none' || origin === 'mismatch') {
          state = 'broken';
        } else {
          const verified = this.verifyBackup(path);
          state = verified.valid ? 'usable' : verified.inconclusive === true ? 'unknown' : 'broken';
        }
      }
    } catch (err) {
      // A manifest that is no JSON is broken; anything else stopped the check.
      state = err instanceof SyntaxError ? 'broken' : 'unknown';
    }
    this._unchecked.delete(name);
    if (state === 'usable') this._whole.add(name);
    if (state === 'broken') this._broken.add(name);
    if (state === 'unknown') this._unchecked.set(name, Date.now());
    return state;
  }

  /** The cutoff {@link BACKUP_HOLD_WARN_MS} before the bound at `at`. */
  private warnAt(at: Date): Date {
    return new Date(this.boundAt(at).getTime() + BACKUP_HOLD_WARN_MS);
  }

  /**
   * Whether, at `at`, a check that could not run keeps a backup within {@link BACKUP_HOLD_WARN_MS} of
   * the bound, or past it: one that could not be checked is that old, or the one kept in place of
   * the newest is, while one after it could not be checked.
   */
  private heldByChecks(at: Date): boolean {
    const warn = this.warnAt(at);
    const keeper = this.keeper(warn);
    if (keeper.kind === 'hold') return true;
    if (keeper.kind === 'newest' || keeper.unchecked.length === 0) return false;
    const { backups } = this.scanFolder(this.backupDir, false);
    const kept = keeper.kind === 'older' ? keeper.name : backups[backups.length - 1]?.name;
    return backups.some((b) => (b.name === kept || keeper.unchecked.includes(b.name)) && b.createdAt < warn);
  }

  /**
   * Whether, at `at`, a backup within {@link BACKUP_HOLD_WARN_MS} of the bound or past it stays
   * because something could not be checked: a newer backup's check, or its own manifest, which this
   * process cannot read. The prune removes none of them, so the term is kept by hand, and the caller
   * says so early enough for that.
   */
  checksHeld(at: Date): boolean {
    if (this.maxAgeDays === undefined) return false;
    if (this.heldByChecks(at)) return true;
    const warn = this.warnAt(at);
    const unreadable = (dir: string, namedOnly: boolean): boolean => {
      try {
        return this.scanFolder(dir, namedOnly).unread.some((name) => manifestUnreadable(join(dir, name)) && unreadSince(dir, name) < warn);
      } catch { return false; }
    };
    return unreadable(this.backupDir, false) || this.formerBackupDirs.some((dir) => !sameBackupFolder(dir, this.backupDir) && unreadable(dir, true));
  }

  /** One folder's backups, oldest first, and the folders with a backup's name that cannot be read as one. */
  private scanFolder(dir: string, namedOnly: boolean): { backups: Array<{ name: string; createdAt: Date; version: unknown }>; unread: string[] } {
    const max = this.maxAgeDays;
    if (!existsSync(dir)) return { backups: [], unread: [] };
    const now = Date.now();

    const entries = readdirSync(dir, { withFileTypes: true });
    const backups: Array<{ name: string; createdAt: Date; version: unknown }> = [];
    // Folders with a backup's name the prune cannot read as one: a temp, no manifest, an unreadable
    // or undated one. Only a bound removes them, by their own age.
    const unread: string[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (namedOnly && !BACKUP_FOLDER_NAME.test(entry.name)) continue;
      if (entry.name.endsWith('.tmp')) {
        if (BACKUP_FOLDER_NAME.test(entry.name)) unread.push(entry.name);
        continue;
      }
      const manifestPath = join(dir, entry.name, 'manifest.json');
      let backup: { name: string; createdAt: Date; version: unknown } | null = null;
      if (existsSync(manifestPath)) {
        try {
          const read = readManifestFile(manifestPath, this.manifestMax);
          if (read.ok) {
            const manifest = JSON.parse(read.raw.toString('utf-8')) as BackupManifest;
            backup = { name: entry.name, createdAt: new Date(manifest.created_at), version: manifest.version };
          }
        } catch {
          backup = null;
        }
      }
      // Under a bound a date in the future is not believed: such a copy would be the newest for
      // good and never past the bound. It goes by its folder's own age instead.
      const dated = backup !== null && !Number.isNaN(backup.createdAt.getTime()) && (max === undefined || backup.createdAt.getTime() <= now);
      if (dated) backups.push(backup!);
      else if (BACKUP_FOLDER_NAME.test(entry.name) || (max !== undefined && backup !== null)) unread.push(entry.name);
    }

    // Sort oldest first; the name decides between two of the same moment.
    backups.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { backups, unread };
  }

  /**
   * Under {@link BackupConfig.maxAgeDays}: when the newest backup is within a day of the bound, take
   * a fresh one, so the prune that follows may remove the old one at the bound. The newest never
   * goes otherwise. A folder without a readable backup but with something a backup left, there or in a
   * former folder, counts as due: that goes only beside a backup that can be read. So does a newest that is not shown to be whole
   * while an older one waits to go ({@link BackupManager.keeper}), and a folder whose last backups went
   * at the bound while a fresh one was owed ({@link BackupManager.freshOwed}). No backup at all is not
   * due otherwise.
   *
   * It does not write when the disk has no room for the data twice: a run every hour that fills the
   * disk before it fails would harm the instance. `undisturbed` is asked before the copy
   * and once it is made: when something began to replace or erase the data meanwhile, the copy may
   * hold half of each and is removed again.
   */
  async refreshNewest(undisturbed: () => boolean = () => true): Promise<{ status: 'not_due' | 'made' | 'disturbed' } | { status: 'failed'; error: string }> {
    const max = this.maxAgeDays;
    if (max === undefined) return { status: 'not_due' };
    const { backups, unread } = this.scanFolder(this.backupDir, false);
    const newest = backups[backups.length - 1];
    // Owed after the last ones went at the bound under an open store erasure, until one is whole.
    const owed = this.freshOwed();
    if (newest !== undefined) {
      const young = Date.now() - newest.createdAt.getTime() < Math.max(max - 1, max / 2) * 24 * 60 * 60_000;
      // Due as well once a check that could not run holds a backup near the bound: a fresh one ends that.
      const now = new Date();
      if (!owed && young && this.keeper(this.cutoffAt(now, this.retentionDays)).kind === 'newest' && !this.heldByChecks(now)) return { status: 'not_due' };
    } else if (!owed && unread.length === 0 && !this.formerBackupDirs.some((dir) => {
      const former = this.scanFolder(dir, true);
      return former.backups.length > 0 || former.unread.length > 0;
    })) {
      return { status: 'not_due' };
    }
    if (!undisturbed()) return { status: 'disturbed' };
    const needed = 2 * this.liveBytes();
    const free = this.freeBytes(existsSync(this.backupDir) ? this.backupDir : this.lynoxDir);
    if (free < needed) return { status: 'failed', error: `not enough free disk space (${String(free)} bytes free, ${String(needed)} needed)` };
    const result = await this.createBackup();
    if (result.code === 'store_erasure_open') return { status: 'disturbed' };
    if (!result.success) return { status: 'failed', error: result.error ?? 'unknown error' };
    if (undisturbed()) {
      // Only now: a copy found disturbed above is removed, and the note stays with nothing made.
      this.clearFreshOwed();
      return { status: 'made' };
    }
    rmSync(result.path, { recursive: true, force: true });
    return { status: 'disturbed' };
  }

  /**
   * When the last usable backup passes the bound and goes, {@link BACKUP_BOUND_MARGIN_MS} before
   * {@link BackupConfig.maxAgeDays} is reached: the newest in the folder in use that is not found
   * broken (one whose check could not run counts), or, while that holds none, the newest in a former
   * folder, which is kept in its place. Null without a bound or a backup.
   */
  lastGoesAt(): Date | null {
    const max = this.maxAgeDays;
    if (max === undefined) return null;
    let newest = this.scanFolder(this.backupDir, false).backups.filter((b) => this.checkState(b.name) !== 'broken').at(-1)?.createdAt;
    if (newest === undefined) {
      for (const dir of this.formerBackupDirs) {
        if (sameBackupFolder(dir, this.backupDir)) continue;
        try {
          const at = this.scanFolder(dir, true).backups.at(-1)?.createdAt;
          if (at !== undefined && (newest === undefined || at > newest)) newest = at;
        } catch { /* a folder that cannot be read keeps nothing in place */ }
      }
    }
    return newest === undefined ? null : new Date(newest.getTime() + max * 24 * 60 * 60_000 - BACKUP_BOUND_MARGIN_MS);
  }

  /**
   * Remove every backup past the bound at `at`, the newest too, in the folder in use and the former
   * ones. Only for the one case in which the bound goes before having a backup: an open store
   * erasure holds the fresh one back, and the backups hold the data it erases. The note that a fresh
   * one is owed is written first; one that cannot be written is logged, and the removal goes on.
   * Returns how many went; {@link pastBound} says what stayed.
   */
  removePastBound(at: Date): number {
    if (this.maxAgeDays === undefined) return 0;
    const cutoff = this.boundAt(at);
    const paths: string[] = [];
    const collect = (dir: string, namedOnly: boolean): void => {
      const { backups, unread } = this.scanFolder(dir, namedOnly);
      for (const b of backups) if (b.createdAt < cutoff) paths.push(join(dir, b.name));
      for (const name of unread) if (existsSync(join(dir, name)) && unreadSince(dir, name) < cutoff) paths.push(join(dir, name));
    };
    collect(this.backupDir, false);
    for (const dir of this.formerBackupDirs) {
      if (sameBackupFolder(dir, this.backupDir)) continue;
      try { collect(dir, true); } catch { /* pastBound counts what stays */ }
    }
    if (paths.length === 0) return 0;
    try {
      this.writeFreshOwed();
    } catch (err) {
      process.stderr.write(`[lynox:backup] The note that a fresh backup is owed could not be written (${(err as NodeJS.ErrnoException).code ?? 'unknown error'}) — the backups at their age limit go anyway\n`);
    }
    let removed = 0;
    for (const path of paths) {
      try {
        rmSync(path, { recursive: true, force: true });
        removed++;
      } catch { /* pastBound counts what stays */ }
    }
    return removed;
  }

  /**
   * Whether a fresh backup is owed and none is there yet: the note of {@link removePastBound} stands
   * and the newest backup in the folder in use is not shown to be whole. One that is ends the note.
   * A note that cannot be read counts as standing.
   */
  freshOwed(): boolean {
    if (!this.freshOwedNoted()) return false;
    const newest = this.scanFolder(this.backupDir, false).backups.at(-1);
    if (newest === undefined || this.checkState(newest.name) !== 'usable') return true;
    this.clearFreshOwed();
    return false;
  }

  private freshOwedNoted(): boolean {
    try {
      lstatSync(join(this.lynoxDir, FRESH_BACKUP_OWED));
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }

  /** A new file, which never goes through a link (`O_EXCL`); one already there counts when it is a plain file. */
  private writeFreshOwed(): void {
    const path = join(this.lynoxDir, FRESH_BACKUP_OWED);
    try {
      closeSync(openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || !lstatSync(path).isFile()) throw err;
    }
  }

  private clearFreshOwed(): void {
    try { rmSync(join(this.lynoxDir, FRESH_BACKUP_OWED), { force: true }); } catch { /* it stays owed */ }
  }

  /**
   * How many backups were past {@link BackupConfig.maxAgeDays} at `at` and are still there. A prune
   * goes on when a folder cannot be removed; this is how its caller learns of it. Ask with a time
   * from before the prune, so a backup that passes the bound in between is not counted.
   */
  pastBound(at: Date): number {
    if (this.maxAgeDays === undefined) return 0;
    const cutoff = this.boundAt(at);
    let past = 0;
    const count = (dir: string, namedOnly: boolean): void => {
      const { backups, unread } = this.scanFolder(dir, namedOnly);
      past += backups.filter((b) => b.createdAt < cutoff).length;
      past += unread.filter((name) => existsSync(join(dir, name)) && unreadSince(dir, name) < cutoff).length;
    };
    count(this.backupDir, false);
    for (const dir of this.formerBackupDirs) if (!sameBackupFolder(dir, this.backupDir)) count(dir, true);
    return past;
  }

  /**
   * How many backups within {@link BACKUP_HOLD_WARN_MS} of the bound at `at`, or past it, this
   * process could not remove ({@link removable}), in the folder in use and the former ones. A
   * removal that fails is otherwise seen only at the bound; asked from day 25, it leaves the days to
   * clear the case by hand before the backup outlives the bound.
   */
  removalHeld(at: Date): number {
    if (this.maxAgeDays === undefined) return 0;
    const warn = this.warnAt(at);
    const now = Date.now();
    for (const [path, until] of this.removableUntil) if (until <= now) this.removableUntil.delete(path);
    // One found removable is asked again after a day, one found not every round: that one clears as soon as it is fixed.
    const blocked = (dir: string, name: string): boolean => {
      const path = join(dir, name);
      if (this.removableUntil.has(path)) return false;
      if (!removable(dir, name)) return true;
      this.removableUntil.set(path, now + REMOVABLE_RECHECK_MS);
      return false;
    };
    let held = 0;
    const count = (dir: string, namedOnly: boolean): void => {
      const { backups, unread } = this.scanFolder(dir, namedOnly);
      for (const b of backups) if (b.createdAt < warn && blocked(dir, b.name)) held++;
      for (const name of unread) if (existsSync(join(dir, name)) && unreadSince(dir, name) < warn && blocked(dir, name)) held++;
    };
    count(this.backupDir, false);
    for (const dir of this.formerBackupDirs) if (!sameBackupFolder(dir, this.backupDir)) count(dir, true);
    return held;
  }

  /** The size of what a backup would copy now, as far as it can be read. */
  private liveBytes(): number {
    const data = statSync(this.lynoxDir);
    // What cannot be read counts as nothing: the backup itself says so when it fails on it.
    const readable = <T>(ask: () => T): T | undefined => { try { return ask(); } catch { return undefined; } };
    const size = (path: string): number => readable(() => lstatSync(path).size) ?? 0;
    const tree = (dir: string): number => {
      let sum = 0;
      for (const entry of readable(() => readdirSync(dir, { withFileTypes: true })) ?? []) {
        const path = join(dir, entry.name);
        if (entry.isFile()) sum += size(path);
        else if (entry.isDirectory()) {
          // The data dir may lie inside the workspace root; a backup leaves it out there.
          const at = readable(() => lstatSync(path));
          if (at !== undefined && !(at.dev === data.dev && at.ino === data.ino)) sum += tree(path);
        }
      }
      return sum;
    };
    let sum = 0;
    for (const db of SQLITE_DBS) sum += size(join(this.lynoxDir, db)) + size(join(this.lynoxDir, `${db}-wal`));
    for (const file of COPY_FILES) sum += size(join(this.lynoxDir, file));
    for (const dir of COPY_DIRS) if (dir !== WORKSPACE) sum += tree(join(this.lynoxDir, dir));
    if (shellIsolation().kind !== 'sidecar') {
      const lease = readable(() => leaseWorkspaceFor(this.lynoxDir)) ?? null;
      if (lease !== null) {
        try { sum += tree(lease.access.root.path); } finally { lease.release(); }
      }
    }
    return sum;
  }

  /** What this process may still write on the disk that holds `dir`; a seam for tests. */
  protected freeBytes(dir: string): number {
    const fs = statfsSync(dir);
    return fs.bavail * fs.bsize;
  }

  /**
   * One folder's part of {@link pruneBackups}. `namedOnly`: only folders with a backup's name are
   * touched, for a folder that is not the one in use and may hold other things. `keepNewest`: the
   * folder's newest outlives the bound, or `stays` in its place, a usable one before a newest that
   * is not, and every one named in `unchecked`, whose check could not run. `hasBackup`: the folder
   * held a backup it could read. A folder whose manifest this process cannot read stays too.
   */
  private pruneFolder(dir: string, cutoff: Date, maxCutoff: Date, keepVersions: readonly string[] | undefined, namedOnly: boolean, keepNewest: boolean, stays?: string, unchecked: readonly string[] = []): { pruned: number; hasBackup: boolean } {
    const max = this.maxAgeDays;
    if (!existsSync(dir)) return { pruned: 0, hasBackup: false };
    const { backups, unread } = this.scanFolder(dir, namedOnly);

    const keep = new Set<string>();
    // Never delete the most recent backup.
    const newest = backups[backups.length - 1];
    if (newest) keep.add(newest.name);
    const outlives = stays ?? newest?.name;
    if (outlives !== undefined) keep.add(outlives);
    if (keepVersions !== undefined) {
      // The one before the newest, and every backup one of those versions took.
      const beforeNewest = backups[backups.length - 2];
      if (beforeNewest) keep.add(beforeNewest.name);
      for (const backup of backups) if (keepVersions.some(v => v === backup.version)) keep.add(backup.name);
    }
    if (max !== undefined) {
      // Under the bound the way back is kept here, whoever prunes: the last backup of every
      // uninterrupted run of one version, within the bound. After an update that is the state the
      // previous version left; after going back, the state before the update that is undone. A
      // backup whose version is not known neither starts nor ends a run, and is not kept by it.
      const known = backups.filter((b) => typeof b.version === 'string' && b.version !== 'unknown');
      for (let i = 0; i < known.length - 1; i++) {
        if (known[i]!.version !== known[i + 1]!.version) keep.add(known[i]!.name);
      }
    }
    let pruned = 0;
    for (const backup of backups) {
      // Under a bound only the newest outlives it, or the usable one before a broken newest; the way
      // back across a version change holds within it.
      const kept = keep.has(backup.name) && (max === undefined || (backup.name === outlives && keepNewest) || !(backup.createdAt < maxCutoff));
      if (kept || unchecked.includes(backup.name) || !(backup.createdAt < cutoff)) continue;
      try {
        rmSync(join(dir, backup.name), { recursive: true, force: true });
        pruned++;
      } catch { /* best effort */ }
    }
    if (max === undefined) return { pruned, hasBackup: newest !== undefined };
    // The newest folder by name stays too when none could be read: it may be the only copy there is.
    // So does one named later than the newest readable backup: a manifest that failed to read this
    // once does not make the latest copy the one that goes. Not a name in the future, which no
    // backup taken here can carry: it would stay forever.
    const nowName = `${new Date().toISOString().replace(/[:.]/g, '').slice(0, 19)}Z`;
    const latestUnread = [...unread].filter((n) => !n.endsWith('.tmp') && n.slice(0, nowName.length) <= nowName).sort().pop();
    const newestUnread = newest === undefined || (latestUnread !== undefined && latestUnread > newest.name) ? latestUnread : undefined;
    for (const name of unread) {
      if (name === newestUnread && keepNewest) continue;
      const path = join(dir, name);
      try {
        // By its name or its own age, whichever is older; a link was never listed as a folder (`withFileTypes` does not follow it).
        if (!(unreadSince(dir, name) < maxCutoff)) continue;
        // Not read because this process may not, which says nothing about the backup: it stays.
        if (manifestUnreadable(path)) continue;
        rmSync(path, { recursive: true, force: true });
        pruned++;
      } catch { /* best effort */ }
    }
    return { pruned, hasBackup: newest !== undefined };
  }

  // ── Verify ──

  verifyBackup(backupPath: string): VerifyResult {
    const manifestPath = join(backupPath, 'manifest.json');
    try {
      // Not following a link: one is refused below, as the restore refuses it.
      lstatSync(manifestPath);
    } catch (err) {
      // Only a manifest that is not there is missing; one that could not be asked is not checked.
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return { valid: false, errors: ['Missing manifest.json'], files_checked: 0 };
      return { valid: false, errors: [`manifest.json could not be checked inside the backup (${typeof code === 'string' ? code : 'unknown error'})`], files_checked: 0, inconclusive: true };
    }
    const read = readManifestFile(manifestPath, this.manifestMax);
    if (!read.ok) {
      return { valid: false, errors: [manifestRefusal(read.why, this.manifestMax)], files_checked: 0, ...(read.why === 'unreadable' ? { inconclusive: true as const } : {}) };
    }
    try {
      const manifest = JSON.parse(read.raw.toString('utf-8')) as BackupManifest;
      const unrestorable = unrestorableEntry(manifest.files);
      if (unrestorable !== null) return { valid: false, errors: [`Path outside the backup: ${unrestorable}`], files_checked: 0 };
      const linked = backupSourceRefusal(backupPath, manifest.files);
      if (linked !== null) return { valid: false, errors: [linked.text], files_checked: 0, ...(linked.unchecked ? { inconclusive: true as const } : {}) };
      const verifiableFiles = manifest.files.filter(f => f.type !== 'directory');
      // The sqlite→file relabel, which this method used to omit while `createBackup` step 9 and
      // `restoreBackup` both carried it. One question asked in several places, and the one that
      // did not ask reported EVERY encrypted backup as invalid: `PRAGMA integrity_check` throws
      // "file is not a database". Public API (`src/index.ts`) with no in-repo caller, and BEFORE
      // this change its only tests RAN on an unencrypted manager, where the relabel is a no-op —
      // so nothing saw it. `backup-upload-opt-in.test.ts` now runs it on an encrypted archive.
      const checkFiles = manifest.encrypted
        ? verifiableFiles.map(f => (f.type === 'sqlite' ? { ...f, type: 'file' as const } : f))
        : verifiableFiles;
      return verifyBackup(backupPath, checkFiles, this.checkDir);
    } catch (err: unknown) {
      // A manifest that is no JSON is broken; anything else stopped the check.
      return { valid: false, errors: [err instanceof Error ? err.message : String(err)], files_checked: 0, ...(err instanceof SyntaxError ? {} : { inconclusive: true as const }) };
    }
  }

  /** Get the backup directory path. */
  getBackupDir(): string {
    return this.backupDir;
  }

  // ── Private helpers ──

  /**
   * VACUUM INTO — crash-safe SQLite copy.
   * Creates a consistent snapshot even during concurrent writes (WAL mode).
   */
  private vacuumInto(srcPath: string, destPath: string): void {
    snapshotSqlite(srcPath, destPath);
  }

  /**
   * Removes the temps of backups that stopped before they finished: folders in the backup folder
   * with a backup temp's name ({@link BACKUP_FOLDER_NAME}, ending in `.tmp`) that no backup of this
   * process is writing and in which nothing changed for {@link STALE_BACKUP_TEMP_MS}. A removal that
   * fails is named on stderr; the backup goes on.
   */
  private removeStaleTemps(now: number = Date.now()): void {
    let entries: Dirent[];
    try {
      entries = readdirSync(this.backupDir, { withFileTypes: true });
    } catch {
      return;
    }
    let failed = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.endsWith('.tmp') || !BACKUP_FOLDER_NAME.test(entry.name)) continue;
      const path = join(this.backupDir, entry.name);
      if (BACKUP_TEMPS_IN_FLIGHT.has(path)) continue;
      const newest = newestMtimeIn(path);
      if (newest === null || now - newest <= STALE_BACKUP_TEMP_MS) continue;
      try {
        rmSync(path, { recursive: true, force: true });
      } catch {
        failed++;
      }
    }
    if (failed > 0) process.stderr.write(`[lynox:backup] ${String(failed)} temp folder(s) of earlier backups that did not finish could not be removed from the backup folder\n`);
  }

  /** Leaves stamped data out of a copy just made (`stamped-copy.ts`); a seam for tests of backups made before it did. */
  protected stripStampedCopy(copyPath: string, store: StampedCopyStore): StampedLeftOut {
    return stripStampedFromCopy(copyPath, store);
  }

  /**
   * Leaves what the contained sinks erase out of the copies in `tmpDir` (`contained-copy.ts`), by the
   * containers the live stores in the data dir record now. Every backup goes through it once, after
   * the last copy; a test reads that it ran.
   */
  protected stripContainedCopies(tmpDir: string): ContainedLeftOut {
    const at = (name: string): string => join(tmpDir, name);
    return stripContainedFromCopies(
      {
        engine: at('engine.db'), history: at('history.db'), agentMemory: at('agent-memory.db'), datastore: at('datastore.db'), sweeps: ledgersInDir(at('sweeps')),
        // The clean reports this backup carries: its own copy of artifacts/.
        carriedReports: reportIdsInDir(at('artifacts')),
      },
      { engine: join(this.lynoxDir, 'engine.db'), history: join(this.lynoxDir, 'history.db'), vaultKey: this.vaultKey, stampedArtifacts: stampedArtifactsDir(join(this.lynoxDir, 'artifacts')) },
    );
  }

  /** Recursive directory copy preserving structure. */
  private copyDirRecursive(src: string, dest: string): void {
    mkdirSync(dest, { recursive: true, mode: 0o700 });
    const entries = readdirSync(src, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = join(src, entry.name);
      const destPath = join(dest, entry.name);
      // Symlinks are skipped, not followed, and this is deliberately fixed HERE rather
      // than in one caller: it applies to every COPY_DIRS entry at once. Following one
      // would (a) copy whatever it points at INTO the backup as a plain file — and
      // backups are optionally uploaded to Google Drive — and (b) hard-fail the whole
      // backup on a dangling link or a link to a directory (ENOENT / ENOTSUP from
      // copyFileSync), losing every other file in the run. `isDirectory()` is dirent-
      // based, so a symlink-to-directory takes the file branch and hits exactly that.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        this.copyDirRecursive(srcPath, destPath);
      } else {
        copyFileSync(srcPath, destPath);
      }
    }
  }

  /** Walk a directory and return all file paths. */
  private walkDir(dir: string): string[] {
    const result: string[] = [];
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        result.push(...this.walkDir(fullPath));
      } else {
        result.push(fullPath);
      }
    }
    return result;
  }

  /**
   * Copy the workspace root into `<tmpDir>/workspace` through its anchor, appending the manifest
   * entries. Returns what was not copied (archive paths). A mount below the root or a file that
   * cannot be read fails the backup: it must not be silently incomplete.
   *
   * In shell sidecar mode it walks nothing and returns `OMITTED_SIDECAR` (PRD D7, walker 1): the
   * tree is shared with the pool uids, and the walk throws on the first directory one of them
   * closed, which would fail the data dir's backup with it. It never throws for the mode, so the
   * pre-update backup and the worker-loop tasks go on with the rest; the caller records it.
   */
  private copyWorkspaceOut(tmpDir: string, files: BackupFileEntry[], isolation: ShellIsolation = shellIsolation()): string[] | typeof OMITTED_SIDECAR {
    if (isolation.kind === 'sidecar') return OMITTED_SIDECAR;
    const lease = leaseWorkspaceFor(this.lynoxDir);
    if (lease === null) return [];
    try {
      const destDir = join(tmpDir, WORKSPACE);
      mkdirSync(destDir, { recursive: true, mode: 0o700 });
      files.push({ path: WORKSPACE, size_bytes: 0, checksum_sha256: '', type: 'directory' });
      // The data directory inside the root (a bind mount) would put every earlier backup into this one.
      const data = statSync(this.lynoxDir);
      const count = copyOut(lease.access.anchor, '', (rel, fd) => {
        const dest = join(destDir, rel);
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        copyFdToFile(fd, dest);
        files.push(this.fileEntry(tmpDir, `${WORKSPACE_PREFIX}${rel}`, 'file'));
      }, undefined, { dev: data.dev, ino: data.ino });
      return count.skipped.map(rel => `${WORKSPACE_PREFIX}${rel}`);
    } finally {
      lease.release();
    }
  }

  /**
   * Phase 1 of restoring the workspace set: every file is written as a temp beside its target
   * inside the root, nothing replaced yet. Stale temps of a crashed restore are removed first.
   */
  private stageWorkspaceIn(backupPath: string, entries: readonly BackupFileEntry[], key: Buffer | null, isolation: ShellIsolation = shellIsolation()): { staged: StagedWrite; release: () => void } {
    // Defence in depth behind the check in `_restoreBackup`: in sidecar mode nothing is staged
    // into the shared tree. Thrown in the staging phase, so no live file is touched.
    if (isolation.kind === 'sidecar') throw new Error(restoreRefusal());
    const lease = leaseWorkspaceFor(this.lynoxDir, { create: true });
    if (lease === null) throw new Error('the workspace root could not be made');
    const anchor = lease.access.anchor;
    const source = function* (): Iterable<StageEntry> {
      for (const entry of entries) {
        const srcFile = join(backupPath, entry.path);
        // Decrypted in memory: no plaintext beside the backup, which may be synced elsewhere.
        const raw = readEntryBytes(srcFile, entry, key !== null);
        const data = key !== null ? decryptBuffer(raw, key, entry.path) : raw;
        yield { rel: entry.path.slice(WORKSPACE_PREFIX.length), data };
      }
    };
    try {
      removeStaleStages(anchor, '');
      return { staged: stageIn(anchor, '', source(), { fileMode: 0o600, dirMode: 0o700 }), release: () => lease.release() };
    } catch (err) {
      lease.release();
      throw err;
    }
  }

  /** Create a file entry with checksum and size. */
  private fileEntry(backupDir: string, relPath: string, type: 'sqlite' | 'file'): BackupFileEntry {
    const fullPath = join(backupDir, relPath);
    return {
      path: relPath,
      size_bytes: statSync(fullPath).size,
      checksum_sha256: computeFileChecksum(fullPath),
      type,
    };
  }
}

/** Copy an open file to a new file at `dest`, in chunks. */
function copyFdToFile(fd: number, dest: string): void {
  const out = openSync(dest, 'wx', 0o600);
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    let pos = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, pos);
      if (n === 0) break;
      let off = 0;
      while (off < n) off += writeSync(out, buf, off, n - off);
      pos += n;
    }
  } finally {
    closeSync(out);
  }
}
