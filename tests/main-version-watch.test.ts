/**
 * `scripts/main-version-watch.sh` and the job in `.github/workflows/main-version-watch.yml`.
 *
 * The script reports main's version gap only once the earliest-published release main is
 * missing is older than the grace period. Each case builds its own repository; `gh` is a stub on the PATH that
 * answers `gh release view <tag> --json publishedAt --jq .publishedAt` per tag and logs its
 * calls. The workflow's `run:` block is executed for real against a stub watch and a stub gh,
 * so what is pinned is what the job does, including the text of the public issue.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

/** A repository whose main carries `mainVersion` (web-ui: `webUiVersion`) and the given release tags. */
function repo(mainVersion: string, tags: readonly string[], webUiVersion = mainVersion): string {
  const dir = join(root, `repo-${counter++}`);
  mkdirSync(join(dir, 'packages', 'web-ui'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'watch@example.invalid');
  git(dir, 'config', 'user.name', 'watch');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'tag.gpgsign', 'false');
  const write = (rootV: string, webV: string): void => {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: rootV }) + '\n');
    writeFileSync(join(dir, 'packages', 'web-ui', 'package.json'), JSON.stringify({ name: 'x', version: webV }) + '\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '--allow-empty', '-m', rootV);
  };
  write(mainVersion, webUiVersion);
  git(dir, 'checkout', '-q', '-b', 'release');
  for (const t of tags) {
    write(t.replace(/^v/, ''), t.replace(/^v/, ''));
    git(dir, 'tag', t);
  }
  git(dir, 'checkout', '-q', 'main');
  return dir;
}

/** A stub gh: `release view <tag>` prints `published[tag]`, or fails when the tag has no entry. */
function stubGh(published: Record<string, string>): { bin: string; log: string } {
  const bin = join(root, `bin-${counter++}`);
  mkdirSync(join(bin, 'answers'), { recursive: true });
  const log = join(bin, 'calls.log');
  for (const [tag, at] of Object.entries(published)) writeFileSync(join(bin, 'answers', tag), at);
  writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> '${log}'
[ "$1 $2" = "release view" ] && [ -f '${bin}/answers/'"$3" ] || exit 1
cat '${bin}/answers/'"$3"; echo
`);
  chmodSync(join(bin, 'gh'), 0o755);
  return { bin, log };
}

function watchWith(script: string, dir: string, gh: { bin: string }, env: Record<string, string>, args: string[]) {
  const r = spawnSync('bash', [script, ...args], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${gh.bin}:${process.env['PATH'] ?? ''}`, ...env },
  });
  const lines = r.stdout.trim().split('\n');
  return { status: r.status, last: lines[lines.length - 1] ?? '', out: r.stdout, err: r.stderr.trim() };
}
const watch = (dir: string, gh: { bin: string }, env: Record<string, string> = {}) => watchWith(SCRIPT, dir, gh, env, ['HEAD']);
const calls = (gh: { log: string }): string[] => (existsSync(gh.log) ? readFileSync(gh.log, 'utf8').trim().split('\n') : []);

beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'main-version-watch-')); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

