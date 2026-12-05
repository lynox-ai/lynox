import { randomUUID } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, readSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

/**
 * One lock for everything that replaces the data dir in place: a backup restore
 * (`BackupManager.restoreBackup`) and a migration import (`MigrationImporter.restore`).
 *
 * A second taker is refused at once, never queued: it would replace files the first one is
 * replacing, and the first one's restart would cut it off. A taker that succeeded keeps the lock
 * until the process exits, since its caller ends the process right after so the engine opens the
 * replaced files; in that window nothing may start a replacement of its own. A taker that failed
 * releases it.
 *
 * Two layers, taken in this order:
 * - in process memory, so a second taker in the same process is refused without touching the disk;
 * - a lock file in the data dir (`RESTORE_LOCK_FILE`), so a taker in ANOTHER process on the same
 *   data dir is refused too (a second engine, or a library user running `BackupManager` in its own
 *   process).
 *
 * A lock file left by a holder that died is taken over only when its holder is PROVEN gone, never
 * on a guess. A PID alone proves nothing: in a container the engine starts under the same PID
 * every time, so a dead holder's PID is very likely alive again. The file records who wrote it:
 * - `identity`: the managed instance id when there is one (stable across a container that is
 *   recreated), otherwise the host name;
 * - `bootId`: the kernel's boot id (Linux), which changes when the machine restarts;
 * - `pid` and `startTicks`: the process and when it started (Linux, `/proc/<pid>/stat`), so a PID
 *   used again by a later process does not count as the holder.
 * Gone means: the same identity, and a different boot, or no process under that PID, or one that
 * started at another time. Anything else (another identity, or a platform where the start time
 * cannot be read) is held, and the refusal says the lock cannot be checked from here.
 *
 * The holder removes its file when it releases the lock, and on process exit, each time only while
 * the file is still its own. A holder killed outright (out of memory, `kill -9`) leaves it behind;
 * the next taker with the same identity proves it gone and takes it over. Without a managed instance
 * id the identity is the host name, and a container that is recreated gets a new one: a file left
 * by a holder killed outright before that stays held, and the refusal names the file to remove.
 *
 * The file is opened without following a link, and only a regular file of a lock's size counts as a
 * lock: anything else under that name (a link, a socket, a pipe, a device, an oversized file) is no
 * lock and is removed, the name itself and never what a link points to; a directory is left alone
 * and holds, unchecked. A lock file this process may not read (EACCES, EPERM) holds, unchecked, and
 * is left in place; any other error opening it fails the take.
 *
 * Named remainder: two processes that both find the same dead holder's file at the same instant can
 * both remove it, and the second can remove the first's fresh one. It takes a holder that died and
 * two starts in one instant. Two processes with the same managed instance id in two containers at
 * once, on one data dir, see each other as gone: their PIDs live in separate namespaces.
 *
 * Library callers: `BackupManager` is exported from the package entry (`src/index.ts`). A caller
 * that does not end its process after a successful `restoreBackup` keeps the lock held: every later
 * restore and import on that data dir is refused until that process exits.
 */

/** Who holds the lock. */
export type RestoreLockHolder = 'restore' | 'import';

/** The lock was held: by whom, and whether by a process this one could not check. */
export interface RestoreLockRefused {
  readonly holder: RestoreLockHolder;
  /**
   * Held through the lock file by a process this one cannot check: another machine or container, a
   * platform without a readable process start time, or a lock file that could not be read.
   */
  readonly unchecked: boolean;
}

/** The lock file in the data dir. */
export const RESTORE_LOCK_FILE = '.restore-lock';

/** A restore refused because a restore is running. */
export const RESTORE_RUNNING = 'A restore is already running, so this one was not started. Wait for the running restore: when it succeeds, the instance restarts. ' +
  'If the instance does not restart, the running restore did not succeed, and you can start a restore again.';

/** A restore refused because a migration import is running. */
export const RESTORE_REFUSED_FOR_IMPORT = 'A migration import is running, so this restore was not started. When the import is done, the instance restarts, whether the import succeeded or not. ' +
  'After the restart, you can start the restore again.';

/** A migration import refused because another import is running. */
export const IMPORT_RUNNING = 'A migration import is already running, so this import was not started. When the running import is done, the instance restarts, whether it succeeded or not. ' +
  'After the restart, you can start the import again.';

/** A migration import refused because a restore is running. */
export const IMPORT_REFUSED_FOR_RESTORE = 'A restore is running, so this import was not started. Wait for the restore: when it succeeds, the instance restarts. ' +
  'If the instance does not restart, the restore did not succeed. Either way, you can then start the import again.';

