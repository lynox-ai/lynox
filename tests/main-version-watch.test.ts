/**
 * `scripts/main-version-watch.sh`: reports main's version gap only after the grace period.
 * Each case builds its own repository; `gh` is a stub on the PATH that answers
 * `gh release view <tag> --json publishedAt --jq .publishedAt` from a file, and logs its calls.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts/main-version-watch.sh');

let root: string;
let counter = 0;

const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
};

/** A repository whose main carries `mainVersion` and whose newest release tag is `tag`. */
function repo(mainVersion: string, tag: string): string {
  const dir = join(root, `repo-${counter++}`);
  mkdirSync(join(dir, 'packages', 'web-ui'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'watch@example.invalid');
  git(dir, 'config', 'user.name', 'watch');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'tag.gpgsign', 'false');
  const write = (v: string): void => {
    for (const f of ['package.json', join('packages', 'web-ui', 'package.json')]) {
      writeFileSync(join(dir, f), JSON.stringify({ name: 'x', version: v }) + '\n');
    }
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '--allow-empty', '-m', v);
  };
  write(mainVersion);
  git(dir, 'checkout', '-q', '-b', 'release');
  write(tag.slice(1));
  git(dir, 'tag', tag);
  git(dir, 'checkout', '-q', 'main');
  return dir;
}

/** A stub gh: prints `published` for `release view`, or fails when it is null. */
function stubGh(published: string | null): { bin: string; log: string } {
  const bin = join(root, `bin-${counter++}`);
  mkdirSync(bin);
  const log = join(bin, 'calls.log');
  const answer = join(bin, 'answer');
  if (published !== null) writeFileSync(answer, published);
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> '${log}'
[ -f '${answer}' ] || exit 1
cat '${answer}'; echo
`);
  chmodSync(join(bin, 'gh'), 0o755);
  return { bin, log };
}

function watch(dir: string, gh: { bin: string }, env: Record<string, string> = {}, ...args: string[]) {
  const r = spawnSync('bash', [SCRIPT, ...(args.length ? args : ['HEAD'])], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${gh.bin}:${process.env['PATH'] ?? ''}`, ...env },
  });
  const lines = r.stdout.trim().split('\n');
  return { status: r.status, last: lines[lines.length - 1] ?? '', out: r.stdout, err: r.stderr.trim() };
}

beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'main-version-watch-')); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

