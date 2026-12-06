/**
 * The run's temp root: that it is WIRED, that its cleanup works, and that the hook's teardown
 * really calls it.
 *
 * ⭐ Three of these exist because an adversarial round found them missing AFTER this file shipped,
 * and two were the same mistake in different clothes: a test whose reference its own subject could
 * supply, and a hook whose teardown no test ever called.
 */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readdirSync, readFileSync, chmodSync, statfsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename, dirname } from 'node:path';
import setup from '../../scripts/vitest-global-setup.js';
import {
  RUN_ROOT_PREFIX, RUN_MARKER_FILE, RUN_MARKER_ENV, RUN_HOME_DIR, RUN_SHM_ENV, summariseRunRoot, redirectTmpdirForRun,
  makeShmRootForRun, RUN_SHM_MOUNT, RUN_SHM_MIN_FREE,
} from '../../scripts/test-run-tmpdir.js';

// The hook also points `HOME` into the root it creates (`test-run-home.ts`); a test that calls it
// has to put this run's home back, or the rest of the file runs with a home that was removed.
// The same for the tmpfs root, which the hook replaces with one its teardown then removes.
const RUN_HOME = process.env.HOME;
const RUN_SHM = process.env[RUN_SHM_ENV];

const restoreEnv = (tmp: string | undefined, token: string | undefined): void => {
  if (RUN_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = RUN_HOME;
  if (RUN_SHM === undefined) delete process.env[RUN_SHM_ENV];
  else process.env[RUN_SHM_ENV] = RUN_SHM;
  if (tmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = tmp;
  if (token === undefined) delete process.env[RUN_MARKER_ENV];
  else process.env[RUN_MARKER_ENV] = token;
  mkdirSync(tmpdir(), { recursive: true });
};

// Whether this machine has a tmpfs with room that takes a directory, which is where the hook makes a
// tmpfs root. Elsewhere the hook makes none, and the tests on a stand-in mount below pin that.
const shmUsable = ((): boolean => {
  try {
    const f = statfsSync(RUN_SHM_MOUNT);
    if (f.bavail * f.bsize < RUN_SHM_MIN_FREE) return false;
    rmSync(mkdtempSync(join(RUN_SHM_MOUNT, 'probe-')), { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
})();

// The run root an inner setup() makes lies under this run's root and goes with it; its tmpfs root
// lies in the machine's /dev/shm, so a test that fails before its teardown removes it here.
const dropShm = (shm: string | undefined): void => {
  if (shm !== undefined && shm !== RUN_SHM) rmSync(shm, { recursive: true, force: true });
};

describe('the suite runs inside its own temp root', () => {
  it('tmpdir() is THIS run’s root — proven by a token, not by the name', () => {
    // ⛔ The prefix alone is NOT enough, measured: remove the redirect and run with `TMPDIR`
    // pointing at any directory whose name carries the prefix, and a prefix-only assertion passes
    // (six green, exit 0). The reference was something the subject could supply. The token cannot
    // be supplied by accident — random per run, and it has to match in two places at once.
    const token = process.env[RUN_MARKER_ENV];
    expect(token).toBeTruthy();
    expect(readFileSync(join(tmpdir(), RUN_MARKER_FILE), 'utf8')).toBe(token);
    // The name still matters for recognising an orphan later, so it is checked too — second, as a
    // consequence rather than as the proof.
    expect(basename(tmpdir()).startsWith(RUN_ROOT_PREFIX)).toBe(true);
  });

  it('a naive mkdtemp lands inside the root, which is the whole point', () => {
    const mine = mkdtempSync(join(tmpdir(), 'wiring-probe-'));
    expect(dirname(mine)).toBe(tmpdir());
    expect(mine.startsWith(tmpdir())).toBe(true);
    rmSync(mine, { recursive: true, force: true });
  });

  it('TMPDIR and tmpdir() agree, so a child process inherits the same root', () => {
    expect(process.env.TMPDIR).toBe(tmpdir());
  });
});

describe('summariseRunRoot distinguishes three outcomes', () => {
  it('removed: counts what the fixtures left, ignoring our own marker', () => {
    const root = mkdtempSync(join(tmpdir(), 'summarise-'));
    writeFileSync(join(root, RUN_MARKER_FILE), 'token');
    mkdirSync(join(root, 'a'), { recursive: true });
    writeFileSync(join(root, 'b.txt'), 'x');
    expect(readdirSync(root)).toHaveLength(3);
    // Two, not three: counting the marker would overstate every leak by exactly one.
    expect(summariseRunRoot(root)).toEqual({ state: 'removed', entries: 2 });
    expect(existsSync(root)).toBe(false);
  });

  it('removed: the run’s home is not a leak, what was left inside it is', () => {
    const root = mkdtempSync(join(tmpdir(), 'summarise-home-'));
    writeFileSync(join(root, RUN_MARKER_FILE), 'token');
    mkdirSync(join(root, RUN_HOME_DIR, '.lynox'), { recursive: true });
    writeFileSync(join(root, RUN_HOME_DIR, 'stray.txt'), 'x');
    writeFileSync(join(root, 'b.txt'), 'x');
    // Three: `b.txt` in the root, `.lynox` and `stray.txt` in the home. The home itself is ours.
    expect(summariseRunRoot(root)).toEqual({ state: 'removed', entries: 3 });
    const empty = mkdtempSync(join(tmpdir(), 'summarise-home-empty-'));
    writeFileSync(join(empty, RUN_MARKER_FILE), 'token');
    mkdirSync(join(empty, RUN_HOME_DIR));
    // An empty home leaves the count at 0, so the number can still reach it.
    expect(summariseRunRoot(empty)).toEqual({ state: 'removed', entries: 0 });
  });

  it('absent: a root that is already gone is not a leak', () => {
    const root = join(tmpdir(), 'summarise-absent-does-not-exist');
    expect(existsSync(root)).toBe(false);
    expect(summariseRunRoot(root)).toEqual({ state: 'absent', entries: 0 });
  });

  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    'failed: a root that CANNOT be removed is reported as still there', () => {
    // ⛔ The outcome the three-way split exists for. The first version returned the same value here
    // as for `absent` — opposite facts: one leaks nothing, this one leaks everything under it.
    const root = mkdtempSync(join(tmpdir(), 'summarise-stuck-'));
    const locked = join(root, 'locked');
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, 'held.txt'), 'x');
    chmodSync(locked, 0o500);
    try {
      const outcome = summariseRunRoot(root);
      expect(outcome.state).toBe('failed');
      expect(existsSync(root)).toBe(true);
      if (outcome.state === 'failed') expect(outcome.reason).toBeTruthy();
    } finally {
      chmodSync(locked, 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('the globalSetup hook', () => {
  it('returns a teardown that ACTUALLY removes the root', () => {
    // ⛔ The mutant this exists for: `return () => { console.error(…) }` without calling
    // `summariseRunRoot`. Every other test stays green, the root is never removed, and "zero growth
    // in /tmp" dies silently. No test could see it, because a teardown runs after the last test —
    // so this one calls the hook itself.
    const before = process.env.TMPDIR;
    const beforeToken = process.env[RUN_MARKER_ENV];
    let shm: string | undefined;
    try {
      const teardown = setup();
      shm = process.env[RUN_SHM_ENV];
      const root = process.env.TMPDIR as string;
      expect(existsSync(root)).toBe(true);
      teardown();
      expect(existsSync(root)).toBe(false);
    } finally {
      dropShm(shm);
      restoreEnv(before, beforeToken);
    }
  }, 120_000);

  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    'THROWS when the root survives, because that is the leak this file exists to stop', () => {
    // ⛔ Make the `failed` branch not throw and every other test stays green: the one state in
    // which the redirect has NOT stopped the leak would be the one state nothing acts on.
    const before = process.env.TMPDIR;
    const beforeToken = process.env[RUN_MARKER_ENV];
    let locked = '';
    let shm: string | undefined;
    try {
      const teardown = setup();
      shm = process.env[RUN_SHM_ENV];
      const root = process.env.TMPDIR as string;
      locked = join(root, 'locked');
      mkdirSync(locked, { recursive: true });
      writeFileSync(join(locked, 'held.txt'), 'x');
      chmodSync(locked, 0o500);
      expect(() => { teardown(); }).toThrow(/survived/);
      // And it really is still there — the message is true, not just alarming.
      expect(existsSync(root)).toBe(true);
      // ⛔ The tmpfs root went before that throw. Move its removal below the throw and every other
      // test stays green, while each failed run leaves memory behind in /dev/shm.
      // Only when the hook made one; that it does where there is room is the hook test's to pin.
      if (shm !== undefined) expect(existsSync(shm)).toBe(false);
    } finally {
      if (locked) { chmodSync(locked, 0o700); rmSync(dirname(locked), { recursive: true, force: true }); }
      dropShm(shm);
      restoreEnv(before, beforeToken);
    }
  }, 120_000);
});

describe('the tmpfs root, for the files that ask for it', () => {
  // A stand-in mount: a directory under this run's root, so a test can say how much room there is
  // without depending on the machine's /dev/shm.
  const mount = (): string => mkdtempSync(join(tmpdir(), 'shm-mount-'));

  it('makes a run-bound root under the mount, names it in the variable, and summariseRunRoot removes it', () => {
    const m = mount();
    try {
      const root = makeShmRootForRun(m, 0);
      expect(root).not.toBeNull();
      expect(dirname(root as string)).toBe(m);
      expect(basename(root as string).startsWith(RUN_ROOT_PREFIX)).toBe(true);
      expect(process.env[RUN_SHM_ENV]).toBe(root);
      writeFileSync(join(root as string, 'left.txt'), 'x');
      expect(summariseRunRoot(root as string)).toEqual({ state: 'removed', entries: 1 });
      expect(existsSync(root as string)).toBe(false);
    } finally {
      rmSync(m, { recursive: true, force: true });
      restoreEnv(process.env.TMPDIR, process.env[RUN_MARKER_ENV]);
    }
  });

  it('makes nothing and leaves the variable unset when the mount is missing', () => {
    // Set beforehand, as an outer run would leave it: a stale value must not survive.
    process.env[RUN_SHM_ENV] = '/somewhere/else';
    try {
      expect(makeShmRootForRun(join(tmpdir(), 'no-such-mount'), 0)).toBeNull();
      expect(process.env[RUN_SHM_ENV]).toBeUndefined();
    } finally {
      restoreEnv(process.env.TMPDIR, process.env[RUN_MARKER_ENV]);
    }
  });

  it('makes nothing and leaves the variable unset when the mount has less room than asked', () => {
    const m = mount();
    process.env[RUN_SHM_ENV] = '/somewhere/else';
    try {
      expect(makeShmRootForRun(m, Number.MAX_SAFE_INTEGER)).toBeNull();
      expect(process.env[RUN_SHM_ENV]).toBeUndefined();
      expect(readdirSync(m), 'not even an empty directory is left').toEqual([]);
    } finally {
      rmSync(m, { recursive: true, force: true });
      restoreEnv(process.env.TMPDIR, process.env[RUN_MARKER_ENV]);
    }
  });

  it.skipIf(!shmUsable)('the hook makes one, and its teardown removes it with the run root', () => {
    // ⛔ The mutant this exists for: a teardown that removes the run root and forgets this one. The
    // tmpfs root would outlive every run and hold memory, and no other test could see it.
    const before = process.env.TMPDIR;
    const beforeToken = process.env[RUN_MARKER_ENV];
    let shm: string | undefined;
    try {
      const teardown = setup();
      shm = process.env[RUN_SHM_ENV];
      expect(shm).toBeTruthy();
      expect(dirname(shm as string)).toBe(RUN_SHM_MOUNT);
      expect(existsSync(shm as string)).toBe(true);
      writeFileSync(join(shm as string, 'left.txt'), 'x');
      teardown();
      expect(existsSync(shm as string)).toBe(false);
    } finally {
      dropShm(shm);
      restoreEnv(before, beforeToken);
    }
  }, 120_000);
});

describe('redirectTmpdirForRun', () => {
  it('gives each call its OWN root, so two concurrent suites cannot delete each other', () => {
    const before = process.env.TMPDIR;
    const beforeToken = process.env[RUN_MARKER_ENV];
    try {
      // ⚠ Both calls must start from the SAME base: the first already redirects `TMPDIR`, so a
      // second nests under it and the paths differ even with a fixed name. A mutant replacing
      // `mkdtempSync` with a fixed name survived this exact test until the reset was added.
      const base = before ?? tmpdir();
      const a = redirectTmpdirForRun();
      process.env.TMPDIR = base;
      const b = redirectTmpdirForRun();
      expect(a).not.toBe(b);
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    } finally {
      restoreEnv(before, beforeToken);
    }
  });
});