/** The refusal when the holder could not be checked from this process; it replaces the texts above. */
export const RESTORE_LOCK_UNCHECKED = 'A restore or a migration import holds the data directory, so this one was not started. ' +
  'lynox cannot check whether it is still running, for example because it runs in another container or on another machine. ' +
  `If no restore or import is running on this data directory, remove the file ${RESTORE_LOCK_FILE} in the data directory, then start again.`;

/** A lock file that does not parse (a writer that died between creating and writing it) is gone after this long. */
export const RESTORE_LOCK_GARBLED_MS = 10 * 60 * 1000;

/** A lock file is a short JSON line; a larger file under its name is no lock. */
const LOCK_MAX_BYTES = 4096;

/**
 * Kept on `globalThis` under a registered symbol rather than in a module variable: a second copy of
 * this module in the same process (two bundles, or a test runner that loads modules afresh) shares
 * the one lock, and the one token its lock files carry, instead of holding its own.
 */
const SLOT = Symbol.for('lynox.restore-lock');
type Slot = { holder: RestoreLockHolder | null; file: string | null; token: string; exitHook: boolean };
const found = (globalThis as Record<symbol, unknown>)[SLOT] as Partial<Slot> | undefined;
// A copy of an older version of this module may have left a slot without the file fields.
const slot: Slot = Object.assign(found ?? {}, {
  holder: found?.holder ?? null,
  file: found?.file ?? null,
  token: found?.token ?? randomUUID(),
  exitHook: found?.exitHook ?? false,
});
(globalThis as Record<symbol, unknown>)[SLOT] = slot;

interface LockInfo {
  readonly who: RestoreLockHolder;
  readonly identity: string;
  readonly bootId: string | null;
  readonly pid: number;
  readonly startTicks: string | null;
  readonly token: string;
  readonly at: number;
}

/** What tells this process apart from another one; a seam for tests. */
export interface ProcessFacts {
  identity(): string;
  bootId(): string | null;
  /** Whether a process with this PID exists, as far as this process can see. */
  alive(pid: number): boolean;
  /** When the process with this PID started, in clock ticks since boot, or null when it cannot be read. */
  startTicks(pid: number): string | null;
}

function readTrimmed(path: string): string | null {
  try {
    const text = readFileSync(path, 'utf8').trim();
    return text === '' ? null : text;
  } catch {
    return null;
  }
}

export const SYSTEM_PROCESS_FACTS: ProcessFacts = {
  identity(): string {
    const instance = process.env['LYNOX_MANAGED_INSTANCE_ID']?.trim() ?? '';
    return instance !== '' ? `instance:${instance}` : `host:${hostname()}`;
  },
  bootId(): string | null {
    return readTrimmed('/proc/sys/kernel/random/boot_id');
  },
  alive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      // EPERM: it exists, under another user.
      return (err as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  },
  startTicks(pid: number): string | null {
    const stat = readTrimmed(`/proc/${String(pid)}/stat`);
    return stat === null ? null : startTicksFromStat(stat);
  },
};

/**
 * The start time out of a `/proc/<pid>/stat` line, or null when the line is not one. `pid (comm)
 * state ppid …`: comm may hold spaces and parentheses, so the fields after it are counted from its
 * LAST closing parenthesis. Start time is field 22, the 20th after comm.
 */
export function startTicksFromStat(stat: string): string | null {
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  const ticks = stat.slice(close + 2).split(' ')[19];
  return ticks !== undefined && /^[0-9]+$/.test(ticks) ? ticks : null;
}

let facts: ProcessFacts = SYSTEM_PROCESS_FACTS;

function parse(text: string): LockInfo | null {
  try {
    const v = JSON.parse(text) as Partial<LockInfo>;
    if ((v.who === 'restore' || v.who === 'import') && typeof v.identity === 'string'
      && (v.bootId === null || typeof v.bootId === 'string')
      && typeof v.pid === 'number' && Number.isInteger(v.pid) && v.pid > 0
      && (v.startTicks === null || typeof v.startTicks === 'string')
      && typeof v.token === 'string' && typeof v.at === 'number' && Number.isFinite(v.at)) {
      return { who: v.who, identity: v.identity, bootId: v.bootId, pid: v.pid, startTicks: v.startTicks, token: v.token, at: v.at };
    }
  } catch { /* garbled: decided by its mtime */ }
  return null;
}

/**
 * The lock file as it is on disk: its info, `garbled` with its mtime when it does not parse, `notLock`
 * when the name holds no lock at all (`dir` for a directory), or `null` when there is nothing.
 * Opened without following a link and without blocking (a pipe), and read only up to a lock's size.
 */
type OnDisk = { info: LockInfo } | { garbled: number } | { notLock: 'dir' | 'other' } | null;

function isLinkOrSocket(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isSymbolicLink() || st.isSocket();
  } catch {
    return false;
  }
}

