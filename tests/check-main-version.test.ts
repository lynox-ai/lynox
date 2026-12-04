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

  it('takes the newest tag by version, not by name or date, and skips pre-release and malformed tags', () => {
    const dir = newRepo();
    commit(dir, '2.10.0');
    git(dir, 'tag', 'v2.10.0');
    git(dir, 'tag', 'v2.9.0');
    git(dir, 'tag', 'v2.11.0-rc.1');
    git(dir, 'tag', 'v02.12.0');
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

  it('a package file without a version, or a missing one: exit 2, not a pass', () => {
    const dir = newRepo();
    commit(dir, null, '1.0.0');
    git(dir, 'tag', 'v1.0.0');
    const r = check(dir);
    expect(r.status).toBe(2);
    expect(r.err).toMatch(/package\.json at HEAD has no readable version/);
    const r2 = check(dir, 'no-such-ref');
    expect(r2.status).toBe(2);
    expect(r2.err).toMatch(/not readable at no-such-ref/);
  });
});
