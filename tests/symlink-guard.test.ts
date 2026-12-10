/**
 * Tests for scripts/symlink-guard.mjs, the check that no commit in a pull request adds a link whose
 * target is absolute or leads out of the tree (a worktree's `node_modules` link, committed with the
 * machine's paths in it). Each case builds a real repository with real link commits and runs the
 * script as CI does, so the positive control is a commit the guard must turn red.
 *
 * The same file lives in the other repository; the two copies differ only in the script path.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/symlink-guard.mjs', import.meta.url));
// Imported as well as run: the rule itself is tested on its own, and a script that does not load
// fails this whole file rather than one case.
const { linkProblem, shownPath } = await import(pathToFileURL(SCRIPT).href) as { linkProblem: (target: string) => string | null; shownPath: (path: string) => string };

/** Git exports `GIT_DIR` and friends inside hooks; left in place they point the fixture at this repository. */
const CLEAN_ENV = { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined } as NodeJS.ProcessEnv;

let dir: string;

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', ...args], { cwd: dir, env: CLEAN_ENV, encoding: 'utf8' }).trim();
}

function commitAll(message: string): string {
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', message);
  return git('rev-parse', 'HEAD');
}

function guard(base: string, head: string): { status: number | null; out: string; err: string } {
  const r = spawnSync('node', [SCRIPT, 'check', base, head], { cwd: dir, env: CLEAN_ENV, encoding: 'utf8' });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'symlink-guard-'));
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), 'x\n');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('linkProblem', () => {
  it('refuses an absolute target', () => {
    expect(linkProblem('/home/x/node_modules')).toBe('absolute');
  });

  it('refuses a backslash, a colon or a control character: Windows paths, and text behind a NUL', () => {
    expect(linkProblem('C:\\Users\\x\\node_modules')).toBe('unusual');
    expect(linkProblem('C:/Users/x')).toBe('unusual');
    expect(linkProblem('C:foo')).toBe('unusual');
    expect(linkProblem('\\\\server\\share')).toBe('unusual');
    expect(linkProblem('..\\..\\home\\u')).toBe('unusual');
    expect(linkProblem('ok\u0000/home/u/secret')).toBe('unusual');
  });

  it('refuses any target that climbs with "..", wherever the ".." stands', () => {
    expect(linkProblem('../other/node_modules')).toBe('climbs');
    expect(linkProblem('d/d/../outside')).toBe('climbs');
    expect(linkProblem('./..')).toBe('climbs');
    expect(linkProblem('a/..')).toBe('climbs');
  });

  it('CONTROL: lets a relative target without ".." pass, names that only start with dots included', () => {
    expect(linkProblem('docs/guide.md')).toBeNull();
    expect(linkProblem('./docs')).toBeNull();
    expect(linkProblem('a//b')).toBeNull();
    expect(linkProblem('...')).toBeNull();
    expect(linkProblem('..hidden/x')).toBeNull();
  });
});

describe('shownPath', () => {
  it('quotes a path, escapes control, bidi and C1 characters and breaks up `##[`, so a name cannot reorder, hide or command the log line', () => {
    expect(shownPath('node_modules')).toBe('"node_modules"');
    expect(shownPath('a\u202Eb')).toBe('"a\\u{202e}b"');
    expect(shownPath('a\u0085b\u007fc')).toBe('"a\\u{85}b\\u{7f}c"');
    expect(shownPath('a\u{E0041}b')).toBe('"a\\u{e0041}b"');
    expect(shownPath('a\nb')).toBe('"a\\nb"');
    // The older command form, found anywhere in a line, is broken up.
    expect(shownPath('a/##[add-mask]b')).toBe('"a/# #[add-mask]b"');
    // A name that holds the text of an escape is told apart from the escaped character.
    expect(shownPath('a\\u{202e}b')).toBe('"a\\\\u{202e}b"');
    expect(shownPath('a\\u{202e}b')).not.toBe(shownPath('a\u202Eb'));
  });
});

