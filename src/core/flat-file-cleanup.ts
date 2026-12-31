import { randomBytes } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, linkSync, lstatSync, openSync, readdirSync, readSync, renameSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  FLAT_DIR_MAX_BYTES, FLAT_DIR_MAX_ENTRIES, FLAT_QUARANTINE_PREFIX, flatProcessErrno, judgeFlatEntry,
  type FlatEntryStat, type FlatFileReason, type FlatImportStart,
} from './api-store.js';
import { restoreLockState } from './restore-lock.js';
import { STORE_ERASURE_LEFT_CODES, STORE_ERASURE_LEFT_ERRNO } from '../contract/http.js';

/**
 * The cleanup pass over the API profile directory (`apis/`): the files from before engine.db that a
 * stored or a removed connection names are deleted, one at a time, each on the evidence of its own
 * content read at that moment; everything else is kept and listed with its reason.
 *
 * Evidence. An entry is deleted when it is a regular file with one name, at most
 * `FLAT_FILE_MAX_BYTES`, parses as a JSON object whose `id` is a valid profile id byte for byte, and
 * that id is, by a query at this moment on this engine's handle, a stored API connection or a removed
 * one. An old marker is deleted when engine.db holds the import's state and the marker holds what the
 * builds wrote. The import's state never authorizes a deletion, and no name does.
 *
 * Exactly the inode and the bytes judged. The entry is renamed to a quarantine name in the same
 * directory; the quarantine must then be the same inode, with one name, the same size and mtime, and
 * read again it must hold the bytes judged. Only then is the quarantine deleted; otherwise the entry
 * is put back under its name (never over another) and listed `changed`. The quarantine's unlink is
 * the one deletion of this module.
 *
 * Gates. Nothing is renamed or deleted while the engine has no store of its connections, this start
 * could not tell where the import stands, a restore or an import may hold the data directory, or
 * engine.db is no longer the file the engine opened. The last two are asked again directly before
 * each rename. The listing is not gated: every pass lists every entry with its reason.
 *
 * Synchronous from the listing to the last unlink, so no other code of this process runs in between.
 * Every pass judges every entry from a fresh read; nothing is kept between passes.
 */

/** A condition that kept a pass from deleting. */
export type FlatPassGate = 'restore_lock' | 'engine_replaced' | 'no_store' | 'state_unknown';

/**
 * Why an entry is left: its content's reason ({@link FlatFileReason}), a gate that kept its deletion
 * from running, or `delete_failed` when the file system refused the rename or the deletion, or the
 * check of the renamed entry or its way back failed for a reason of the process (its code is recorded).
 */
export type FlatLeftReason = FlatFileReason | FlatPassGate | 'delete_failed';

/** One entry the pass left: its name as JSON text (it may hold anything), and why. */
export interface FlatLeftEntry {
  readonly name: string;
  readonly reason: FlatLeftReason;
}

/** The most entries a pass names; the rest are counted. */
export const FLAT_LEFT_SHOWN = 50;

/** What one pass did and left. */
export interface FlatPassResult {
  /** The directory was listed, or does not exist. */
  readonly listed: boolean;
  /** The condition that kept the pass from deleting, or null. */
  readonly gated: FlatPassGate | null;
  /** The entries the directory holds after the pass (the directory itself, when it is no directory). */
  readonly count: number;
  /** What the pass records as `left_code` (`STORE_ERASURE_LEFT_CODES`, or a file-system error code); null when nothing is left. */
  readonly code: string | null;
  /** The entries it left, at most {@link FLAT_LEFT_SHOWN}. */
  readonly entries: readonly FlatLeftEntry[];
  /** How many it deleted. */
  readonly deleted: number;
}

/** What the pass asks of the engine's store of connections, each at the moment it decides. */
export interface FlatPassStore {
  isLive(id: string): boolean;
  isRemoved(id: string): boolean;
  /** Whether engine.db holds the import's state row. */
  hasImportState(): boolean;
  /** Ends a recorded `lost` once the directory is gone (`done`). */
  endLost(): void;
  /** Records what the pass left on the state row, when there is one. */
  recordLeft(count: number, code: string | null): void;
}

export interface FlatPassDeps {
  readonly apisDir: string;
  /** The data directory the restore lock lives in. */
  readonly dataDir: string;
  /** Null when the engine has no store of its connections: nothing is deleted. */
  readonly store: FlatPassStore | null;
  /** What this start goes by for the import (`mapFlatImportState`); `unknown` keeps the pass from deleting. */
  readonly startState: FlatImportStart | null;
  /** engine.db's path and the inode it had right after the engine opened it (null: not known, so it is not the same). */
  readonly engine: { readonly path: string; readonly openedIno: number | null };
}

/** Points a test can step in at. Never set in production. */
export const flatPassSeams: {
  /** Directly before an entry judged for deletion is renamed, with its path. */
  beforeRename?: ((path: string) => void) | undefined;
  /** After an entry was deleted, with its name. */
  afterUnlink?: ((name: string) => void) | undefined;
  /** After the loop found the directory empty, before it is removed. */
  beforeRmdir?: (() => void) | undefined;
} = {};