describe('scripts/main-version-watch.sh', () => {
  it('main matches the newest release: exit 0, and gh is never asked', () => {
    const gh = stubGh({ 'v2.21.0': '2026-12-10T10:00:00Z' });
    const r = watch(repo('2.21.0', ['v2.21.0']), gh);
    expect(r.status).toBe(0);
    expect(r.last).toBe('main-version-watch: HEAD matches the newest release');
    expect(calls(gh)).toEqual([]);
  });

  it('main behind a release published 23 h 59 min ago: exit 0, within the grace period', () => {
    const gh = stubGh({ 'v2.21.0': '2026-12-10T10:00:00Z' });
    const r = watch(repo('2.20.0', ['v2.21.0']), gh, { MAIN_VERSION_NOW: '2026-12-11T09:59:00Z' });
    expect(r.status).toBe(0);
    expect(r.last).toBe('main-version-watch: HEAD does not match v2.21.0 yet (newest v2.21.0), published 23 h ago; within the 24 h grace period');
    expect(calls(gh)).toEqual(['release view v2.21.0 --json publishedAt --jq .publishedAt']);
  });

  it('main behind a release published exactly 24 h ago: exit 1, naming the release and its age', () => {
    const gh = stubGh({ 'v2.21.0': '2026-12-10T10:00:00Z' });
    const r = watch(repo('2.20.0', ['v2.21.0']), gh, { MAIN_VERSION_NOW: '2026-12-11T10:00:00Z' });
    expect(r.status).toBe(1);
    expect(r.last).toBe('main-version-watch: HEAD has not matched v2.21.0 for 24 h (published 2026-12-10T10:00:00Z, newest v2.21.0); the bump has not reached main');
  });

  it('counts from the earliest missing release, so a fresh release does not reset an overdue gap', () => {
    const gh = stubGh({ 'v2.20.0': '2026-12-07T10:00:00Z', 'v2.21.0': '2026-12-10T09:00:00Z' });
    const r = watch(repo('2.19.0', ['v2.19.0', 'v2.20.0', 'v2.21.0']), gh, { MAIN_VERSION_NOW: '2026-12-10T10:00:00Z' });
    expect(r.status).toBe(1);
    expect(r.last).toBe('main-version-watch: HEAD has not matched v2.20.0 for 72 h (published 2026-12-07T10:00:00Z, newest v2.21.0); the bump has not reached main');
    expect(calls(gh)).toEqual([
      'release view v2.20.0 --json publishedAt --jq .publishedAt',
      'release view v2.21.0 --json publishedAt --jq .publishedAt',
    ]);
  });

  it('a backported patch published after the newer release does not reset the clock', () => {
    // main 2.20.0; v2.21.0 is three days old; v2.20.1 (lower version) was published an hour ago.
    const gh = stubGh({ 'v2.20.1': '2026-12-10T09:00:00Z', 'v2.21.0': '2026-12-07T10:00:00Z' });
    const r = watch(repo('2.20.0', ['v2.20.0', 'v2.21.0', 'v2.20.1']), gh, { MAIN_VERSION_NOW: '2026-12-10T10:00:00Z' });
    expect(r.status).toBe(1);
    expect(r.last).toBe('main-version-watch: HEAD has not matched v2.21.0 for 72 h (published 2026-12-07T10:00:00Z, newest v2.21.0); the bump has not reached main');
  });

  it('a release main already carries is not counted, even when it is the oldest', () => {
    const gh = stubGh({ 'v2.20.0': '2026-11-01T10:00:00Z', 'v2.21.0': '2026-12-10T09:00:00Z' });
    const r = watch(repo('2.20.0', ['v2.20.0', 'v2.21.0']), gh, { MAIN_VERSION_NOW: '2026-12-10T10:00:00Z' });
    expect(r.status).toBe(0);
    expect(calls(gh)).toEqual(['release view v2.21.0 --json publishedAt --jq .publishedAt']);
  });

  it('a lagging web-ui field counts from the releases above it', () => {
    const gh = stubGh({ 'v2.20.0': '2026-12-07T10:00:00Z', 'v2.21.0': '2026-12-10T09:00:00Z' });
    const r = watch(repo('2.21.0', ['v2.20.0', 'v2.21.0'], '2.19.0'), gh, { MAIN_VERSION_NOW: '2026-12-10T10:00:00Z' });
    expect(r.status).toBe(1);
    expect(r.last).toMatch(/^main-version-watch: HEAD has not matched v2\.20\.0 for 72 h /);
  });

  it('two fields behind by different amounts: the lower one sets the clock', () => {
    const gh = stubGh({ 'v2.20.0': '2026-12-07T10:00:00Z', 'v2.21.0': '2026-12-10T09:00:00Z' });
    const r = watch(repo('2.20.0', ['v2.19.0', 'v2.20.0', 'v2.21.0'], '2.19.0'), gh, { MAIN_VERSION_NOW: '2026-12-10T10:00:00Z' });
    expect(r.status).toBe(1);
    expect(r.last).toMatch(/^main-version-watch: HEAD has not matched v2\.20\.0 for 72 h /);
    expect(calls(gh)).toEqual([
      'release view v2.20.0 --json publishedAt --jq .publishedAt',
      'release view v2.21.0 --json publishedAt --jq .publishedAt',
    ]);
  });

  it('main ahead of every release (bumped before the tag): counts from the newest release, quiet within the grace period', () => {
    const gh = stubGh({ 'v2.21.0': '2026-12-10T09:00:00Z' });
    const r = watch(repo('2.22.0', ['v2.21.0']), gh, { MAIN_VERSION_NOW: '2026-12-10T10:00:00Z' });
    expect(r.status).toBe(0);
    expect(r.last).toBe('main-version-watch: HEAD does not match v2.21.0 yet (newest v2.21.0), published 1 h ago; within the 24 h grace period');
  });

  it('main ahead of every release past the grace period: exit 1 with the same defined line, never a silent pass', () => {
    const gh = stubGh({ 'v2.21.0': '2026-12-08T10:00:00Z' });
    const r = watch(repo('2.22.0', ['v2.21.0']), gh, { MAIN_VERSION_NOW: '2026-12-10T10:00:00Z' });
    expect(r.status).toBe(1);
    expect(r.last).toBe('main-version-watch: HEAD has not matched v2.21.0 for 48 h (published 2026-12-08T10:00:00Z, newest v2.21.0); main is ahead of the newest release');
  });

  it('a shorter grace period from the environment is honoured', () => {
    const dir = repo('2.20.0', ['v2.21.0']);
    const gh = stubGh({ 'v2.21.0': '2026-12-10T10:00:00Z' });
    expect(watch(dir, gh, { MAIN_VERSION_NOW: '2026-12-10T12:00:00Z', MAIN_VERSION_GRACE_HOURS: '2' }).status).toBe(1);
    expect(watch(dir, gh, { MAIN_VERSION_NOW: '2026-12-10T11:59:59Z', MAIN_VERSION_GRACE_HOURS: '2' }).status).toBe(0);
  });

  it('a grace period that is not a whole number: exit 2, and neither gh nor the check runs', () => {
    const dir = repo('2.20.0', ['v2.21.0']);
    for (const grace of ['24h', '-1', '1.5', ' 24']) {
      const gh = stubGh({ 'v2.21.0': '2026-12-10T10:00:00Z' });
      const r = watch(dir, gh, { MAIN_VERSION_GRACE_HOURS: grace });
      expect([grace, r.status, r.out, calls(gh)]).toEqual([grace, 2, '', []]);
      expect(r.err).toBe(`main-version-watch: MAIN_VERSION_GRACE_HOURS must be a whole number of hours, got '${grace}'`);
    }
  });

  it('an empty grace period means the default of 24 h', () => {
    const gh = stubGh({ 'v2.21.0': '2026-12-10T10:00:00Z' });
    const dir = repo('2.20.0', ['v2.21.0']);
    expect(watch(dir, gh, { MAIN_VERSION_GRACE_HOURS: '', MAIN_VERSION_NOW: '2026-12-11T09:00:00Z' }).status).toBe(0);
    expect(watch(dir, gh, { MAIN_VERSION_GRACE_HOURS: '', MAIN_VERSION_NOW: '2026-12-11T10:00:00Z' }).status).toBe(1);
  });

  it('the publish time cannot be read, is empty, or is not a time: exit 2, not a pass', () => {
    const dir = repo('2.20.0', ['v2.21.0']);
    const r = watch(dir, stubGh({}));
    expect(r.status).toBe(2);
    expect(r.err).toBe('main-version-watch: could not read when v2.21.0 was published');
    expect(watch(dir, stubGh({ 'v2.21.0': '' })).status).toBe(2);
    const r3 = watch(dir, stubGh({ 'v2.21.0': 'yesterday-ish' }));
    expect(r3.status).toBe(2);
    expect(r3.err).toBe("main-version-watch: 'yesterday-ish' is not a time");
  });

  it('a missing release beyond the first with no GitHub release: exit 2, not a pass', () => {
    const gh = stubGh({ 'v2.20.0': '2026-12-07T10:00:00Z', 'v2.22.0': '2026-12-09T10:00:00Z' });
    const r = watch(repo('2.19.0', ['v2.20.0', 'v2.21.0', 'v2.22.0']), gh, { MAIN_VERSION_NOW: '2026-12-10T10:00:00Z' });
    expect(r.status).toBe(2);
    expect(r.err).toBe('main-version-watch: could not read when v2.21.0 was published');
  });

  it('a release published in the future: exit 2, not a pass', () => {
    const r = watch(repo('2.20.0', ['v2.21.0']), stubGh({ 'v2.21.0': '2026-12-12T10:00:00Z' }), { MAIN_VERSION_NOW: '2026-12-11T10:00:00Z' });
    expect(r.status).toBe(2);
    expect(r.err).toBe('main-version-watch: v2.21.0 was published in the future (2026-12-12T10:00:00Z)');
  });

  it('an unreadable MAIN_VERSION_NOW: exit 2', () => {
    const r = watch(repo('2.20.0', ['v2.21.0']), stubGh({ 'v2.21.0': '2026-12-10T10:00:00Z' }), { MAIN_VERSION_NOW: 'soon' });
    expect(r.status).toBe(2);
    expect(r.err).toBe("main-version-watch: MAIN_VERSION_NOW 'soon' is not a time");
  });

  it('the check cannot run (no release tag): exit 2, and gh is never asked', () => {
    const gh = stubGh({});
    const r = watch(repo('2.20.0', ['v2.21.0-rc.1']), gh);
    expect(r.status).toBe(2);
    expect(r.err).toBe('main-version-watch: the check could not run (exit 2)');
    expect(calls(gh)).toEqual([]);
  });

  it('check output it cannot read (no tag, or two different tags): exit 2, and gh is never asked', () => {
    const outputs = [
      'something changed in the wording',
      'check-main-version: package.json at HEAD says 2.20.0, the newest release tag is v2.21.0\n' +
        'check-main-version: packages/web-ui/package.json at HEAD says 2.20.0, the newest release tag is v2.22.0',
    ];
    for (const text of outputs) {
      const bin = join(root, `fake-${counter++}`);
      mkdirSync(bin);
      copyFileSync(SCRIPT, join(bin, 'main-version-watch.sh'));
      writeFileSync(join(bin, 'out.txt'), text + '\n');
      writeFileSync(join(bin, 'check-main-version.sh'), `cat '${join(bin, 'out.txt')}'\nexit 1\n`);
      const gh = stubGh({ 'v2.21.0': '2026-12-10T10:00:00Z' });
      const r = watchWith(join(bin, 'main-version-watch.sh'), repo('2.20.0', ['v2.21.0']), gh, {}, ['HEAD']);
      expect(r.status).toBe(2);
      expect(r.err).toBe("main-version-watch: could not read the newest release tag from the check's output");
      expect(calls(gh)).toEqual([]);
    }
  });

  it('defaults to origin/main when no ref is given', () => {
    const r = watchWith(SCRIPT, repo('2.21.0', ['v2.21.0']), stubGh({}), {}, []);
    expect(r.status).toBe(2);
    expect(r.out).toMatch(/is not readable at origin\/main/);
  });
});