describe('symlink-guard', () => {
  it('turns red on a commit that adds a node_modules link with an absolute target, and does not print the target', () => {
    const base = commitAll('base');
    symlinkSync('/home/someone/projects/checkout-of-another-worktree/node_modules', join(dir, 'node_modules'));
    const head = commitAll('add a link');
    // The fixture really holds a link blob: mode 120000.
    expect(git('ls-tree', head, 'node_modules')).toMatch(/^120000 blob /);
    const r = guard(base, head);
    expect(r.status).toBe(1);
    expect(r.err).toContain('"node_modules"');
    expect(r.err).toContain('an absolute target');
    expect(r.err + r.out).not.toContain('/home/someone');
    expect(r.err + r.out).not.toContain('checkout-of-another-worktree');
  });

  it('turns red on a link whose relative target climbs out of the tree', () => {
    const base = commitAll('base');
    mkdirSync(join(dir, 'pkg'));
    symlinkSync('../../elsewhere/node_modules', join(dir, 'pkg', 'node_modules'));
    const head = commitAll('add a link out of the tree');
    const r = guard(base, head);
    expect(r.status).toBe(1);
    expect(r.err).toContain('"pkg/node_modules"');
    expect(r.err).toContain('a target that climbs with ".."');
  });

  it('turns red on a link added and removed again on the branch: the history still holds it', () => {
    const base = commitAll('base');
    symlinkSync('/abs/node_modules', join(dir, 'node_modules'));
    commitAll('add');
    rmSync(join(dir, 'node_modules'));
    const head = commitAll('remove');
    expect(guard(base, head).status).toBe(1);
  });

  it('turns red on a file changed into a link', () => {
    writeFileSync(join(dir, 'conf'), 'x\n');
    const base = commitAll('base');
    rmSync(join(dir, 'conf'));
    symlinkSync('/etc/passwd', join(dir, 'conf'));
    const head = commitAll('file to link');
    expect(guard(base, head).status).toBe(1);
  });

  it('turns red on a link a merged side brings in, once, in the side\'s commit', () => {
    const base = commitAll('base');
    git('checkout', '-q', '-b', 'side');
    symlinkSync('/abs/node_modules', join(dir, 'node_modules'));
    const sideCommit = commitAll('side adds a link');
    git('checkout', '-q', 'main');
    writeFileSync(join(dir, 'other.md'), 'y\n');
    commitAll('main moves');
    git('merge', '-q', '--no-ff', '-m', 'merge', 'side');
    const head = git('rev-parse', 'HEAD');
    const r = guard(base, head);
    expect(r.status).toBe(1);
    // Read once, in the side's commit: the merge itself adds nothing against both parents.
    expect(r.err.match(/adds or changes the link/g)).toHaveLength(1);
    expect(r.err).toContain(sideCommit.slice(0, 12));
    expect(r.err).not.toContain(head.slice(0, 12));
  });

  it('turns red on a link only the merge commit itself introduces', () => {
    const base = commitAll('base');
    git('checkout', '-q', '-b', 'side');
    writeFileSync(join(dir, 'side.md'), 's\n');
    commitAll('side moves');
    git('checkout', '-q', 'main');
    writeFileSync(join(dir, 'other.md'), 'y\n');
    commitAll('main moves');
    git('merge', '-q', '--no-ff', '--no-commit', 'side');
    symlinkSync('/abs/node_modules', join(dir, 'node_modules'));
    git('add', '-A');
    git('commit', '-q', '-m', 'merge with a link');
    const head = git('rev-parse', 'HEAD');
    const r = guard(base, head);
    expect(r.status).toBe(1);
    expect(r.err).toContain('"node_modules"');
  });

  it('turns red on a link whose target changes to an absolute one', () => {
    symlinkSync('docs', join(dir, 'link'));
    mkdirSync(join(dir, 'docs'));
    writeFileSync(join(dir, 'docs', 'a.md'), 'a\n');
    const base = commitAll('base with an inside link');
    rmSync(join(dir, 'link'));
    symlinkSync('/abs/elsewhere', join(dir, 'link'));
    const head = commitAll('retarget');
    expect(git('diff-tree', '-r', '--no-commit-id', '--name-status', head)).toMatch(/^M\tlink$/m);
    expect(guard(base, head).status).toBe(1);
  });

  it('turns red on a link that would lead out through another link, in a later commit than that link', () => {
    // `e` alone stays inside while `d` is a directory; once `d` is a link to `.`, it leads out.
    // The rule needs neither commit to see the other: `e` climbs with "..".
    mkdirSync(join(dir, 'd', 'd'), { recursive: true });
    writeFileSync(join(dir, 'd', 'd', 'x'), 'x\n');
    const base = commitAll('base');
    symlinkSync('d/d/../../outside', join(dir, 'e'));
    commitAll('e');
    rmSync(join(dir, 'd'), { recursive: true });
    symlinkSync('.', join(dir, 'd'));
    const head = commitAll('d becomes a link');
    const r = guard(base, head);
    expect(r.status).toBe(1);
    expect(r.err).toContain('"e" with a target that climbs with ".."');
    // `d -> .` itself climbs nowhere and is not reported.
    expect(r.err).not.toContain('"d"');
  });

  it('CONTROL: stays green on links with relative targets without ".."', () => {
    mkdirSync(join(dir, 'docs'));
    writeFileSync(join(dir, 'docs', 'guide.md'), 'g\n');
    const base = commitAll('base');
    mkdirSync(join(dir, 'a'), { recursive: true });
    symlinkSync('docs/guide.md', join(dir, 'guide.md'));
    symlinkSync('./b', join(dir, 'a', 'link'));
    const head = commitAll('a link inside');
    const r = guard(base, head);
    expect(r.status).toBe(0);
    expect(r.out).toContain('symlink-guard: clean — 1 commit(s) read');
  });

  it('CONTROL: stays green on commits without links, and reads only base..head', () => {
    symlinkSync('/abs/old', join(dir, 'old-link'));
    // A link already on the base is not this branch's doing.
    const base = commitAll('base with an old link');
    writeFileSync(join(dir, 'b.md'), 'b\n');
    const head = commitAll('plain change');
    const r = guard(base, head);
    expect(r.status).toBe(0);
    expect(r.out).toContain('1 commit(s) read');
  });

  it('CONTROL: an empty range says it read no commit, rather than a bare clean', () => {
    const head = commitAll('base');
    const r = guard(head, head);
    expect(r.status).toBe(0);
    expect(r.out).toContain('clean — 0 commit(s) read');
  });

  it('fails with exit 2 on a range git cannot read', () => {
    commitAll('base');
    expect(guard('no-such-ref', 'HEAD').status).toBe(2);
  });

  it('still checks when run through a symlinked directory, instead of exiting 0 without a word', () => {
    const base = commitAll('base');
    symlinkSync('/abs/node_modules', join(dir, 'node_modules'));
    const head = commitAll('add a link');
    const linked = mkdtempSync(join(tmpdir(), 'symlink-guard-via-'));
    try {
      symlinkSync(dirname(SCRIPT), join(linked, 'scripts'));
      const r = spawnSync('node', [join(linked, 'scripts', 'symlink-guard.mjs'), 'check', base, head], { cwd: dir, env: CLEAN_ENV, encoding: 'utf8' });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('"node_modules"');
    } finally {
      rmSync(linked, { recursive: true, force: true });
    }
  });
  it('reads a link whose path holds a space, a newline and non-ASCII letters, and shows it escaped', () => {
    const base = commitAll('base');
    mkdirSync(join(dir, 'a b'));
    symlinkSync('/abs/node_modules', join(dir, 'a b', 'n\u00e9\nx\u202Ey'));
    const head = commitAll('odd name');
    const r = guard(base, head);
    expect(r.status).toBe(1);
    expect(r.err).toContain('"a b/n\u00e9\\nx\\u{202e}y"');
    // No raw bidi override reaches the log line.
    expect(r.err).not.toContain('\u202E');
  });

  it('reads an orphan root commit in the range', () => {
    const base = commitAll('base');
    git('checkout', '-q', '--orphan', 'other');
    git('rm', '-q', '-r', '--cached', '.');
    symlinkSync('/abs/node_modules', join(dir, 'node_modules'));
    const head = commitAll('orphan root adds a link');
    const r = guard(base, head);
    expect(r.status).toBe(1);
    expect(r.err).toContain(head.slice(0, 12));
  });

  it('reads the side of an octopus merge that brings a link, once, in that side\'s commit', () => {
    const base = commitAll('base');
    for (const side of ['s1', 's2']) {
      git('checkout', '-q', '-b', side, 'main');
      writeFileSync(join(dir, `${side}.md`), `${side}\n`);
      commitAll(`${side} moves`);
    }
    git('checkout', '-q', '-b', 's3', 'main');
    symlinkSync('/abs/node_modules', join(dir, 'node_modules'));
    const linkCommit = commitAll('s3 adds a link');
    git('checkout', '-q', 'main');
    git('merge', '-q', '--no-ff', '-m', 'octopus', 's1', 's2', 's3');
    const head = git('rev-parse', 'HEAD');
    // The commit and its four parents: main and the three sides.
    expect(git('rev-list', '--parents', '-n', '1', head).split(' ')).toHaveLength(5);
    const r = guard(base, head);
    expect(r.status).toBe(1);
    expect(r.err.match(/adds or changes the link/g)).toHaveLength(1);
    expect(r.err).toContain(linkCommit.slice(0, 12));
    expect(r.err).not.toContain(head.slice(0, 12));
  });

  it('checks when CI runs a copy of the script from another directory, as the workflow does with the base commit\'s copy', () => {
    const base = commitAll('base');
    symlinkSync('/abs/node_modules', join(dir, 'node_modules'));
    const head = commitAll('add a link');
    const temp = mkdtempSync(join(tmpdir(), 'symlink-guard-copy-'));
    try {
      writeFileSync(join(temp, 'symlink-guard.mjs'), readFileSync(SCRIPT));
      const r = spawnSync('node', [join(temp, 'symlink-guard.mjs'), 'check', base, head], { cwd: dir, env: CLEAN_ENV, encoding: 'utf8' });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('"node_modules"');
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('fails with exit 2, not 0, when run as a script it cannot confirm is itself', () => {
    const base = commitAll('base');
    symlinkSync('/abs/node_modules', join(dir, 'node_modules'));
    const head = commitAll('add a link');
    const other = mkdtempSync(join(tmpdir(), 'symlink-guard-other-'));
    try {
      // A file of the same name that loads the guard: argv[1] names the guard, but is not it.
      writeFileSync(join(other, 'symlink-guard.mjs'), `import ${JSON.stringify(pathToFileURL(SCRIPT).href)};\n`);
      const r = spawnSync('node', [join(other, 'symlink-guard.mjs'), 'check', base, head], { cwd: dir, env: CLEAN_ENV, encoding: 'utf8' });
      expect(r.status).toBe(2);
      expect(r.stdout).not.toContain('clean');
      expect(r.stderr).toContain('nothing was read');
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});
