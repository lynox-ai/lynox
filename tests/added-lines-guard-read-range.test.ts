/**
 * readRange: the reading half of the commit scan, exported so another driver takes its
 * lines from the scan's own git calls instead of reading the history a second time.
 *
 * That the extraction changed no verdict of scanRange was shown once, outside this suite,
 * by running the guard from before the extraction next to this one over the same
 * histories (the PR names the run). It is not kept here: it needs that old commit in the
 * checkout, and it would fail on every later, intended change of the scan's output.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const GUARD = fileURLToPath(new URL('../scripts/added-lines-guard.mjs', import.meta.url));
const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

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

/** readRange of the current guard, as JSON. */
function read(base: string, head: string): Record<string, unknown> {
  const out = execFileSync('node', ['--input-type=module', '-e',
    `import(${JSON.stringify(GUARD)}).then((m) => { process.stdout.write(JSON.stringify(m.readRange(${JSON.stringify(base)}, ${JSON.stringify(head)}))); })`],
  { cwd: dir, env: GIT_ENV, encoding: 'utf8' });
  return JSON.parse(out) as Record<string, unknown>;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'alg-rr-'));
  git('init', '-q');
  commit('README.md', 'base\n', 'base');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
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