/**
 * The code `left_code` records for an error: its file-system code when it has that form, else
 * `error` (an error without one, or a code of another form such as Node's `ERR_*`).
 */
export function leftCodeOf(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && STORE_ERASURE_LEFT_ERRNO.test(code) ? code : 'error';
}

/** `code` when the contract knows it, else `error`: nothing outside the vocabulary is recorded. */
function inVocabulary(code: string | null): string | null {
  if (code === null) return null;
  return (STORE_ERASURE_LEFT_CODES as readonly string[]).includes(code) || STORE_ERASURE_LEFT_ERRNO.test(code) ? code : 'error';
}

/** Whether engine.db's path is still the file the engine opened. */
function engineStill(engine: FlatPassDeps['engine']): boolean {
  if (engine.openedIno === null) return false;
  try {
    return statSync(engine.path).ino === engine.openedIno;
  } catch {
    return false;
  }
}

/** The condition that keeps the pass from deleting now, in this order, or null. */
function gateNow(d: FlatPassDeps): FlatPassGate | null {
  if (d.store === null) return 'no_store';
  if (d.startState === 'unknown') return 'state_unknown';
  let lock: string;
  try { lock = restoreLockState(d.dataDir); } catch { lock = 'unchecked'; }
  if (lock !== 'free') return 'restore_lock';
  if (!engineStill(d.engine)) return 'engine_replaced';
  return null;
}

/** Set when this process failed to record a pass's result on the import's state row; cleared by the next write. */
let leftRowStale = false;

/** Whether the recorded result of the cleanup is older than this process's last pass (its write failed). */
export function flatLeftRowStale(): boolean {
  return leftRowStale;
}

/**
 * One pass over the profile directory. Never throws: an error ends the pass with its code, and what
 * the pass knows by then is recorded.
 */
export function runFlatFilePass(d: FlatPassDeps): FlatPassResult {
  const record = (r: FlatPassResult): FlatPassResult => {
    const code = inVocabulary(r.code);
    if (d.store !== null) {
      try {
        d.store.recordLeft(r.count, code);
        leftRowStale = false;
      } catch {
        // Kept in memory for this process; the next pass writes again. Until one does, the row holds
        // an older result, and the control plane's read answers that it cannot tell.
        leftRowStale = true;
      }
    }
    return { ...r, code };
  };
  try {
    return record(pass(d));
  } catch (err: unknown) {
    return record({ listed: false, gated: null, count: 0, code: leftCodeOf(err), entries: [], deleted: 0 });
  }
}

