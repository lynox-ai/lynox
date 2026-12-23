/**
 * The run's temp root: that it is WIRED, that its cleanup works, and that the hook's teardown
 * really calls it.
 *
 * ⭐ Three of these exist because an adversarial round found them missing AFTER this file shipped,
 * and two were the same mistake in different clothes: a test whose reference its own subject could
 * supply, and a hook whose teardown no test ever called.
 */
import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readdirSync, readFileSync, chmodSync, symlinkSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir, hostname } from 'node:os';
import { join, basename, dirname } from 'node:path';
import setup from '../../scripts/vitest-global-setup.js';
import {
  RUN_ROOT_PREFIX, RUN_MARKER_FILE, RUN_MARKER_ENV, RUN_HOME_DIR, RUN_SHM_ENV, summariseRunRoot, redirectTmpdirForRun,
  makeShmRootForRun, RUN_SHM_MOUNT, RUN_OWNER_FILE, STALE_AFTER_MS, sweepStaleRunRoots,
  parseOwner, pidAlive, RUN_SHM_MOUNT_ENV, shmMount,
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

// ⚠ Every test that calls the hook points the tmpfs mount at a directory of its own under this
// run's root, passed to it as `m`. Against the real /dev/shm the hook's sweep reaches the
// live roots of every suite beside this one, and under a mutation-testing run a mutated sweep
// would delete them. The directory goes afterwards, and the variable is put back, also on failure.
function inMount(body: (m: string) => void): void {
  const beforeMount = process.env[RUN_SHM_MOUNT_ENV];
  const m = mkdtempSync(join(tmpdir(), 'shm-mount-'));
  process.env[RUN_SHM_MOUNT_ENV] = m;
  try {
    body(m);
  } finally {
    if (beforeMount === undefined) delete process.env[RUN_SHM_MOUNT_ENV];
    else process.env[RUN_SHM_MOUNT_ENV] = beforeMount;
    rmSync(m, { recursive: true, force: true });
  }
}

// The run root an inner setup() makes lies under this run's root and goes with it; its tmpfs root
// lies in the mount `shmMount()` names, so a test that fails before its teardown removes it here.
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
    inMount(() => {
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
    });
  }, 120_000);

  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    'THROWS when the root survives, because that is the leak this file exists to stop', () => {
    // ⛔ Make the `failed` branch not throw and every other test stays green: the one state in
    // which the redirect has NOT stopped the leak would be the one state nothing acts on.
    const before = process.env.TMPDIR;
    const beforeToken = process.env[RUN_MARKER_ENV];
    let locked = '';
    let shm: string | undefined;
    inMount(() => {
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
        // test stays green, while each failed run leaves memory behind in the tmpfs mount.
        expect(shm).toBeTruthy();
        expect(existsSync(shm as string)).toBe(false);
      } finally {
        if (locked) { chmodSync(locked, 0o700); rmSync(dirname(locked), { recursive: true, force: true }); }
        dropShm(shm);
        restoreEnv(before, beforeToken);
      }
    });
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

  it('the hook makes one in the mount the variable names, and its teardown removes it with the run root', () => {
    // ⛔ The mutants this exists for: a teardown that removes the run root and forgets this one (the
    // tmpfs root would outlive every run and hold memory, and no other test could see it), and a hook
    // that makes it in /dev/shm instead of the mount the variable names.
    const before = process.env.TMPDIR;
    const beforeToken = process.env[RUN_MARKER_ENV];
    let shm: string | undefined;
    inMount((m) => {
      try {
        const teardown = setup();
        shm = process.env[RUN_SHM_ENV];
        expect(shm).toBeTruthy();
        expect(dirname(shm as string)).toBe(m);
        expect(existsSync(shm as string)).toBe(true);
        writeFileSync(join(shm as string, 'left.txt'), 'x');
        teardown();
        expect(existsSync(shm as string)).toBe(false);
      } finally {
        dropShm(shm);
        restoreEnv(before, beforeToken);
      }
    });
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

describe('sweepStaleRunRoots removes only roots a killed run left', () => {
  const NOW = 10 * STALE_AFTER_MS;
  const OLD = NOW - STALE_AFTER_MS - 1;
  const H = hostname();
  const dead = (): boolean => false;
  const me = typeof process.getuid === 'function' ? process.getuid() : null;
  const asRoot = me === 0;

  /** A pid no process can hold: one above the kernel's limit where Linux names it, so a busy box
   *  cannot reuse it during the test; elsewhere a child that has just exited. */
  function deadPid(): number {
    try {
      return Number(readFileSync('/proc/sys/kernel/pid_max', 'utf8').trim()) + 1;
    } catch {
      return spawnSync(process.execPath, ['-e', '0']).pid as number;
    }
  }
  /** A fresh base, removed afterwards even when an assertion fails. */
  function inBase(body: (b: string) => void): void {
    const b = mkdtempSync(join(tmpdir(), 'sweep-base-'));
    try {
      body(b);
    } finally {
      rmSync(b, { recursive: true, force: true });
    }
  }
  function root(b: string, name: string, owner: string | null): string {
    const dir = join(b, name);
    mkdirSync(join(dir, 'left'), { recursive: true });
    writeFileSync(join(dir, 'left', 'f.txt'), 'x');
    if (owner !== null) writeFileSync(join(dir, RUN_OWNER_FILE), owner);
    return dir;
  }

  it('removes a root older than the limit whose pid is gone, and counts it', () => {
    inBase((b) => {
      const dir = root(b, `${RUN_ROOT_PREFIX}old`, `4242 ${String(OLD)} ${H}\n`);
      expect(sweepStaleRunRoots(b, NOW, dead, me, H)).toEqual({ removed: 1, failed: 0 });
      expect(existsSync(dir)).toBe(false);
    });
  });

  it('keeps an old root whose pid is still alive, and asks about that pid', () => {
    inBase((b) => {
      const dir = root(b, `${RUN_ROOT_PREFIX}alive`, `4242 ${String(OLD)} ${H}\n`);
      const asked: number[] = [];
      const out = sweepStaleRunRoots(b, NOW, (pid) => { asked.push(pid); return true; }, me, H);
      expect(out).toEqual({ removed: 0, failed: 0 });
      expect(asked).toEqual([4242]);
      expect(existsSync(dir)).toBe(true);
    });
  });

  it('keeps a root exactly at the limit and a younger one, even with the pid gone', () => {
    inBase((b) => {
      const edge = root(b, `${RUN_ROOT_PREFIX}edge`, `4242 ${String(NOW - STALE_AFTER_MS)} ${H}\n`);
      const young = root(b, `${RUN_ROOT_PREFIX}young`, `4242 ${String(NOW - 1000)} ${H}\n`);
      expect(sweepStaleRunRoots(b, NOW, dead, me, H)).toEqual({ removed: 0, failed: 0 });
      expect(existsSync(edge)).toBe(true);
      expect(existsSync(young)).toBe(true);
    });
  });

  it('keeps a root made on another host, whose pid means nothing here', () => {
    inBase((b) => {
      const dir = root(b, `${RUN_ROOT_PREFIX}elsewhere`, `4242 ${String(OLD)} other-${H}\n`);
      expect(sweepStaleRunRoots(b, NOW, dead, me, H)).toEqual({ removed: 0, failed: 0 });
      expect(existsSync(dir)).toBe(true);
    });
  });

  it('keeps a root without an owner file or with a malformed one', () => {
    inBase((b) => {
      const none = root(b, `${RUN_ROOT_PREFIX}none`, null);
      const bad = root(b, `${RUN_ROOT_PREFIX}bad`, `4242 ${String(OLD)} ${H} extra\n`);
      expect(sweepStaleRunRoots(b, NOW, dead, me, H)).toEqual({ removed: 0, failed: 0 });
      expect(existsSync(none)).toBe(true);
      expect(existsSync(bad)).toBe(true);
    });
  });

  it('keeps a root whose owner file is a link or a FIFO, without reading it', () => {
    inBase((b) => {
      const linked = root(b, `${RUN_ROOT_PREFIX}linked`, null);
      const real = join(b, 'real-owner');
      writeFileSync(real, `4242 ${String(OLD)} ${H}\n`);
      symlinkSync(real, join(linked, RUN_OWNER_FILE));
      const fifo = root(b, `${RUN_ROOT_PREFIX}fifo`, null);
      const fifoPath = join(fifo, RUN_OWNER_FILE);
      // A FIFO that nobody writes would block a plain read forever; the check must not open it.
      expect(spawnSync('mkfifo', [fifoPath]).status).toBe(0);
      // ⚠ A writer that feeds the FIFO a valid stale owner line after a second. With the check in
      // place nobody reads, the writer stays blocked and is killed below. Without it, the read
      // unblocks and the root is removed, so a regression FAILS this test instead of hanging the
      // run. Its own process group, so the kill takes the sleep with it.
      const writer = spawn('sh', ['-c', 'sleep 1; printf "%s\\n" "$1" > "$2"', 'sh',
        `4242 ${String(OLD)} ${H}`, fifoPath], { stdio: 'ignore', detached: true });
      try {
        expect(sweepStaleRunRoots(b, NOW, dead, me, H)).toEqual({ removed: 0, failed: 0 });
        expect(existsSync(linked)).toBe(true);
        expect(existsSync(fifo)).toBe(true);
      } finally {
        if (writer.pid !== undefined) process.kill(-writer.pid, 'SIGKILL');
      }
    });
  });

  it('keeps a directory without the prefix, even with a stale owner file', () => {
    inBase((b) => {
      const other = root(b, 'someone-else-old', `4242 ${String(OLD)} ${H}\n`);
      expect(sweepStaleRunRoots(b, NOW, dead, me, H)).toEqual({ removed: 0, failed: 0 });
      expect(existsSync(other)).toBe(true);
    });
  });

  it('keeps a link that carries the prefix, and what it points to', () => {
    inBase((b) => {
      const target = root(b, 'target', `4242 ${String(OLD)} ${H}\n`);
      const link = join(b, `${RUN_ROOT_PREFIX}link`);
      symlinkSync(target, link);
      expect(sweepStaleRunRoots(b, NOW, dead, me, H)).toEqual({ removed: 0, failed: 0 });
      expect(existsSync(link)).toBe(true);
      expect(existsSync(join(target, 'left', 'f.txt'))).toBe(true);
    });
  });

  it.skipIf(me === null)('keeps a root that belongs to another user', () => {
    inBase((b) => {
      const dir = root(b, `${RUN_ROOT_PREFIX}foreign`, `4242 ${String(OLD)} ${H}\n`);
      expect(sweepStaleRunRoots(b, NOW, dead, (me as number) + 1, H)).toEqual({ removed: 0, failed: 0 });
      expect(existsSync(dir)).toBe(true);
    });
  });

  it.skipIf(asRoot)('counts a stale root it could not remove as failed, not removed', () => {
    inBase((b) => {
      const dir = root(b, `${RUN_ROOT_PREFIX}stuck`, `4242 ${String(OLD)} ${H}\n`);
      chmodSync(join(dir, 'left'), 0o500);
      try {
        expect(sweepStaleRunRoots(b, NOW, dead, me, H)).toEqual({ removed: 0, failed: 1 });
        expect(existsSync(dir)).toBe(true);
        // The owner file survives the failed attempt, so the next sweep reports the root again
        // instead of keeping it silently as one without an owner.
        expect(existsSync(join(dir, RUN_OWNER_FILE))).toBe(true);
        expect(sweepStaleRunRoots(b, NOW, dead, me, H)).toEqual({ removed: 0, failed: 1 });
      } finally {
        chmodSync(join(dir, 'left'), 0o700);
      }
    });
  });

  it.skipIf(asRoot)('keeps the owner file of a stuck root whatever order the directory lists its entries in', () => {
    // ⚠ One root is not enough: a single recursive rmSync of the root (the bug this pins) loses the
    // owner file only when readdir lists it before the locked entry, and ext4 orders entries by a
    // per-filesystem hash. Eight roots with differently named locked entries make it all but certain
    // that at least one lists the owner file first, on any machine.
    inBase((b) => {
      const locked: string[] = [];
      for (let i = 0; i < 8; i++) {
        const dir = join(b, `${RUN_ROOT_PREFIX}order-${String(i)}`);
        const stuck = join(dir, `held-${String(i)}-${'x'.repeat(i + 1)}`);
        mkdirSync(stuck, { recursive: true });
        writeFileSync(join(stuck, 'f.txt'), 'x');
        writeFileSync(join(dir, RUN_OWNER_FILE), `4242 ${String(OLD)} ${H}\n`);
        chmodSync(stuck, 0o500);
        locked.push(stuck);
      }
      try {
        expect(sweepStaleRunRoots(b, NOW, dead, me, H)).toEqual({ removed: 0, failed: 8 });
        for (const stuck of locked) expect(existsSync(join(dirname(stuck), RUN_OWNER_FILE))).toBe(true);
      } finally {
        for (const stuck of locked) chmodSync(stuck, 0o700);
      }
    });
  });

  it('returns nothing removed for a base it cannot read, and does not throw', () => {
    expect(sweepStaleRunRoots(join(tmpdir(), 'sweep-no-such-base'), NOW, dead, me, H)).toEqual({ removed: 0, failed: 0 });
  });

  it('parseOwner reads exactly one pid, one start and one host, nothing else', () => {
    expect(parseOwner('123 456 box-1.local\n')).toEqual({ pid: 123, start: 456, host: 'box-1.local' });
    expect(parseOwner('123 456 h')).toEqual({ pid: 123, start: 456, host: 'h' });
    expect(parseOwner(`123 456 ${'a'.repeat(253)}\n`)).toEqual({ pid: 123, start: 456, host: 'a'.repeat(253) });
    for (const bad of ['', '123 456\n', '0 456 h\n', '-1 456 h\n', '123 456 h x\n', ' 123 456 h\n',
      '123 4x6 h\n', '123 456 h\n\n', '123 456 -h\n', '123 456 h/x\n', `123 456 ${'a'.repeat(254)}\n`]) {
      expect(parseOwner(bad)).toBeNull();
    }
  });

  it('pidAlive sees this process and not one that has exited', () => {
    expect(pidAlive(process.pid)).toBe(true);
    const child = spawnSync(process.execPath, ['-e', '0']);
    expect(child.pid).toBeGreaterThan(0);
    expect(pidAlive(child.pid as number)).toBe(false);
  });

  it.skipIf(asRoot || me === null)('pidAlive counts a process of another user as alive (EPERM), so its root stays', () => {
    // pid 1 belongs to root; signal 0 to it from an ordinary user fails with EPERM, not ESRCH.
    expect(pidAlive(1)).toBe(true);
  });

  it('both roots name this process, the current time and this host as owner, and neither counts it as a leak', () => {
    const before = process.env.TMPDIR;
    const beforeToken = process.env[RUN_MARKER_ENV];
    const m = mkdtempSync(join(tmpdir(), 'shm-mount-'));
    try {
      const t0 = Date.now();
      const dir = redirectTmpdirForRun();
      const shm = makeShmRootForRun(m, 0) as string;
      for (const r of [dir, shm]) {
        const owner = parseOwner(readFileSync(join(r, RUN_OWNER_FILE), 'utf8'));
        expect(owner?.pid).toBe(process.pid);
        expect(owner?.host).toBe(H);
        expect(owner?.start).toBeGreaterThanOrEqual(t0);
        expect(owner?.start).toBeLessThanOrEqual(Date.now());
      }
      expect(summariseRunRoot(dir)).toEqual({ state: 'removed', entries: 0 });
      expect(summariseRunRoot(shm)).toEqual({ state: 'removed', entries: 0 });
    } finally {
      rmSync(m, { recursive: true, force: true });
      restoreEnv(before, beforeToken);
    }
  });

  it('the globalSetup hook sweeps the temp dir before it makes its own root, and says so', () => {
    const before = process.env.TMPDIR;
    const beforeToken = process.env[RUN_MARKER_ENV];
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const gone = deadPid();
    let shm: string | undefined;
    inBase((b) => {
      const stale = root(b, `${RUN_ROOT_PREFIX}killed`, `${String(gone)} ${String(Date.now() - STALE_AFTER_MS - 60_000)} ${H}\n`);
      inMount(() => {
        try {
          process.env.TMPDIR = b;
          const teardown = setup();
          shm = process.env[RUN_SHM_ENV];
          expect(existsSync(stale)).toBe(false);
          expect(spy.mock.calls.map((c) => String(c[0]))).toContain(
            `test temp roots of killed runs in ${b}: 1 removed, 0 could not be removed`);
          teardown();
        } finally {
          spy.mockRestore();
          dropShm(shm);
          restoreEnv(before, beforeToken);
        }
      });
    });
  }, 120_000);

  it('the globalSetup hook sweeps the tmpfs mount the variable names, and says so', () => {
    // ⛔ The mutants this exists for: a hook that sweeps only the temp dir (a killed run's tmpfs root
    // holds memory, and nothing else would remove it before the machine restarts), and a hook that
    // sweeps the fixed /dev/shm instead of the mount the variable names.
    const before = process.env.TMPDIR;
    const beforeToken = process.env[RUN_MARKER_ENV];
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const gone = deadPid();
    let shm: string | undefined;
    inMount((m) => {
      const stale = root(m, `${RUN_ROOT_PREFIX}killed`, `${String(gone)} ${String(Date.now() - STALE_AFTER_MS - 60_000)} ${H}\n`);
      try {
        const teardown = setup();
        shm = process.env[RUN_SHM_ENV];
        expect(existsSync(stale)).toBe(false);
        const said = spy.mock.calls.map((c) => String(c[0]));
        expect(said).toContain(`test temp roots of killed runs in ${m}: 1 removed, 0 could not be removed`);
        // A mount other than /dev/shm is said once, so an inherited variable does not turn the real
        // mount's sweep off unseen.
        expect(said).toContain(`test tmpfs mount from ${RUN_SHM_MOUNT_ENV}: ${m}`);
        teardown();
      } finally {
        spy.mockRestore();
        dropShm(shm);
        restoreEnv(before, beforeToken);
      }
    });
  }, 120_000);

  it.skipIf(asRoot)('the globalSetup hook says so when a stale root could not be removed, even with none removed', () => {
    // ⛔ The mutant this exists for: a report line only when something was removed, which hides a
    // stuck stale root for good.
    const before = process.env.TMPDIR;
    const beforeToken = process.env[RUN_MARKER_ENV];
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const gone = deadPid();
    let shm: string | undefined;
    inMount((m) => {
      const stuck = root(m, `${RUN_ROOT_PREFIX}stuck`, `${String(gone)} ${String(Date.now() - STALE_AFTER_MS - 60_000)} ${H}\n`);
      chmodSync(join(stuck, 'left'), 0o500);
      try {
        const teardown = setup();
        shm = process.env[RUN_SHM_ENV];
        expect(existsSync(stuck)).toBe(true);
        const said = spy.mock.calls.map((c) => String(c[0]));
        expect(said).toContain(`test temp roots of killed runs in ${m}: 0 removed, 1 could not be removed`);
        teardown();
      } finally {
        chmodSync(join(stuck, 'left'), 0o700);
        spy.mockRestore();
        dropShm(shm);
        restoreEnv(before, beforeToken);
      }
    });
  }, 120_000);

  it('shmMount names the variable’s directory when it is set, and /dev/shm only when it is not', () => {
    const beforeMount = process.env[RUN_SHM_MOUNT_ENV];
    try {
      delete process.env[RUN_SHM_MOUNT_ENV];
      expect(shmMount()).toBe(RUN_SHM_MOUNT);
      process.env[RUN_SHM_MOUNT_ENV] = '';
      expect(shmMount()).toBe(RUN_SHM_MOUNT);
      process.env[RUN_SHM_MOUNT_ENV] = ' \t';
      expect(shmMount()).toBe(RUN_SHM_MOUNT);
      // A directory that is gone is still the answer: falling back would hand the shared mount back.
      const gone = join(tmpdir(), 'no-such-shm-mount');
      process.env[RUN_SHM_MOUNT_ENV] = gone;
      expect(shmMount()).toBe(gone);
      expect(makeShmRootForRun(undefined, 0)).toBeNull();
      // A relative value with a trailing slash is made absolute, so every caller names the same dir.
      process.env[RUN_SHM_MOUNT_ENV] = 'rel-shm-mount/';
      expect(shmMount()).toBe(join(process.cwd(), 'rel-shm-mount'));
    } finally {
      dropShm(process.env[RUN_SHM_ENV]);
      if (beforeMount === undefined) delete process.env[RUN_SHM_MOUNT_ENV];
      else process.env[RUN_SHM_MOUNT_ENV] = beforeMount;
      restoreEnv(process.env.TMPDIR, process.env[RUN_MARKER_ENV]);
    }
  });
});