describe('scripts/main-version-watch.sh', () => {
  it('main matches the newest release: exit 0, and gh is never asked', () => {
    const dir = repo('2.21.0', 'v2.21.0');
    const gh = stubGh('2026-12-10T10:00:00Z');
    const r = watch(dir, gh);
    expect(r.status).toBe(0);
    expect(r.last).toBe('main-version-watch: HEAD matches the newest release');
    expect(existsSync(gh.log)).toBe(false);
  });

  it('main behind a release published 23 h 59 min ago: exit 0, within the grace period', () => {
    const dir = repo('2.20.0', 'v2.21.0');
    const gh = stubGh('2026-12-10T10:00:00Z');
    const r = watch(dir, gh, { MAIN_VERSION_NOW: '2026-12-11T09:59:00Z' });
    expect(r.status).toBe(0);
    expect(r.last).toBe('main-version-watch: HEAD is behind v2.21.0, published 23 h ago; within the 24 h grace period');
    expect(readFileSync(gh.log, 'utf8')).toBe('release view v2.21.0 --json publishedAt --jq .publishedAt\n');
  });

  it('main behind a release published exactly 24 h ago: exit 1, naming the release and its age', () => {
    const dir = repo('2.20.0', 'v2.21.0');
    const gh = stubGh('2026-12-10T10:00:00Z');
    const r = watch(dir, gh, { MAIN_VERSION_NOW: '2026-12-11T10:00:00Z' });
    expect(r.status).toBe(1);
    expect(r.last).toBe('main-version-watch: HEAD has been behind v2.21.0 for 24 h (published 2026-12-10T10:00:00Z); the bump has not reached main');
  });

  it('a shorter grace period from the environment is honoured', () => {
    const dir = repo('2.20.0', 'v2.21.0');
    const gh = stubGh('2026-12-10T10:00:00Z');
    expect(watch(dir, gh, { MAIN_VERSION_NOW: '2026-12-10T12:00:00Z', MAIN_VERSION_GRACE_HOURS: '2' }).status).toBe(1);
    expect(watch(dir, gh, { MAIN_VERSION_NOW: '2026-12-10T11:59:59Z', MAIN_VERSION_GRACE_HOURS: '2' }).status).toBe(0);
  });

  it('a grace period that is not a whole number: exit 2, before anything runs', () => {
    const dir = repo('2.20.0', 'v2.21.0');
    const gh = stubGh('2026-12-10T10:00:00Z');
    for (const grace of ['', '24h', '-1', '1.5']) {
      const r = watch(dir, gh, { MAIN_VERSION_GRACE_HOURS: grace, MAIN_VERSION_NOW: '2027-01-01T00:00:00Z' });
      expect([grace, r.status]).toEqual([grace, grace === '' ? 1 : 2]);
    }
    expect(watch(dir, gh, { MAIN_VERSION_GRACE_HOURS: '24h' }).err).toMatch(/whole number of hours/);
  });

  it('the publish time cannot be read: exit 2, not a pass', () => {
    const dir = repo('2.20.0', 'v2.21.0');
    const r = watch(dir, stubGh(null));
    expect(r.status).toBe(2);
    expect(r.err).toBe('main-version-watch: could not read when v2.21.0 was published');
    const r2 = watch(dir, stubGh(''));
    expect(r2.status).toBe(2);
    const r3 = watch(dir, stubGh('yesterday-ish'));
    expect(r3.status).toBe(2);
    expect(r3.err).toMatch(/is not a time/);
  });

  it('a release published in the future: exit 2, not a pass', () => {
    const dir = repo('2.20.0', 'v2.21.0');
    const r = watch(dir, stubGh('2026-12-12T10:00:00Z'), { MAIN_VERSION_NOW: '2026-12-11T10:00:00Z' });
    expect(r.status).toBe(2);
    expect(r.err).toMatch(/published in the future/);
  });

  it('an unreadable MAIN_VERSION_NOW: exit 2', () => {
    const dir = repo('2.20.0', 'v2.21.0');
    const r = watch(dir, stubGh('2026-12-10T10:00:00Z'), { MAIN_VERSION_NOW: 'soon' });
    expect(r.status).toBe(2);
    expect(r.err).toMatch(/MAIN_VERSION_NOW 'soon' is not a time/);
  });

  it('the check cannot run (no release tag): exit 2, and gh is never asked', () => {
    const dir = repo('2.20.0', 'v2.21.0-rc.1');
    const gh = stubGh('2026-12-10T10:00:00Z');
    const r = watch(dir, gh);
    expect(r.status).toBe(2);
    expect(r.err).toMatch(/the check could not run \(exit 2\)/);
    expect(existsSync(gh.log)).toBe(false);
  });

  it('defaults to origin/main when no ref is given', () => {
    const dir = repo('2.21.0', 'v2.21.0');
    const r = spawnSync('bash', [SCRIPT], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${stubGh(null).bin}:${process.env['PATH'] ?? ''}` } });
    expect(r.status).toBe(2);
    expect(r.stdout).toMatch(/is not readable at origin\/main/);
  });
});

describe('.github/workflows/main-version-watch.yml', () => {
  type Step = { run?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string> };
  type Job = { steps?: Step[]; needs?: string[] };
  const doc = parse(readFileSync(join(ROOT, '.github/workflows/main-version-watch.yml'), 'utf8')) as {
    on: Record<string, unknown>;
    permissions: Record<string, string>;
    jobs: Record<string, Job>;
  };
  const steps = doc.jobs['watch']?.steps ?? [];
  const run = steps.find((s) => s.run !== undefined)?.run ?? '';

  it('runs daily and on demand, never on a pull request or push', () => {
    expect(Object.keys(doc.on).sort()).toEqual(['schedule', 'workflow_dispatch']);
  });

  it('checks out the tags, which the watch needs to find the newest release', () => {
    const checkout = steps.find((s) => (s.uses ?? '').startsWith('actions/checkout@'));
    expect(checkout?.with).toEqual({ 'fetch-depth': 0, 'fetch-tags': true });
  });

  it('a watch that could not decide fails the job instead of touching the issue', () => {
    const fail = run.indexOf('exit 1\n');
    expect(run).toMatch(/if \[ "\$\{RC\}" -ne 0 \] && \[ "\$\{RC\}" -ne 1 \]; then\n\s+echo "::error::[^"]*"\n\s+exit 1\n/);
    expect(fail).toBeGreaterThan(-1);
    expect(fail).toBeLessThan(run.indexOf('gh issue'));
  });

  it('opens or updates the issue only on exit 1, and closes it otherwise', () => {
    expect(run).toMatch(/if \[ "\$\{RC\}" -eq 1 \]; then[\s\S]*gh issue create[\s\S]*elif \[ -n "\$\{EXISTING\}" \]; then\n\s+gh issue close/);
  });
});