describe('.github/workflows/main-version-watch.yml', () => {
  type Step = { run?: string; uses?: string; with?: Record<string, unknown>; env?: Record<string, string> };
  const doc = parse(readFileSync(join(ROOT, '.github/workflows/main-version-watch.yml'), 'utf8')) as {
    on: Record<string, unknown>;
    jobs: Record<string, { steps?: Step[] }>;
  };
  const steps = doc.jobs['watch']?.steps ?? [];
  const step = steps.find((s) => s.run !== undefined);
  const RUN = step?.run ?? '';

  it('runs daily and on demand, never on a pull request or push', () => {
    expect(Object.keys(doc.on).sort()).toEqual(['schedule', 'workflow_dispatch']);
  });

  it('checks out the full history (tags and origin/main) without keeping the token', () => {
    const checkout = steps.find((s) => (s.uses ?? '').startsWith('actions/checkout@'));
    expect(checkout?.with).toEqual({ 'fetch-depth': 0, 'persist-credentials': false });
  });

  it('the step reads only the token and the run link from outside, through env', () => {
    expect(RUN).not.toContain('${{');
    expect(Object.keys(step?.env ?? {}).sort()).toEqual(['GH_TOKEN', 'RUN_URL']);
  });

  /** Runs the real `run:` block with a stub watch (fixed output and exit) and a stub gh. */
  function job(watchExit: number, existing: string) {
    const dir = join(root, `job-${counter++}`);
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    mkdirSync(join(dir, 'bin'));
    mkdirSync(join(dir, 'tmp'));
    const watchOut = 'main-version-watch: origin/main has not matched v2.21.0 for 30 h (published 2026-12-10T10:00:00Z, newest v2.21.0); the bump has not reached main';
    writeFileSync(join(dir, 'scripts', 'main-version-watch.sh'), `[ "$1" = origin/main ] || { echo "wrong ref $1"; exit 3; }\necho '${watchOut}'\nexit ${watchExit}\n`);
    writeFileSync(join(dir, 'bin', 'gh'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> '${dir}/gh.log'
case "$1 $2" in
  "issue list") printf '%s\\n' '${existing}' ;;
  "issue create"|"issue edit") while [ $# -gt 0 ]; do [ "$1" = --body-file ] && cp "$2" '${dir}/body.md'; shift; done ;;
esac
exit 0
`);
    chmodSync(join(dir, 'bin', 'gh'), 0o755);
    // The block writes its scratch files to /tmp; each run gets its own directory instead.
    const script = RUN.replaceAll('/tmp/', `${dir}/tmp/`);
    const r = spawnSync('bash', ['-c', script], {
      cwd: dir,
      encoding: 'utf8',
      env: { PATH: `${join(dir, 'bin')}:${process.env['PATH'] ?? ''}`, GH_TOKEN: 'x', RUN_URL: 'https://example.invalid/run/1' },
    });
    const log = existsSync(join(dir, 'gh.log')) ? readFileSync(join(dir, 'gh.log'), 'utf8').trim().split('\n') : [];
    const body = existsSync(join(dir, 'body.md')) ? readFileSync(join(dir, 'body.md'), 'utf8') : null;
    return { status: r.status, log: log.map((l) => l.split(' ').slice(0, 2).join(' ')), full: log, body, watchOut };
  }

  it('overdue and no open issue: opens one with the label and the fixed public body', () => {
    const r = job(1, '');
    expect(r.status).toBe(0);
    expect(r.log).toEqual(['label create', 'issue list', 'issue create']);
    expect(r.full[2]).toMatch(/^issue create --title main does not match the newest release --label main-version --body-file /);
    expect(r.body?.replace(/_Last check: [^·]+·/, '_Last check: STAMP ·')).toBe(
      'The version fields on `main` have not matched a published release for at least 24 hours.\n\n' +
        'This issue is opened and kept up to date by `.github/workflows/main-version-watch.yml`. It closes itself once `main` matches the newest release. **Do not rename it**: the workflow finds it by the `main-version` label.\n\n' +
        '_Last check: STAMP · [workflow run](https://example.invalid/run/1)_\n\n' +
        '```\n' + r.watchOut + '\n```\n',
    );
  });

  it('overdue with an open issue: updates that issue, opens none', () => {
    const r = job(1, '42');
    expect(r.status).toBe(0);
    expect(r.log).toEqual(['label create', 'issue list', 'issue edit']);
    expect(r.full[2]).toMatch(/^issue edit 42 --body-file /);
  });

  it('caught up or within the grace period, with an open issue: closes it', () => {
    const r = job(0, '42');
    expect(r.status).toBe(0);
    expect(r.log).toEqual(['label create', 'issue list', 'issue close']);
    expect(r.full[2]).toMatch(/^issue close 42 --comment /);
  });

  it('caught up and no open issue: touches no issue', () => {
    const r = job(0, '');
    expect(r.status).toBe(0);
    expect(r.log).toEqual(['label create', 'issue list']);
  });

  it('a watch that could not decide fails the job before any gh call', () => {
    for (const code of [2, 3]) {
      const r = job(code, '42');
      expect([code, r.status, r.log]).toEqual([code, 1, []]);
    }
  });
});
