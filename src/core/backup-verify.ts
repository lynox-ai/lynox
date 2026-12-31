/**
 * Backup integrity verification.
 * SHA-256 checksums for all files, SQLite integrity checks for .db files.
 */

import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

export interface VerifyResult {
  valid: boolean;
  errors: string[];
  files_checked: number;
  /**
   * Present, and true, when the backup is not shown whole only because a check could not run: no
   * room for a database's copy, a file this process could not read. Nothing in it was found broken,
   * so it may be whole. Absent when it is valid or when something in it was found broken.
   */
  inconclusive?: true;
}

/** One check's findings: `inconclusive` when it could not run, so they show nothing broken. */
interface EntryCheck {
  errors: string[];
  inconclusive: boolean;
}

export interface BackupFileEntry {
  path: string;
  size_bytes: number;
  checksum_sha256: string;
  type: 'sqlite' | 'file' | 'directory';
}

/** Compute SHA-256 checksum of a file (synchronous — backup files are small). */
export function computeFileChecksum(filePath: string): string {
  const data = readFileSync(filePath);
  return createHash('sha256').update(data).digest('hex');
}

/** Compute overall backup checksum from individual file checksums. */
export function computeManifestChecksum(entries: BackupFileEntry[]): string {
  const combined = entries.map(e => e.checksum_sha256).sort().join(':');
  return createHash('sha256').update(combined).digest('hex');
}

/**
 * Verify SQLite database integrity.
 * Opens a read-only connection and runs PRAGMA integrity_check.
 * Returns true only if the result is exactly 'ok'.
 */
export function verifySqliteIntegrity(dbPath: string): boolean {
  return sqliteIntegrity(dbPath) === 'ok';
}

/** What SQLite says when the file it is given is not a sound database, with its extended codes (`SQLITE_CORRUPT_INDEX`). */
const BROKEN_DATABASE = /^SQLITE_(CORRUPT|NOTADB)(_|$)/;

/**
 * {@link verifySqliteIntegrity}, telling a database found broken from a check that could not run:
 * `broken` when the check reports a fault or SQLite calls the file malformed or no database,
 * `unknown` when it fails for any other reason (no memory, no room for its temporary data, an I/O error).
 */
