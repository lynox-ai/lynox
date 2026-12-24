/**
 * One temp root per suite run, so a fixture cannot leak into the shared `/tmp`.
 *
 * ⛔ WHY THIS SHAPE, and not a helper every test file calls. Measured **2026-10-02 early**, before
 * a one-off cleanup: `/tmp` held ~36800 entries from at least 14 fixtures across both repos.
 * ⚠ Those absolute figures are already stale — a later count the same day found ~21900, because
 * ~15000 of the directories were removed by hand in between. The number that does NOT go stale is
 * the SHAPE: every one of those fixtures hands back a path inside a directory it created, and
 * removes only the path. The form was the same
 * everywhere: `mkdtempSync` hands back a path INSIDE the directory it created, the teardown
 * removes that path, and the directory stays. Every one of those files is individually correct
 * about what it created and wrong about what it left.
 *
 * A shared `makeTmpDir()` helper fixes the 14 that adopt it and answers the only question that
 * matters — *would a future test file whose author does not know the solution fall in anyway?* —
 * with **yes**. Redirecting `TMPDIR` for the run answers it with **no**: `os.tmpdir()` reads the
 * variable on every call, so a file written next year with the same `mkdtempSync(join(tmpdir(),
 * …))` lands under the run root and is removed with it, having never heard of this file.
 *
 * Verified before building it, because it is an assumption about the test runner rather than
 * about our code: with `pool: 'forks'`, a `TMPDIR` set in `globalSetup` DOES reach the worker
 * processes — a probe inside a fork reported `tmpdir()` as the run root and its `mkdtempSync`
 * landing there.
 *
 * ⚠ What this does NOT do: make the fixtures correct. They still leave their directories behind,
 * now inside the run root instead of in `/tmp`, and `summariseRunRoot` counts them so the number
 * is visible rather than silently swept. Cleaning them up at the source stays worth doing; this
 * removes the consequence, not the cause.
 *
 * ⚠ And it is not a sandbox. A test that builds an ABSOLUTE path into `/tmp` bypasses it
 * completely — the redirect only covers code that asks `os.tmpdir()` where to go.
 *
 * ⚠ A run that is KILLED never reaches its teardown, so its roots stay: the run root in the temp
 * dir and the tmpfs root in the tmpfs mount (`/dev/shm`, or what `shmMount()` names). The next
 * run sweeps such roots before it makes its own (`sweepStaleRunRoots`): only ours, only older
 * than a day, only when the process that made them is gone.
 */
import { mkdtempSync, rmSync, readdirSync, readFileSync, statfsSync, writeFileSync, lstatSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir, hostname } from 'node:os';
import { join, resolve } from 'node:path';

/** The prefix a run root carries, so an orphan is recognisable as ours. */
export const RUN_ROOT_PREFIX = 'lynox-test-run-';

/**
 * A token this process writes into the root AND into the environment, so a test can tell
 * "globalSetup redirected me here" from "something named this directory like a run root".
 *
 * ⛔ Added because the wiring test that shipped with this file was satisfiable from OUTSIDE.
 * Measured: remove the redirect and run with `TMPDIR` pointing at any directory whose name carries
 * the prefix, and the test passes — six green, exit 0. The reference it compared against was
 * something its own subject could supply. **Never let the subject produce the test's precondition.**
 *
 * The token closes it because it is random per run and must match in two places at once: an
 * accidental environment cannot satisfy that, and a deliberate one is a lie rather than a mistake.
 */
export const RUN_MARKER_FILE = '.lynox-test-run';
export const RUN_MARKER_ENV = 'LYNOX_TEST_RUN';

/** The run's own home inside the root (`test-run-home.ts`). Here, so both files can name it. */
export const RUN_HOME_DIR = 'home';

/**
 * Who made a root: `<pid> <start ms> <host>`, one line, in the run root and in the tmpfs root.
 * Read only by the sweep below, so that a root whose run was killed before its teardown (OOM, a
 * cancelled suite, a closed pane) is removed by a later run instead of staying for good.
 * A signal handler cannot do this: SIGKILL runs none. The host is there because a pid
 * means something only on the machine (and pid namespace) that made it.
 */
export const RUN_OWNER_FILE = '.lynox-test-run-owner';

/** A root is swept only when its run started more than this long ago AND its process is gone. */
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

function ownerLine(): string {
  return `${String(process.pid)} ${String(Date.now())} ${hostname()}\n`;
}

/**
 * Create the run root and point `TMPDIR` at it. Returns the path.
 *
 * `mkdtempSync` rather than a fixed name: two suites can run at once (two worktrees, a watch
 * mode beside a full run), and a fixed name would have them deleting each other's root in
 * teardown — the exact failure a shared cache taught us to avoid.
 */