function pass(d: FlatPassDeps): FlatPassResult {
  const { apisDir } = d;
  let gate = gateNow(d);
  // The directory itself, before anything in it: a link to a directory would be read and emptied.
  try {
    if (!lstatSync(apisDir).isDirectory()) {
      return { listed: false, gated: gate, count: 1, code: 'not_a_file', entries: [{ name: JSON.stringify('apis'), reason: 'not_a_file' }], deleted: 0 };
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return { listed: false, gated: gate, count: 0, code: leftCodeOf(err), entries: [], deleted: 0 };
    // A missing directory counts as empty.
    if (gate === null) d.store?.endLost();
    return { listed: true, gated: gate, count: 0, code: null, entries: [], deleted: 0 };
  }
  let names: string[];
  try {
    names = readdirSync(apisDir).sort();
  } catch (err: unknown) {
    return { listed: false, gated: gate, count: 0, code: leftCodeOf(err), entries: [], deleted: 0 };
  }
  if (names.length > FLAT_DIR_MAX_ENTRIES) return { listed: true, gated: gate, count: names.length, code: 'too_many', entries: [], deleted: 0 };

  const store = d.store;
  const isLive = (id: string): boolean => store?.isLive(id) ?? false;
  const isRemoved = (id: string): boolean => store?.isRemoved(id) ?? false;
  const hasState = store?.hasImportState() ?? false;
  const left: FlatLeftEntry[] = [];
  const leave = (name: string, reason: FlatLeftReason): void => { left.push({ name: JSON.stringify(name), reason }); };
  let code: string | null = null;
  let bytes = 0;
  let deleted = 0;
  for (const name of names) {
    const j = judgeFlatEntry(apisDir, name, isLive, isRemoved, hasState, FLAT_DIR_MAX_BYTES - bytes);
    // Past the byte cap nothing more is read or deleted.
    if (j.overBudget === true) { code = 'too_many'; break; }
    bytes += j.bytes?.length ?? 0;
    const c = j.class;
    // A read that failed for a reason of the process or the system: its code wins over `unrecognised`.
    if (j.errno !== undefined) code ??= j.errno;
    if (c.kind === 'left') { leave(name, c.reason); continue; }
    if (gate !== null || j.bytes === null || j.st === null) { leave(name, gate ?? 'unreadable'); continue; }
    // Asked again directly before the rename: a restore in another process, or a swap of engine.db,
    // may have started since the last entry. Once one holds, nothing more is renamed or deleted.
    gate = gateNow(d);
    if (gate !== null) { leave(name, gate); continue; }
    const outcome = deleteJudged(apisDir, name, j.bytes, j.st);
    if (outcome === 'deleted') {
      deleted++;
      flatPassSeams.afterUnlink?.(name);
    } else if (outcome === 'changed') {
      leave(name, 'changed');
    } else {
      code ??= outcome.code;
      leave(name, 'delete_failed');
    }
  }

  // An empty directory goes, without `recursive`: anything written into it since the listing stays.
  let after: string[];
  try {
    after = readdirSync(apisDir);
  } catch (err: unknown) {
    return { listed: false, gated: gate, count: names.length - deleted, code: code ?? leftCodeOf(err), entries: left.slice(0, FLAT_LEFT_SHOWN), deleted };
  }
  let count = after.length;
  let listed = true;
  if (count === 0 && gate === null) {
    let gone = false;
    try {
      flatPassSeams.beforeRmdir?.();
      rmdirSync(apisDir);
      gone = true;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') gone = true;
      else {
        code ??= leftCodeOf(err);
        try { count = readdirSync(apisDir).length; } catch { listed = false; }
      }
    }
    if (gone) store?.endLost();
  }
  let finalCode: string | null;
  if (code !== null) finalCode = code;
  else if (count === 0) finalCode = null;
  else if (gate !== null) finalCode = gate;
  else finalCode = 'unrecognised';
  return { listed, gated: gate, count, code: finalCode, entries: left.slice(0, FLAT_LEFT_SHOWN), deleted };
}

/**
 * Delete the entry `name` when it is still exactly the file judged: the inode `st` with the bytes
 * `bytes`. Renamed to a quarantine name first; the quarantine is checked, and deleted only when it
 * passes. Otherwise the entry is put back under its name, never over another entry; where that name
 * is taken since, it stays under the quarantine name, and a later pass judges it there.
 */
function deleteJudged(dir: string, name: string, bytes: Buffer, st: FlatEntryStat): 'deleted' | 'changed' | { code: string } {
  const path = join(dir, name);
  flatPassSeams.beforeRename?.(path);
  const quarantine = join(dir, FLAT_QUARANTINE_PREFIX + randomBytes(12).toString('hex'));
  try {
    renameSync(path, quarantine);
  } catch (err: unknown) {
    return { code: leftCodeOf(err) };
  }
  const holds = quarantineHolds(quarantine, st, bytes);
  if (holds === true) {
    try {
      unlinkSync(quarantine);
      return 'deleted';
    } catch (err: unknown) {
      return { code: leftCodeOf(err) };
    }
  }
  // Not the file judged, or the check could not finish: back under its name. `linkSync` refuses a
  // name that is taken (EEXIST: it stays under the quarantine name, listed changed as before).
  try {
    linkSync(quarantine, path);
  } catch (err: unknown) {
    const errno = (err as NodeJS.ErrnoException).code === 'EEXIST' ? null : flatProcessErrno(err);
    if (errno !== null) return { code: errno };
    return holds === false ? 'changed' : holds;
  }
  try { unlinkSync(quarantine); } catch { /* both names stand on one inode: a later pass lists both */ }
  // A check that failed for a reason of the process is no change in the file: not finished, its code.
  return holds === false ? 'changed' : holds;
}

/**
 * Whether the quarantine is the file judged: a regular file, the same inode with one name, the same
 * size and mtime, and, opened again without following a link, the same bytes. `{ code }` when the
 * check failed for a reason of the process or the system ({@link flatProcessErrno}): it cannot tell.
 */
function quarantineHolds(quarantine: string, st: FlatEntryStat, bytes: Buffer): boolean | { code: string } {
  const failed = (err: unknown): false | { code: string } => {
    const code = flatProcessErrno(err);
    return code === null ? false : { code };
  };
  let q;
  try {
    q = lstatSync(quarantine);
  } catch (err: unknown) {
    return failed(err);
  }
  if (!q.isFile() || q.dev !== st.dev || q.ino !== st.ino || q.nlink !== 1 || q.size !== st.size || q.mtimeMs !== st.mtimeMs) return false;
  let fd: number;
  try {
    fd = openSync(quarantine, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (err: unknown) {
    return failed(err);
  }
  try {
    const f = fstatSync(fd);
    if (f.dev !== st.dev || f.ino !== st.ino) return false;
    const buf = Buffer.alloc(st.size + 1);
    let got = 0;
    // run-group-starter: a bounded synchronous read loop; it ends before this function returns and starts nothing that outlives the run.
    for (;;) {
      const n = readSync(fd, buf, got, buf.length - got, null);
      if (n === 0) break;
      got += n;
      if (got > st.size) return false;
    }
    return buf.subarray(0, got).equals(bytes);
  } catch (err: unknown) {
    return failed(err);
  } finally {
    closeSync(fd);
  }
}
