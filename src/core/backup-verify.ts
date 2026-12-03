/**
 * Backup integrity verification.
 * SHA-256 checksums for all files, SQLite integrity checks for .db files.
 */

import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import Database from 'better-sqlite3';

export interface VerifyResult {
  valid: boolean;
  errors: string[];
  files_checked: number;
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
  let db: InstanceType<typeof Database> | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    const result = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
    return result.length === 1 && result[0]?.integrity_check === 'ok';
  } catch {
    return false;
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
 * The path that opens the file behind an open descriptor again, not a name in the backup: a file
 * swapped in after the descriptor was opened is not what this path reaches. On Linux `/proc` opens
 * the same file anew; on other systems `/dev/fd` duplicates the descriptor.
 */
function descriptorPath(fd: number): string {
  return process.platform === 'linux' ? `/proc/self/fd/${String(fd)}` : `/dev/fd/${String(fd)}`;
}

/**
 * One backup file, checked through a single descriptor. Opened without following a link
 * (`O_NOFOLLOW`) and without waiting on a FIFO (`O_NONBLOCK`): the backups folder may be writable
 * by someone else, and a file swapped in after the caller's link check must neither lead the
 * check to a file of this machine nor hold the whole process. Only a plain file of the entry's size
 * is read; its checksum is taken in blocks, and a database's integrity is checked through the same
 * descriptor. Every failure is a named error, never an exception.
 */
function checkEntry(fullPath: string, entry: BackupFileEntry): string[] {
  let fd: number;
  try {
    fd = openSync(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return [`Missing file: ${entry.path}`];
    if (code === 'ELOOP') return [`${entry.path} is a link inside the backup`];
    return [`Unreadable file: ${entry.path}`];
  }
  try {
    const st = fstatSync(fd);
    // Asked even where the size would turn it away: an empty entry has the size of a FIFO, and the
    // database check below opens the descriptor's path anew, which would wait on one.
    if (!st.isFile()) return [`Not a plain file: ${entry.path}`];
    if (st.size !== entry.size_bytes) {
      return [`Size mismatch: ${entry.path} (expected ${String(entry.size_bytes)}, got ${String(st.size)})`];
    }
    if (st.size > CHECK_MAX_BYTES) return [`Too large to restore: ${entry.path} (${String(st.size)} bytes)`];
    const errors: string[] = [];
    const hash = createHash('sha256');
    const block = Buffer.alloc(Math.min(CHECK_BLOCK_BYTES, st.size));
    for (let at = 0; at < st.size;) {
      const n = readSync(fd, block, 0, Math.min(block.length, st.size - at), at);
      if (n === 0) break; // shorter than at the open: the checksum below tells
      hash.update(block.subarray(0, n));
      at += n;
    }
    if (hash.digest('hex') !== entry.checksum_sha256) errors.push(`Checksum mismatch: ${entry.path}`);
    if (entry.type === 'sqlite' && !verifySqliteIntegrity(descriptorPath(fd))) {
      errors.push(`SQLite integrity check failed: ${entry.path}`);
    }
    return errors;
  } catch {
    // A folder (EISDIR), an I/O error: named, never thrown.
    return [`Unreadable file: ${entry.path}`];
  } finally {
    closeSync(fd);
  }
}

/**
 * Verify a complete backup against its manifest.
 * Checks: file existence, size, checksum, and SQLite integrity. Every file is checked through one
 * descriptor, by `checkEntry`; a file that cannot be read is an error in the result, never an
 * exception.
 */
export function verifyBackup(backupDir: string, files: BackupFileEntry[]): VerifyResult {
  const errors: string[] = [];
  let filesChecked = 0;

  for (const entry of files) {
    const fullPath = `${backupDir}/${entry.path}`;

    if (entry.type === 'directory') {
      if (!existsSync(fullPath)) {
        errors.push(`Missing directory: ${entry.path}`);
      }
      filesChecked++;
      continue;
    }

    errors.push(...checkEntry(fullPath, entry));

    filesChecked++;
  }

  return {
    valid: errors.length === 0,
    errors,
    files_checked: filesChecked,
  };
}