export function redirectTmpdirForRun(): string {
  const root = mkdtempSync(join(tmpdir(), RUN_ROOT_PREFIX));
  const token = randomBytes(16).toString('hex');
  writeFileSync(join(root, RUN_MARKER_FILE), token);
  writeFileSync(join(root, RUN_OWNER_FILE), ownerLine());
  process.env.TMPDIR = root;
  process.env[RUN_MARKER_ENV] = token;
  return root;
}

/**
 * A second root for this run, on tmpfs, for the test files that ask for it by reading
 * `RUN_SHM_ENV`. Nothing else moves: `TMPDIR` stays the run root above.
 *
 * Why it exists: opening and closing a SQLite file fsyncs it, and on a busy disk one such call
 * was measured above 10 s, past the hook limit; the size of the write-ahead log made no
 * difference. On tmpfs an fsync costs nothing. A file that opens a database in every test can
 * put it here instead of on the disk.
 *
 * Why it is opt-in: tmpfs is memory. A file that leaves its directories behind would hold memory
 * until the teardown, and the run root holds a whole suite's leftovers. So only a file that
 * cleans up after itself should ask for it.
 *
 * Bound to the run like the run root: the teardown in `vitest-global-setup.ts` removes it with
 * `summariseRunRoot`, in the main process, so a worker that dies does not leave it behind. That
 * is the difference from a test that names `/dev/shm` itself. The mount is `shmMount()`.
 * ⚠ Not when the main process itself is killed: then the teardown never runs, as with the run
 * root, and here what tests left there holds memory until a later run sweeps the mount
 * (`sweepStaleRunRoots`, a day later at the earliest) or the machine restarts.
 *
 * Returns the path, or `null` with the variable unset when the mount is missing, not writable, or
 * has less than `minFree` bytes free; a file then falls back to `tmpdir()`. One test in the bulk
 * tool's file peaks below 17 MB, so the default asks for four times that.
 * ⚠ The room is checked once, at the start. Suites running side by side each take their own root,
 * and a tmpfs that fills up during a run fails the test that hits it (ENOSPC); it does not fall
 * back to the disk.
 */
export const RUN_SHM_ENV = 'LYNOX_TEST_RUN_SHM';
export const RUN_SHM_MOUNT = '/dev/shm';
export const RUN_SHM_MIN_FREE = 64 * 1024 * 1024;

/**
 * Names the tmpfs mount in place of `/dev/shm`. A mutation-testing run sets it to a directory of
 * its own, so a mutant of the sweep below reaches only that directory and never the shared mount
 * where other suites keep their live roots.
 */
export const RUN_SHM_MOUNT_ENV = 'LYNOX_TEST_SHM_MOUNT';

/**
 * The tmpfs mount for this run: the variable when it is set and not blank, else `/dev/shm`.
 * ⚠ A set variable is used even when its directory is gone. Falling back to `/dev/shm` then would
 * hand a mutant the shared mount again; a missing mount only means no tmpfs root and nothing swept.
 */
export function shmMount(): string {
  const named = process.env[RUN_SHM_MOUNT_ENV]?.trim();
  return named ? resolve(named) : RUN_SHM_MOUNT;
}

export function makeShmRootForRun(mount: string = shmMount(), minFree: number = RUN_SHM_MIN_FREE): string | null {
  // Unset first: a value inherited from an outer run names a root this run does not own.
  delete process.env[RUN_SHM_ENV];
  let root: string;
  try {
    const fs = statfsSync(mount);
    if (fs.bavail * fs.bsize < minFree) return null;
    root = mkdtempSync(join(mount, RUN_ROOT_PREFIX));
  } catch {
    return null;
  }
  try {
    writeFileSync(join(root, RUN_OWNER_FILE), ownerLine());
  } catch {
    // Without an owner file the root is still usable; only a later sweep will keep it for good.
  }
  process.env[RUN_SHM_ENV] = root;
  return root;
}

/**
 * What the run left in its root, and then remove it.
 *
 * ⛔ THREE outcomes, not two. The first version returned `{ entries: 0, removed: false }` both when
 * the root was already gone and when `rmSync` FAILED. Those are opposite facts — one leaks nothing,
 * the other leaks everything under it — and a caller cannot act differently on them if they arrive
 * as the same value. Same failure as a probe reporting "nothing found" for "could not look".
 *
 * Separated from the teardown hook on purpose: a teardown runs after the last test, so no test can
 * observe it. As a function it can be witnessed, which is the difference between a cleanup that is
 * claimed and one that is tested.
 *
 * ⚠ An `ensureRunRoot` sat here as a "belt for the case where something removed the root mid-run".
 * It was reachable from nothing but its own test, and had it ever fired it would have recreated the
 * root at 0775 instead of the 0700 `mkdtempSync` gives — widening a directory every test writes
 * into. A guard with no caller is not defence in depth.
 */
export type RunRootOutcome =
  /** We removed it. `entries` is what the fixtures left inside. */
  | { state: 'removed'; entries: number }
  /** It was already gone — somebody else's cleanup, or a `TMPDIR` nobody redirected. No leak. */
  | { state: 'absent'; entries: 0 }
  /** It is STILL THERE and we could not remove it. This is the leak the redirect exists to stop. */
  | { state: 'failed'; entries: number; reason: string };

