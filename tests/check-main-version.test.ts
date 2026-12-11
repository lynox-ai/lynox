/**
 * `scripts/check-main-version.sh`: the version fields at a ref against the newest release tag.
 * Each case builds its own repository with both package files and the tags it needs.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts/check-main-version.sh');

let root: string;
let counter = 0;

const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
};

function newRepo(): string {
  const dir = join(root, `repo-${counter++}`);
  mkdirSync(join(dir, 'packages', 'web-ui'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'check@example.invalid');
  git(dir, 'config', 'user.name', 'check');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'tag.gpgsign', 'false');
  return dir;
}

function commit(dir: string, rootVersion: string | null, webUiVersion: string | null = rootVersion): void {
  const pkg = (version: string | null): string => JSON.stringify(version === null ? { name: 'x' } : { name: 'x', version }) + '\n';
  writeFileSync(join(dir, 'package.json'), pkg(rootVersion));
  writeFileSync(join(dir, 'packages', 'web-ui', 'package.json'), pkg(webUiVersion));
  writeFileSync(join(dir, 'log.txt'), `${counter++}\n`, { flag: 'a' });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'c');
}

function check(dir: string, ...args: string[]): { status: number | null; out: string; err: string } {
  const r = spawnSync('bash', [SCRIPT, ...args], { cwd: dir, encoding: 'utf8' });
  return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'check-main-version-')); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

describe('scripts/check-main-version.sh', () => {
  it('passes when both fields equal the newest release tag, tagged on a branch main does not reach', () => {
    const dir = newRepo();
    commit(dir, '2.20.0');
    git(dir, 'checkout', '-q', '-b', 'release/2.21.0');
    commit(dir, '2.21.0');
    git(dir, 'tag', 'v2.21.0');
    git(dir, 'checkout', '-q', 'main');
    commit(dir, '2.21.0');
    const r = check(dir, 'main');
    expect(r.status).toBe(0);
    expect(r.out).toBe('check-main-version: main matches v2.21.0');
  });

  it('fails when main is one minor behind the tag, naming each field (the case the release cut left behind)', () => {
    const dir = newRepo();
    commit(dir, '2.20.0');
    git(dir, 'checkout', '-q', '-b', 'release/2.21.0');
    commit(dir, '2.21.0');
    git(dir, 'tag', 'v2.21.0');
    git(dir, 'checkout', '-q', 'main');
    const r = check(dir, 'main');
    expect(r.status).toBe(1);
    expect(r.out.split('\n')).toEqual([
      'check-main-version: package.json at main says 2.20.0, the newest release tag is v2.21.0',
      'check-main-version: packages/web-ui/package.json at main says 2.20.0, the newest release tag is v2.21.0',
    ]);
  });

  it('fails when only the web-ui field lags, and names only that one', () => {
    const dir = newRepo();
    commit(dir, '2.21.0', '2.20.0');
    git(dir, 'tag', 'v2.21.0');
    const r = check(dir);
    expect(r.status).toBe(1);
    expect(r.out).toBe('check-main-version: packages/web-ui/package.json at HEAD says 2.20.0, the newest release tag is v2.21.0');
  });

  it('takes the newest tag by version, not by name, and skips pre-release tags and tags without three parts', () => {
    const dir = newRepo();
    commit(dir, '2.10.0');
    // By name, v1.0.0 comes first and v2.9.0 last; by version, v2.10.0 is the newest release.
    git(dir, 'tag', 'v1.0.0');
    git(dir, 'tag', 'v2.10.0');
    git(dir, 'tag', 'v2.9.0');
    git(dir, 'tag', 'v2.11.0-rc.1');
    git(dir, 'tag', 'v2.12');
    const r = check(dir);
    expect(r.status).toBe(0);
    expect(r.out).toBe('check-main-version: HEAD matches v2.10.0');
  });

  it('defaults to HEAD when no ref is given', () => {
    const dir = newRepo();
    commit(dir, '1.0.0');
    git(dir, 'tag', 'v1.0.0');
    commit(dir, '0.9.0');
    expect(check(dir).status).toBe(1);
    expect(check(dir, 'HEAD~1').status).toBe(0);
  });

  it('no release tag: exit 2, not a pass', () => {
    const dir = newRepo();
    commit(dir, '1.0.0');
    git(dir, 'tag', 'v1.0.0-rc.1');
    const r = check(dir);
    expect(r.status).toBe(2);
    expect(r.err).toMatch(/no release tag/);
  });

  it('a package file without a version: exit 2, not a pass', () => {
    const dir = newRepo();
    commit(dir, null, '1.0.0');
    git(dir, 'tag', 'v1.0.0');
    const r = check(dir);
    expect(r.status).toBe(2);
    expect(r.err).toMatch(/package\.json at HEAD has no readable version/);
  });

  it('a version that is not a plain string (a number, or with a line break): exit 2, not a pass', () => {
    const dir = newRepo();
    writeFileSync(join(dir, 'packages', 'web-ui', 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }) + '\n');
    for (const version of [1, '1.0.0\n']) {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version }) + '\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'c');
      git(dir, 'tag', '-f', 'v1.0.0');
      const r = check(dir);
      expect([version, r.status]).toEqual([version, 2]);
      expect(r.err).toMatch(/^check-main-version: package\.json at HEAD has no readable version$/);
    }
  });

  it('a ref that does not exist: exit 2 naming it, not a pass', () => {
    const dir = newRepo();
    commit(dir, '1.0.0');
    git(dir, 'tag', 'v1.0.0');
    const r = check(dir, 'no-such-ref');
    expect(r.status).toBe(2);
    expect(r.err).toMatch(/package\.json is not readable at no-such-ref/);
  });

  it('a ref that reads as an option is refused before git sees it, and writes nothing', () => {
    const dir = newRepo();
    commit(dir, '1.0.0');
    git(dir, 'tag', 'v1.0.0');
    const out = join(dir, 'written');
    for (const ref of ['--help', `--output=${out}`, '-x']) {
      const r = check(dir, ref);
      expect([ref, r.status]).toEqual([ref, 2]);
      expect(r.err).toMatch(/not a ref/);
    }
    expect(spawnSync('ls', [dir], { encoding: 'utf8' }).stdout).not.toMatch(/written/);
  });

  it('without git on the PATH: exit 2 saying git is needed, not "not inside a git repository"', () => {
    const dir = newRepo();
    commit(dir, '1.0.0');
    git(dir, 'tag', 'v1.0.0');
    const bash = spawnSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim();
    const emptyBin = join(root, `bin-${counter++}`);
    mkdirSync(emptyBin);
    const r = spawnSync(bash, [SCRIPT], { cwd: dir, encoding: 'utf8', env: { PATH: emptyBin } });
    expect(r.status).toBe(2);
    expect(r.stderr.trim()).toBe('check-main-version: git is needed');
  });

  it('outside a git repository: exit 2 saying so, not "no release tag"', () => {
    const dir = join(root, `plain-${counter++}`);
    mkdirSync(dir);
    const r = spawnSync('bash', [SCRIPT], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CEILING_DIRECTORIES: root } });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/not inside a git repository/);
  });
});