function readLock(path: string): OnDisk {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'EISDIR') return { notLock: 'dir' };
    // A link or a socket cannot be opened this way, and the code that says so differs between
    // systems: ask what the name itself is. Anything else, and a name that cannot be asked, throws.
    if (isLinkOrSocket(path)) return { notLock: 'other' };
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (st.isDirectory()) return { notLock: 'dir' };
    if (!st.isFile() || st.size > LOCK_MAX_BYTES) return { notLock: 'other' };
    const buf = Buffer.alloc(LOCK_MAX_BYTES + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const info = n <= LOCK_MAX_BYTES ? parse(buf.subarray(0, n).toString('utf8')) : null;
    return info !== null ? { info } : { garbled: st.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

/** Whether the holder of `info` is proven gone, or else whether it could be checked at all. */
function judge(info: LockInfo): 'gone' | 'held' | 'unchecked' {
  if (info.token === slot.token) return 'gone'; // this process's own, and the slot no longer holds it
  if (info.identity !== facts.identity()) return 'unchecked';
  const bootId = facts.bootId();
  if (info.bootId !== null && bootId !== null && info.bootId !== bootId) return 'gone';
  if (!facts.alive(info.pid)) return 'gone';
  const ticks = facts.startTicks(info.pid);
  if (info.startTicks === null || ticks === null) return 'unchecked';
  return ticks === info.startTicks ? 'held' : 'gone';
}

/**
 * What is on disk, as a refusal, or null when it holds nothing (its holder is gone, or it is no lock).
 * A garbled file holds while it is young; one dated in the future (a clock set back, or a forged
 * mtime) counts as old, so it cannot hold for ever.
 */
function judgeOnDisk(lock: Exclude<OnDisk, null>): RestoreLockRefused | null {
  if ('notLock' in lock) return lock.notLock === 'dir' ? { holder: 'restore', unchecked: true } : null;
  if ('garbled' in lock) {
    const age = Date.now() - lock.garbled;
    return age >= -60_000 && age <= RESTORE_LOCK_GARBLED_MS ? { holder: 'restore', unchecked: true } : null;
  }
  const verdict = judge(lock.info);
  return verdict === 'gone' ? null : { holder: lock.info.who, unchecked: verdict === 'unchecked' };
}

function unlinkQuiet(path: string): void {
  try { unlinkSync(path); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/** Remove the lock file at `path`, only while it is this process's own. */
function removeOwn(path: string): void {
  const lock = readLock(path);
  if (lock !== null && 'info' in lock && lock.info.token === slot.token) unlinkQuiet(path);
}

/**
 * Whether reading an existing lock file failed because this process may not read it: a holder it
 * cannot check, refused as such and left in place. Any other error stays an error.
 * On Windows a file another process has just removed while still holding it open reads as EPERM
 * too: that take is refused once, and the next one finds the name free.
 */
function cannotReadLock(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EACCES' || code === 'EPERM';
}

/** TEST ONLY: which errors reading a lock file count as a holder that cannot be checked. */
export const _cannotReadLockForTests = cannotReadLock;

/** `readLock`, with a file this process may not read as `'unreadable'`. */
function readLockForTake(path: string): OnDisk | 'unreadable' {
  try {
    return readLock(path);
  } catch (err) {
    if (cannotReadLock(err)) return 'unreadable';
    throw err;
  }
}

/** Take the lock file at `path`, or say who holds it. A file whose holder is proven gone is removed first. */
function takeFile(path: string, who: RestoreLockHolder): RestoreLockRefused | null {
  const info: LockInfo = {
    who,
    identity: facts.identity(),
    bootId: facts.bootId(),
    pid: process.pid,
    startTicks: facts.startTicks(process.pid),
    token: slot.token,
    at: Date.now(),
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number;
    try {
      fd = openSync(path, 'wx', 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const lock = readLockForTake(path);
      if (lock === null) continue; // released between the two calls: try again
      if (lock === 'unreadable') return { holder: 'restore', unchecked: true };
      const verdict = judgeOnDisk(lock);
      if (verdict !== null) return verdict;
      unlinkQuiet(path);
      continue;
    }
    try {
      writeFileSync(fd, JSON.stringify(info));
    } catch (err) {
      closeSync(fd);
      unlinkQuiet(path);
      throw err;
    }
    closeSync(fd);
    return null;
  }
  // Twice removed and taken by someone else in between: report what is there now.
  const lock = readLockForTake(path);
  return { holder: lock !== null && lock !== 'unreadable' && 'info' in lock ? lock.info.who : 'restore', unchecked: true };
}

function onExit(): void {
  if (slot.file === null) return;
  try { removeOwn(slot.file); } catch { /* exiting: nothing more to do */ }
}

/** The refusal text for `taker`, which found the lock held by `holder` (unchecked: one text for all). */
export function restoreLockRefusal(holder: RestoreLockHolder, taker: RestoreLockHolder, unchecked = false): string {
  if (unchecked) return RESTORE_LOCK_UNCHECKED;
  if (taker === 'restore') return holder === 'restore' ? RESTORE_RUNNING : RESTORE_REFUSED_FOR_IMPORT;
  return holder === 'import' ? IMPORT_RUNNING : IMPORT_REFUSED_FOR_RESTORE;
}

/** The result code of a refusal by a holder that could not be checked: it names no holder, as its text does. */
export const RESTORE_LOCK_UNCHECKED_CODE = 'restore_lock_unchecked';

/** The result code of a refusal because `holder` holds the lock (unchecked: one code for all, as for the text). */
export function restoreLockCode(holder: RestoreLockHolder, unchecked = false): 'restore_in_progress' | 'import_in_progress' | typeof RESTORE_LOCK_UNCHECKED_CODE {
  if (unchecked) return RESTORE_LOCK_UNCHECKED_CODE;
  return holder === 'restore' ? 'restore_in_progress' : 'import_in_progress';
}

/**
 * Take the lock for `who` on the data dir `dataDir`. Returns null when taken, or who holds it when
 * refused; never waits. Synchronous, so nothing in this process runs between the check and the take.
 * Throws when the lock file cannot be written for another reason than being held, with a fixed text
 * naming only the error code (no path); the lock is then not taken.
 */
export function takeRestoreLock(who: RestoreLockHolder, dataDir: string): RestoreLockRefused | null {
  if (slot.holder !== null) return { holder: slot.holder, unchecked: false };
  const path = join(dataDir, RESTORE_LOCK_FILE);
  let refused: RestoreLockRefused | null;
  try {
    refused = takeFile(path, who);
  } catch (err) {
    throw new Error(`The restore lock file in the data directory could not be taken (${String((err as NodeJS.ErrnoException).code ?? 'error')}).`);
  }
  if (refused !== null) return refused;
  slot.holder = who;
  slot.file = path;
  if (!slot.exitHook) {
    slot.exitHook = true;
    // run-group-starter: runs once as the process exits, only removes the lock file, never spends
    process.on('exit', onExit);
  }
  return null;
}

/** Release the lock, if `who` holds it, and remove its lock file. */
export function releaseRestoreLock(who: RestoreLockHolder): void {
  if (slot.holder !== who) return;
  slot.holder = null;
  const file = slot.file;
  if (file === null) return;
  // A file that cannot be removed stays this process's and stays named in the slot: the exit hook
  // tries again, another process finds it held until then, and this process takes it over as its own.
  try {
    removeOwn(file);
    slot.file = null;
  } catch { /* see above */ }
}

/**
 * Whether the restore lock is held for `dataDir`, here or by another process, without taking or
 * removing anything: for a caller that must not start beside a restore (the erasure). A lock whose
 * holder cannot be checked, and a file that cannot be read, count as held.
 */
export function restoreLockHeld(dataDir: string): boolean {
  return restoreLockState(dataDir) !== 'free';
}

/**
 * The restore lock for `dataDir` as `restoreLockHeld` reads it, with a lock held by a process this
 * one cannot check, and a lock file that cannot be read, told apart (`unchecked`): waiting does not
 * end either, so the caller names the file instead.
 */
export function restoreLockState(dataDir: string): 'free' | 'held' | 'unchecked' {
  if (slot.holder !== null) return 'held';
  try {
    const lock = readLock(join(dataDir, RESTORE_LOCK_FILE));
    const refused = lock === null ? null : judgeOnDisk(lock);
    if (refused === null) return 'free';
    return refused.unchecked ? 'unchecked' : 'held';
  } catch {
    return 'unchecked'; // a file that cannot be read (no permission) cannot be shown free
  }
}

/** The lock file this process holds the lock through, or null. */
export function restoreLockFile(): string | null {
  return slot.holder === null ? null : slot.file;
}

/** Who holds the lock in this process now, or null. */
export function restoreLockHolder(): RestoreLockHolder | null {
  return slot.holder;
}

/**
 * TEST ONLY: free the lock and remove this process's lock file. A successful restore or import holds
 * it until the process exits, which a test worker running several cases does not do.
 */
export function _resetRestoreLockForTests(): void {
  const file = slot.file;
  slot.holder = null;
  slot.file = null;
  if (file !== null) {
    try { removeOwn(file); } catch { /* the test's directory may be gone already */ }
  }
  facts = SYSTEM_PROCESS_FACTS;
}

/** TEST ONLY: the lock file this process still names, holder or not. */
export function _restoreLockFileForTests(): string | null {
  return slot.file;
}

/** TEST ONLY: the token this process's lock files carry. */
export function _restoreLockTokenForTests(): string {
  return slot.token;
}

/** TEST ONLY: answer the process questions from `next` until the next reset. */
export function _setRestoreLockFactsForTests(next: ProcessFacts): void {
  facts = next;
}