function sqliteIntegrity(dbPath: string): 'ok' | 'broken' | 'unknown' {
  let db: InstanceType<typeof Database> | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    const result = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
    return result.length === 1 && result[0]?.integrity_check === 'ok' ? 'ok' : 'broken';
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' && BROKEN_DATABASE.test(code) ? 'broken' : 'unknown';
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/**
 * The largest file the verify pass checks, as the restore reads each file into one buffer: a larger
 * one could never be restored, so it is refused by name before anything is read.
 */
const CHECK_MAX_BYTES = 2 ** 31 - 1;
/** The checksum is taken in blocks of this size, so a file costs no buffer of its size. */
export const CHECK_BLOCK_BYTES = 1024 * 1024;
/**
 * The data-directory entry a database's integrity check copies it to (one folder per check). On
 * the data disk, not in the temporary folder: a database may be larger than a memory-backed /tmp.
 */
export const BACKUP_CHECK_DIR = 'backup-check';
/** The folder a manager over the data dir `lynoxDir` checks its databases in. */
export function backupCheckDir(lynoxDir: string): string {
  return join(lynoxDir, BACKUP_CHECK_DIR);
}

/** The copy for an integrity check could not be made: named apart from a backup file that cannot be read. */
class CheckCopyError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/**
 * One backup file, checked through a single descriptor. Opened without following a link
 * (`O_NOFOLLOW`) and without waiting on a FIFO (`O_NONBLOCK`): the backups folder may be writable
 * by someone else, and a file swapped in after the caller's link check must neither lead the
 * check to a file of this machine nor hold the whole process. Only a plain file of the entry's size
 * is read; its checksum is taken in blocks. Every failure is a named error, never an exception.
 *
 * A database's integrity check runs on a private copy of the same blocks (`privateCopy`), never on
 * the name in the backup: SQLite opens a database by its name (even a descriptor path under /proc
 * is resolved back to it), so a file swapped in after the checksum would be what it checks, a FIFO
 * there would be waited on, and a `-wal` beside it would be read along. Unencrypted backups only:
 * in an encrypted one a database is checked as a file.
 */
function checkEntry(fullPath: string, entry: BackupFileEntry, checkDir: string | undefined): EntryCheck {
  const broken = (error: string): EntryCheck => ({ errors: [error], inconclusive: false });
  const unchecked = (error: string): EntryCheck => ({ errors: [error], inconclusive: true });
  let fd: number;
  try {
    fd = openSync(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return broken(`Missing file: ${entry.path}`);
    if (code === 'ELOOP') return broken(`${entry.path} is a link inside the backup`);
    return unchecked(`Unreadable file: ${entry.path}`);
  }
  try {
    const st = fstatSync(fd);
    // Asked even where the size would turn it away: an empty entry has the size of a FIFO.
    if (!st.isFile()) return broken(`Not a plain file: ${entry.path}`);
    if (st.size !== entry.size_bytes) {
      return broken(`Size mismatch: ${entry.path} (expected ${String(entry.size_bytes)}, got ${String(st.size)})`);
    }
    if (st.size > CHECK_MAX_BYTES) return broken(`Too large to restore: ${entry.path} (${String(st.size)} bytes)`);
    const errors: string[] = [];
    let inconclusive = false;
    const hash = createHash('sha256');
    const block = Buffer.alloc(Math.min(CHECK_BLOCK_BYTES, st.size));
    const copy = entry.type === 'sqlite' ? privateCopy(checkDir) : null;
    try {
      for (let at = 0; at < st.size;) {
        const n = readSync(fd, block, 0, Math.min(block.length, st.size - at), at);
        if (n === 0) break; // shorter than at the open: the checksum below tells
        hash.update(block.subarray(0, n));
        if (copy) copy.write(block.subarray(0, n));
        at += n;
      }
      const mismatch = hash.digest('hex') !== entry.checksum_sha256;
      if (mismatch) errors.push(`Checksum mismatch: ${entry.path}`);
      if (copy) {
        copy.close();
        const integrity = sqliteIntegrity(copy.path);
        if (integrity !== 'ok') errors.push(`SQLite integrity check failed: ${entry.path}`);
        // A check that could not run shows nothing broken; a checksum that does not match does.
        inconclusive = integrity === 'unknown' && !mismatch;
      }
    } finally {
      copy?.remove();
    }
    return { errors, inconclusive };
  } catch (err) {
    if (err instanceof CheckCopyError) return unchecked(`No room to check the database: ${entry.path} (${err.reason})`);
    // A folder (EISDIR), an I/O error: named, never thrown.
    return unchecked(`Unreadable file: ${entry.path}`);
  } finally {
    closeSync(fd);
  }
}

/**
 * How old a check's folder must be before a prune removes it: a check removes its own when it
 * ends, so one left is from a process that died mid-check. Far beyond any check, also of a large
 * database on a slow disk: a check that still runs must never lose its copy.
 */
export const STALE_CHECK_MS = 24 * 60 * 60 * 1000;

/**
 * Remove the folders checks left in `checkDir` that are older than `STALE_CHECK_MS` (by their
 * mtime), so a copy a dead process left goes with the backups rather than staying for good. Only
 * direct children named like a check's (`check-`) that are real folders of this process's own uid;
 * a link, another name, or a folder of another uid stays, and so does `checkDir` itself. Nothing at
 * all when `checkDir` is missing, not a folder of this process, or one others may write to. Removal does not follow links.
 * Returns how many were removed; a folder that cannot be removed is tried again at the next
 * prune. Throws only what reading `checkDir` throws.
 */
export function sweepStaleChecks(checkDir: string, now: number = Date.now()): number {
  let st;
  try {
    st = lstatSync(checkDir);
  } catch {
    return 0;
  }
  const uid = process.getuid?.();
  // The same folder `ensureCheckDir` makes copies in, and no other: one others may write to could
  // have a check's folder swapped for theirs between the look and the removal.
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o022) !== 0) return 0;
  let removed = 0;
  for (const name of readdirSync(checkDir)) {
    if (!name.startsWith('check-')) continue;
    const path = join(checkDir, name);
    let child;
    try {
      child = lstatSync(path);
    } catch {
      continue; // gone meanwhile
    }
    if (!child.isDirectory() || (uid !== undefined && child.uid !== uid)) continue;
    if (now - child.mtimeMs <= STALE_CHECK_MS) continue;
    try {
      rmSync(path, { recursive: true, force: true });
      removed++;
    } catch { /* tried again at the next prune */ }
  }
  return removed;
}

/** What a failure while making the copy is named by: its code, else its message. */
const reasonOf = (err: unknown): string => (err as NodeJS.ErrnoException).code ?? (err instanceof Error ? err.message : String(err));