export function summariseRunRoot(root: string): RunRootOutcome {
  let entries = 0;
  try {
    // Everything in the root except our own marker. ⚠ NOT the same as "what the fixtures left":
    // Node writes `node-compile-cache` here too, because that follows `TMPDIR` like everything
    // else — so the count is normally one higher than the number of leaked fixture directories.
    // Filtering a growing list of known-innocent names would be worse: it would hide a real leak
    // the day something new appears. The honest reading is "entries in the run root", and the
    // marker is excluded only because THIS file creates it.
    entries = readdirSync(root).filter((n) => n !== RUN_MARKER_FILE && n !== RUN_OWNER_FILE && n !== RUN_HOME_DIR).length;
    // The run's home is created by globalSetup, like the marker, so it is not itself a leak; what
    // tests leave INSIDE it is (a `.lynox` an engine created, say), and counting the home as one
    // entry would hide all of that behind a number that could never reach 0.
    try {
      entries += readdirSync(join(root, RUN_HOME_DIR)).length;
    } catch {
      // No home: a root made by `redirectTmpdirForRun` alone, as its own tests do.
    }
  } catch {
    return { state: 'absent', entries: 0 };
  }
  try {
    rmSync(root, { recursive: true, force: true });
    return { state: 'removed', entries };
  } catch (e) {
    return { state: 'failed', entries, reason: e instanceof Error ? e.message : String(e) };
  }
}

/** Whether a process with this pid exists. EPERM means it exists under another user. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** `<pid> <start ms> <host>` from an owner file, or null when the line is not exactly that. */
export function parseOwner(text: string): { pid: number; start: number; host: string } | null {
  const m = /^([1-9][0-9]{0,9}) ([0-9]{1,15}) ([A-Za-z0-9][A-Za-z0-9._-]{0,252})\n?$/.exec(text);
  if (m === null) return null;
  return { pid: Number(m[1]), start: Number(m[2]), host: m[3] as string };
}

export interface SweepOutcome { removed: number; failed: number }

/**
 * Remove run roots that a killed run left in `base`, before this run makes its own.
 *
 * A root goes only when ALL of these hold, checked on the entry itself:
 * - its name carries the prefix and it is a real directory, not a link (lstat);
 * - it belongs to this user (a root of another user is not ours to judge);
 * - its owner file is a regular file (not a link or a FIFO, which would block the read) and
 *   reads exactly `<pid> <start ms> <host>`, with this host;
 * - that start lies more than `STALE_AFTER_MS` back, and that pid is not alive.
 *
 * ⚠ A root without an owner file is kept. Roots from before this file wrote one have no pid to
 * check, and removing them would be removing another run's directory on age alone; they are
 * left for a person to clear. The same holds after a machine changes its hostname:
 * its older roots name the old host and are kept for good, unreported. A reused pid keeps a stale
 * root one more time; it never removes a live one. The host does not pin the pid namespace: two
 * containers with one hostname, one uid and one shared temp dir could read each other's live runs
 * as dead. Nothing here throws: a sweep that fails must not stop the suite.
 */
export function sweepStaleRunRoots(
  base: string,
  now: number = Date.now(),
  alive: (pid: number) => boolean = pidAlive,
  uid: number | null = typeof process.getuid === 'function' ? process.getuid() : null,
  host: string = hostname(),
): SweepOutcome {
  const out: SweepOutcome = { removed: 0, failed: 0 };
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!name.startsWith(RUN_ROOT_PREFIX)) continue;
    const dir = join(base, name);
    try {
      const st = lstatSync(dir);
      if (!st.isDirectory()) continue;
      if (uid !== null && st.uid !== uid) continue;
      const ownerFile = join(dir, RUN_OWNER_FILE);
      if (!lstatSync(ownerFile).isFile()) continue;
      const owner = parseOwner(readFileSync(ownerFile, 'utf8'));
      if (owner === null || owner.host !== host) continue;
      if (now - owner.start <= STALE_AFTER_MS) continue;
      if (alive(owner.pid)) continue;
    } catch {
      continue;
    }
    try {
      // Everything but the owner file first, the owner file with the root last: a root that is
      // only partly removable keeps its owner file, so the next sweep counts it as failed again
      // instead of skipping it silently as a root without one. ⚠ Not when only the root directory
      // itself cannot be removed (a base this user cannot write): then the owner file is gone and
      // the empty root is kept unreported. With a sticky temp dir and a root of this user that
      // does not arise.
      for (const entry of readdirSync(dir)) {
        if (entry !== RUN_OWNER_FILE) rmSync(join(dir, entry), { recursive: true, force: true });
      }
      rmSync(dir, { recursive: true, force: true });
      out.removed += 1;
    } catch {
      out.failed += 1;
    }
  }
  return out;
}
