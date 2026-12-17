/**
 * readRange: the reading half of the commit scan, exported so another driver takes its
 * lines from the scan's own git calls instead of reading the history a second time.
 *
 * The extraction must not change a single verdict. The scan from before the extraction
 * is read from git (BEFORE) and run next to the current one over the same histories:
 * stdout, stderr and exit code must be equal byte for byte.
 *
 * Every marker here is assembled at runtime, and invisible characters are written as
 * escapes, so this file adds no line the scan would refuse.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const GUARD = fileURLToPath(new URL('../scripts/added-lines-guard.mjs', import.meta.url));
const REPO = fileURLToPath(new URL('..', import.meta.url));
/** origin/main when readRange was extracted: the scan as it was before. */
const BEFORE = 'c52a1dffdfe2f28d3b71fad7de6ec7c77db4ab70';
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const ID = ['DE', 'F-', 'example-invented-row'].join('');
const RLO = '\u202E';

let old: string;
let oldDir: string;
let dir: string;

function git(...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], {
    cwd: dir, env: GIT_ENV, encoding: 'utf8',
  }).trim();
}

function commit(file: string, content: string | Buffer, message: string): string {
  writeFileSync(join(dir, file), content);
  git('add', '--', file);
  git('commit', '-qm', message);
  return git('rev-parse', 'HEAD');
}

/** Runs scanRange of one guard file in the test repository, as another repository's driver would. */
function scan(file: string, base: string, head: string, opts = '{}') {
  const r = spawnSync('node', ['--input-type=module', '-e',
    `import(${JSON.stringify(file)}).then((m) => { process.exitCode = m.scanRange(${JSON.stringify(base)}, ${JSON.stringify(head)}, ${opts}) ?? 99; })`],
  { cwd: dir, env: GIT_ENV, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** readRange of the current guard, as JSON. */
function read(base: string, head: string): Record<string, unknown> {
  const out = execFileSync('node', ['--input-type=module', '-e',
    `import(${JSON.stringify(GUARD)}).then((m) => { process.stdout.write(JSON.stringify(m.readRange(${JSON.stringify(base)}, ${JSON.stringify(head)}))); })`],
  { cwd: dir, env: GIT_ENV, encoding: 'utf8' });
  return JSON.parse(out) as Record<string, unknown>;
}

const same = (base: string, head = 'HEAD', opts = '{}') => {
  const before = scan(old, base, head, opts);
  expect(scan(GUARD, base, head, opts)).toEqual(before);
  return before;
};

beforeAll(() => {
  oldDir = mkdtempSync(join(tmpdir(), 'alg-before-'));
  old = join(oldDir, 'added-lines-guard.mjs');
  writeFileSync(old, execFileSync('git', ['show', `${BEFORE}:scripts/added-lines-guard.mjs`], { cwd: REPO, encoding: 'utf8' }));
});

afterAll(() => {
  rmSync(oldDir, { recursive: true, force: true });
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'alg-rr-'));
  git('init', '-q');
  commit('README.md', 'base\n', 'base');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('the extraction changes no verdict of the scan', () => {
  it('a clean range, an id added and removed again, and the id check left out', () => {
    const base = git('rev-parse', 'HEAD');
    commit('a.md', 'one\ntwo\n', 'clean');
    expect(same(base).code).toBe(0);
    commit('note.md', `see ${ID}\n`, 'add');
    commit('note.md', 'see the reason\n', 'remove');
    expect(same(base).code).toBe(1);
    expect(same(base, 'HEAD', '{ ids: false }').code).toBe(0);
  });

  it('a raw invisible character in a line and in a file name', () => {
    const base = git('rev-parse', 'HEAD');
    commit('s.ts', `const s = 'a${RLO}b';\n`, 'line');
    commit(`n${RLO}.md`, 'x\n', 'name');
    expect(same(base).code).toBe(1);
  });

  it('a merge that types a line, and a resolution that keeps main\'s line', () => {
    const base = git('rev-parse', 'HEAD');
    git('checkout', '-qb', 'side');
    commit('c.ts', 'side one\nside two\n', 'side');
    git('checkout', '-q', '-');
    const mainTip = commit('c.ts', `main ${ID.toLowerCase()}\n`, 'main');
    git('checkout', '-q', 'side');
    spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'merge', '-q', mainTip], { cwd: dir, env: GIT_ENV });
    writeFileSync(join(dir, 'c.ts'), `main ${ID.toLowerCase()}\nside one\nside two\n`);
    writeFileSync(join(dir, 'typed.md'), `see ${ID}\n`);
    git('add', '--', 'c.ts', 'typed.md');
    git('commit', '-qm', 'resolve');
    expect(same(mainTip).code).toBe(1);
    expect(same(base).code).toBe(1);
  });

  it('an octopus merge, an unresolvable ref and an empty range: no verdict', () => {
    const base = git('rev-parse', 'HEAD');
    for (const b of ['one', 'two']) {
      git('checkout', '-qb', b, base);
      commit(`${b}.md`, `${b}\n`, b);
    }
    git('checkout', '-qb', 'three', base);
    git('merge', '-q', '--no-ff', '-m', 'octopus', 'one', 'two');
    expect(same(base).code).toBe(2);
    expect(same('no-such-ref').code).toBe(2);
    expect(same('HEAD').code).toBe(2);
  });

  it('a UTF-16 file and the pragma', () => {
    const base = git('rev-parse', 'HEAD');
    commit('wide.txt', Buffer.from(`\uFEFFsee ${ID}\n`, 'utf16le'), 'wide');
    commit('t.ts', `const x = '${ID}'; // public-repo-guard:allow: parser input, invented\n`, 'pragma');
    expect(same(base).code).toBe(1);
  });
});

describe('readRange', () => {
  it('returns the commits, the added lines and the added paths', () => {
    const base = git('rev-parse', 'HEAD');
    const c = commit('a.md', 'one\ntwo\n', 'add');
    expect(read(base, 'HEAD')).toEqual({
      commits: [c],
      added: [{ commit: c, path: 'a.md', line: 1, text: 'one' }, { commit: c, path: 'a.md', line: 2, text: 'two' }],
      pathsAdded: [{ commit: c, path: 'a.md' }],
    });
  });

  it('names an octopus merge instead of returning lines', () => {
    const base = git('rev-parse', 'HEAD');
    for (const b of ['one', 'two']) {
      git('checkout', '-qb', b, base);
      commit(`${b}.md`, `${b}\n`, b);
    }
    git('checkout', '-qb', 'three', base);
    git('merge', '-q', '--no-ff', '-m', 'octopus', 'one', 'two');
    expect(read(base, 'HEAD')).toEqual({ octopus: git('rev-parse', 'HEAD') });
  });

  it('gives git\'s reason for a range it cannot read, never an empty range', () => {
    const r = read('no-such-ref', 'HEAD');
    expect(Object.keys(r)).toEqual(['unreadable']);
    expect(String(r.unreadable)).toContain('no-such-ref');
  });
});