/**
 * The folder the copies are made in, made 0700 when missing. Refused when it is anything but a
 * real folder of this process's own uid that nobody else may write to: a link there would point
 * the copy, and its removal, at whatever it names, and in a folder others write to, a copy's own
 * folder could be renamed away and a link put in its place.
 */
function ensureCheckDir(dir: string): void {
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    mkdirSync(dir, { mode: 0o700 });
    st = lstatSync(dir);
  }
  const uid = process.getuid?.();
  if (!st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o022) !== 0) {
    throw new CheckCopyError(`${BACKUP_CHECK_DIR} in the data directory is not a directory of this process`);
  }
}

/**
 * A file of its own for a database's integrity check, in a fresh folder only this process can
 * enter (mkdtemp, 0700) inside `checkDir` (the temporary folder when none is given), outside the
 * backup. SQLite opens a database by its name and reads its companions (`-wal`, `-shm`) beside it;
 * given the bytes the checksum was taken over, in a folder nobody else writes to, it checks exactly
 * those bytes, waits on nothing someone swapped in, and leaves nothing in the backups folder.
 * Removed with its folder, whatever the check found. Every failure in making it is a `CheckCopyError`.
 */
function privateCopy(checkDir: string | undefined): { path: string; write: (bytes: Buffer) => void; close: () => void; remove: () => void } {
  let dir: string;
  try {
    if (checkDir !== undefined) ensureCheckDir(checkDir);
    dir = mkdtempSync(join(checkDir ?? tmpdir(), checkDir === undefined ? 'lynox-verify-' : 'check-'));
  } catch (err) {
    throw err instanceof CheckCopyError ? err : new CheckCopyError(reasonOf(err));
  }
  const path = join(dir, 'check.db');
  let fd = -1;
  /** Closed once: the number is given up before the close, which frees it even when it throws. */
  const close = (): void => {
    const open = fd;
    fd = -1;
    if (open < 0) return;
    try {
      closeSync(open);
    } catch (err) {
      // A write the disk took late and then refused: the copy is not whole.
      throw new CheckCopyError(reasonOf(err));
    }
  };
  const remove = (): void => {
    try { close(); } catch { /* the copy is removed below either way */ }
    // Never in place of what the check found: a folder that stays is this process's own, 0700.
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* left behind, as a check a process died in leaves one */ }
  };
  const write = (bytes: Buffer): void => {
    // A write may take fewer bytes than given (a disk running full): the rest is written, or it throws.
    for (let done = 0; done < bytes.length;) {
      let n: number;
      try {
        n = writeSync(fd, bytes, done, bytes.length - done);
      } catch (err) {
        throw new CheckCopyError(reasonOf(err));
      }
      if (n <= 0) throw new CheckCopyError('ENOSPC');
      done += n;
    }
  };
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (err) {
    remove();
    throw new CheckCopyError(reasonOf(err));
  }
  return { path, write, close, remove };
}

/**
 * Verify a complete backup against its manifest.
 * Checks: file existence, size, checksum, and SQLite integrity. Every file is checked through one
 * descriptor, by `checkEntry`, a database's integrity check on a private copy of what that
 * descriptor read, made in `checkDir` (the temporary folder when not given); a file that cannot be
 * read is an error in the result, never an exception.
 */
export function verifyBackup(backupDir: string, files: BackupFileEntry[], checkDir?: string): VerifyResult {
  const errors: string[] = [];
  let filesChecked = 0;
  // Whether something was found broken, as against only not checked.
  let found = false;

  for (const entry of files) {
    const fullPath = `${backupDir}/${entry.path}`;

    if (entry.type === 'directory') {
      try {
        statSync(fullPath);
      } catch (err) {
        // Only a folder that is not there is shown missing; one that could not be asked is not checked.
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') {
          errors.push(`Missing directory: ${entry.path}`);
          found = true;
        } else {
          errors.push(`${entry.path} could not be checked inside the backup (${typeof code === 'string' ? code : 'unknown error'})`);
        }
      }
      filesChecked++;
      continue;
    }

    const check = checkEntry(fullPath, entry, checkDir);
    errors.push(...check.errors);
    if (check.errors.length > 0 && !check.inconclusive) found = true;

    filesChecked++;
  }

  return {
    valid: errors.length === 0,
    errors,
    files_checked: filesChecked,
    ...(errors.length > 0 && !found ? { inconclusive: true as const } : {}),
  };
}
