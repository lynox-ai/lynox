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
 * Verify SQLite integrity of database bytes already read, in memory: the check runs on exactly the
 * bytes whose checksum was compared, and nothing opens the file by name again.
 */
export function verifySqliteBytes(bytes: Buffer): boolean {
  let db: InstanceType<typeof Database> | null = null;
  try {
    db = new Database(bytes, { readonly: true });
    const result = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
    return result.length === 1 && result[0]?.integrity_check === 'ok';
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/**
 * One backup file, read once for its check. Opened without following a link (`O_NOFOLLOW`) and
 * without waiting on a FIFO (`O_NONBLOCK`): the backups folder may be writable by someone else,
 * and a file swapped in after the caller's link check must neither lead the read to a file of this
 * machine nor hold the whole process. Only a file of the entry's size is read, and only up to that
 * size, so a larger one costs no buffer of its size. The size also turns away a FIFO or a device
 * (size 0) for any entry that is not empty, and an empty entry reads nothing.
 */
type EntryRead = { ok: true; bytes: Buffer } | { ok: false; error: string };
function readEntryForCheck(fullPath: string, entry: BackupFileEntry): EntryRead {
  let fd: number;
  try {
    fd = openSync(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: false, error: `Missing file: ${entry.path}` };
    if (code === 'ELOOP') return { ok: false, error: `${entry.path} is a link inside the backup` };
    return { ok: false, error: `Unreadable file: ${entry.path}` };
  }
  try {
    const size = fstatSync(fd).size;
    if (size !== entry.size_bytes) {
      return { ok: false, error: `Size mismatch: ${entry.path} (expected ${String(entry.size_bytes)}, got ${String(size)})` };
    }
    const buf = Buffer.alloc(size);
    let length = 0;
    for (let n = 1; n > 0 && length < buf.length; length += n) n = readSync(fd, buf, length, buf.length - length, length);
    return { ok: true, bytes: buf.subarray(0, length) };
  } catch {
    // A folder (EISDIR), a FIFO read by position (ESPIPE), an I/O error: named, never thrown.
    return { ok: false, error: `Unreadable file: ${entry.path}` };
  } finally {
    closeSync(fd);
  }
}

/**
 * Verify a complete backup against its manifest.
 * Checks: file existence, size, checksum, and SQLite integrity. Every file is read once, by
 * `readEntryForCheck`; a file that cannot be read is an error in the result, never an exception.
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

    const read = readEntryForCheck(fullPath, entry);
    if (!read.ok) {
      errors.push(read.error);
      filesChecked++;
      continue;
    }

    // Check checksum, over exactly the bytes read
    if (createHash('sha256').update(read.bytes).digest('hex') !== entry.checksum_sha256) {
      errors.push(`Checksum mismatch: ${entry.path}`);
    }

    // SQLite integrity check, on the same bytes
    if (entry.type === 'sqlite') {
      if (!verifySqliteBytes(read.bytes)) {
        errors.push(`SQLite integrity check failed: ${entry.path}`);
      }
    }

    filesChecked++;
  }

  return {
    valid: errors.length === 0,
    errors,
    files_checked: filesChecked,
  };
}
