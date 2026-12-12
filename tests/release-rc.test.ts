/**
 * The release-candidate image (`.github/workflows/release-rc.yml`): every new head of a
 * branch `release/<x.y.z>` gets `<x.y.z>-rc.<n>` and `sha-<short>`, so walk and test instances can be
 * pinned to the rc. The control plane lets exactly this shape run on its staging test
 * instances (pro image-floor.ts `isRcTag`) and orders it by semver against its floors, so the
 * version has to follow from the branch's history (`scripts/rc-version.sh`), and `<n>` must never
 * reuse a tag the registry already holds.
 *
 * Everything that runs is run here: the script against throwaway repositories, the stamp against a
 * throwaway package.json, and the workflow's REAL `run:` block, taken from the YAML by a parser,
 * with `gh` and `docker` stubbed so this file controls the published releases and the registry.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync, mkdirSync, copyFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts/rc-version.sh');
const STAMP = join(ROOT, 'scripts/stamp-canary-version.mjs');

// pro packages/managed/src/domain/image-floor.ts `isRcTag`, and the control plane's general tag
// checks (lib/semver-floor.ts SEMVER_RE, services/update-manager.ts VALID_VERSION_RE). Copied, so a
// change there has to be made here too.
const PRO_RC_TAG_RE = /^\d+\.\d+\.\d+-rc\.\d+$/;
const PRO_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;
const PRO_VALID_VERSION_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

let root: string;
let counter = 0;

const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
};

function newRepo(): string {
  const dir = join(root, `repo-${counter++}`);
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'rc@example.invalid');
  git(dir, 'config', 'user.name', 'rc');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'tag.gpgsign', 'false');
  return dir;
}

function commit(dir: string, msg: string, version = '0.0.0'): string {
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version }) + '\n');
  writeFileSync(join(dir, 'log.txt'), `${msg}\n`, { flag: 'a' });
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
  return git(dir, 'rev-parse', 'HEAD');
}

/** A repo whose main reaches v2.21.0 and v2.21.1, with a release branch head checked out. */
function releaseRepo(branch = 'release/2.22.0'): { dir: string; head: string } {
  const dir = newRepo();
  commit(dir, 'release 2.21.0', '2.21.0');
  git(dir, 'tag', 'v2.21.0');
  commit(dir, 'release 2.21.1', '2.21.1');
  git(dir, 'tag', 'v2.21.1');
  commit(dir, 'freeze');
  git(dir, 'checkout', '-q', '-b', branch);
  const head = commit(dir, 'a pick');
  return { dir, head };
}

function rcVersion(dir: string, released: readonly string[], branch: string): { status: number | null; out: string; err: string } {
  const list = join(root, `released-${counter++}`);
  writeFileSync(list, released.map((t) => `${t}\n`).join(''));
  const r = spawnSync('bash', [SCRIPT, list, branch], { cwd: dir, encoding: 'utf8' });
  return { status: r.status, out: r.stdout.trim(), err: r.stderr };
}

beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'release-rc-')); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

describe('scripts/rc-version.sh', () => {
  const PUBLISHED = ['v2.21.0', 'v2.21.1'];

  it('the next minor, patch or major after the highest reachable release is the rc base', () => {
    const { dir } = releaseRepo();
    for (const [branch, want] of [['release/2.22.0', '2.22.0'], ['release/3.0.0', '3.0.0']] as const) {
      const r = rcVersion(dir, PUBLISHED, branch);
      expect(r, branch).toMatchObject({ status: 0, out: want });
      expect(`${r.out}-rc.1`).toMatch(PRO_RC_TAG_RE);
      expect(`${r.out}-rc.1`).toMatch(PRO_SEMVER_RE);
      expect(`${r.out}-rc.1`).toMatch(PRO_VALID_VERSION_RE);
    }
  });

  it('a release that is not the next step is refused, above and below', () => {
    const { dir } = releaseRepo();
    // 9.0.0 would sort above every floor; 2.23.0 skips a minor; 2.22.1 is no step from 2.21.1;
    // 2.20.0 is an older line, not the one that shipped.
    for (const branch of ['release/9.0.0', 'release/2.23.0', 'release/2.22.1', 'release/2.20.0', 'release/1.0.0']) {
      const r = rcVersion(dir, PUBLISHED, branch);
      expect(r.status, branch).toBe(1);
      expect(r.out, branch).toBe('');
      expect(r.err, branch).toMatch(/does not follow v2\.21\.1 \(reachable from HEAD\); a new line is release\/2\.22\.0 or release\/3\.0\.0, a patch is built on release\/2\.21\.0/);
    }
    // on the shipped line 2.21, every branch but release/2.21.0 is refused
    for (const branch of ['release/2.21.1', 'release/2.21.2', 'release/2.21.3']) {
      const r = rcVersion(dir, PUBLISHED, branch);
      expect(r.status, branch).toBe(1);
      expect(r.err, branch).toMatch(/its rcs come from release\/2\.21\.0 only/);
    }
  });

  it('a release branch whose line has shipped carries a hotfix: the next patch after the highest release', () => {
    // patches stay on release/X.Y.0: v2.21.1 was cut there.
    const { dir } = releaseRepo('release/2.21.0');
    expect(rcVersion(dir, PUBLISHED, 'release/2.21.0')).toMatchObject({ status: 0, out: '2.21.2' });
    // only X.Y.0 maps to the hotfix: release/2.21.1 would compute the same rc version as release/2.21.0,
    // and two branches are not serialized, so it is refused
    expect(rcVersion(dir, PUBLISHED, 'release/2.21.1')).toMatchObject({ status: 1, out: '' });
    expect(rcVersion(dir, PUBLISHED, 'release/2.21.1').err).toMatch(/its rcs come from release\/2\.21\.0 only/);
    // once the line has shipped, release/2.21.0 is its only rc source: release/2.21.2 would compute
    // the same 2.21.2 as release/2.21.0 and race it for the same rc number
    const twin = rcVersion(dir, PUBLISHED, 'release/2.21.2');
    expect(twin).toMatchObject({ status: 1, out: '' });
    expect(twin.err).toMatch(/line 2\.21 has shipped \(v2\.21\.1\); its rcs come from release\/2\.21\.0 only/);
    // the same with only v2.21.0 shipped: release/2.21.0 gives 2.21.1, release/2.21.1 is refused
    expect(rcVersion(dir, ['v2.21.0'], 'release/2.21.0')).toMatchObject({ status: 0, out: '2.21.1' });
    expect(rcVersion(dir, ['v2.21.0'], 'release/2.21.1').status).toBe(1);
    // a line that has not shipped: release/2.22.0 prepares its own version (first test above)
    // package.json does not count: a hand bump on the branch changes nothing
    commit(dir, 'bumped by hand', '2.21.5');
    expect(rcVersion(dir, PUBLISHED, 'release/2.21.0')).toMatchObject({ status: 0, out: '2.21.2' });
  });

  it('a published release between the reachable one and the rc is refused until it is merged in', () => {
    // v2.21.2 shipped from release/2.21.0 after release/2.22.0 was cut: 2.22.0-rc.N would sort
    // above floor 2.21.2 without its fix.
    const { dir } = releaseRepo('release/2.22.0');
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'checkout', '-q', '-b', 'release/2.21.0');
    commit(dir, 'hotfix');
    git(dir, 'tag', 'v2.21.2');
    git(dir, 'checkout', '-q', 'release/2.22.0');
    const withPatch = [...PUBLISHED, 'v2.21.2'];
    const r = rcVersion(dir, withPatch, 'release/2.22.0');
    expect(r).toMatchObject({ status: 1, out: '' });
    expect(r.err).toMatch(/v2\.21\.2 is published, above v2\.21\.1 and not above 2\.22\.0/);
    expect(rcVersion(dir, withPatch, 'release/3.0.0').status).toBe(1);
    // control: once merged, it is reachable and the rc follows
    git(dir, 'merge', '-q', '--no-edit', '-X', 'theirs', 'release/2.21.0');
    expect(rcVersion(dir, withPatch, 'release/2.22.0')).toMatchObject({ status: 0, out: '2.22.0' });
    // a published release ABOVE the rc does not block it, and one below the reachable one neither
    expect(rcVersion(dir, [...withPatch, 'v2.23.0', 'v1.0.0'], 'release/2.22.0')).toMatchObject({ status: 0, out: '2.22.0' });
  });

  it('only a branch named exactly release/<x.y.z> gets a version', () => {
    const { dir } = releaseRepo();
    for (const branch of ['feat/release/2.22.0', 'release/2.22', 'release/2.22.0-rc.1', 'release/v2.22.0', 'release/02.22.0',
      'release/2.22.0/x', 'release/2.22.0\n', 'release/1234567.0.0', 'Release/2.22.0', 'canary/2.22.0']) {
      const r = rcVersion(dir, PUBLISHED, branch);
      expect(r.status, JSON.stringify(branch)).toBe(1);
      expect(r.out, JSON.stringify(branch)).toBe('');
      expect(r.err, JSON.stringify(branch)).toMatch(/is not release\/<x\.y\.z>/);
    }
  });

  it('the version follows the history, not package.json', () => {
    const dir = newRepo();
    commit(dir, 'release 2.21.1', '2.21.1');
    git(dir, 'tag', 'v2.21.1');
    git(dir, 'checkout', '-q', '-b', 'release/2.22.0');
    commit(dir, 'bumped by hand', '9.9.9');
    expect(rcVersion(dir, ['v2.21.1'], 'release/2.22.0')).toMatchObject({ status: 0, out: '2.22.0' });
    expect(rcVersion(dir, ['v2.21.1'], 'release/9.9.9').status).toBe(1);
  });

  it('a tag that is not a published release does not count, even when it is the highest', () => {
    const { dir } = releaseRepo();
    git(dir, 'tag', 'v2.22.0');
    // v2.22.0 is only a tag: release/2.22.0 still follows v2.21.1.
    expect(rcVersion(dir, ['v2.21.0', 'v2.21.1'], 'release/2.22.0')).toMatchObject({ status: 0, out: '2.22.0' });
    // control: once published, v2.22.0 is the reachable release and the branch's line has shipped,
    // so the rc is the next patch, never an rc of 2.22.0 that would sort below it.
    expect(rcVersion(dir, ['v2.21.0', 'v2.21.1', 'v2.22.0'], 'release/2.22.0')).toMatchObject({ status: 0, out: '2.22.1' });
  });

  it('a release not reachable from HEAD does not count', () => {
    const { dir } = releaseRepo();
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'checkout', '-q', '-b', 'release/2.21.2');
    commit(dir, 'patch');
    git(dir, 'tag', 'v2.21.2');
    git(dir, 'checkout', '-q', 'release/2.22.0');
    // v2.21.2 is published but not reachable: it does not count as B, and it blocks an rc above it
    expect(rcVersion(dir, ['v2.21.0', 'v2.21.1', 'v2.21.2'], 'release/2.22.0').status).toBe(1);
    expect(rcVersion(dir, ['v2.21.0', 'v2.21.1'], 'release/2.22.0')).toMatchObject({ status: 0, out: '2.22.0' });
  });

  it('no published release reachable: refused, nothing printed', () => {
    const dir = newRepo();
    commit(dir, 'first');
    git(dir, 'checkout', '-q', '-b', 'release/1.0.0');
    const r = rcVersion(dir, [], 'release/1.0.0');
    expect(r).toMatchObject({ status: 1, out: '' });
    expect(r.err).toMatch(/no published release is reachable/);
  });

  it('usage errors exit 2', () => {
    const { dir } = releaseRepo();
    expect(spawnSync('bash', [SCRIPT], { cwd: dir, encoding: 'utf8' }).status).toBe(2);
    expect(spawnSync('bash', [SCRIPT, join(root, 'missing'), 'release/2.22.0'], { cwd: dir, encoding: 'utf8' }).status).toBe(2);
    const list = join(root, `released-${counter++}`);
    writeFileSync(list, 'v2.21.1\n');
    expect(spawnSync('bash', [SCRIPT, list], { cwd: dir, encoding: 'utf8' }).status).toBe(2);
  });
});

describe('scripts/stamp-canary-version.mjs, rc shape', () => {
  const pkgFile = (): string => {
    const f = join(root, `package-${counter++}.json`);
    writeFileSync(f, `${JSON.stringify({ name: '@lynox-ai/core', version: '2.21.1', type: 'module' }, null, 2)}\n`);
    return f;
  };
  const stamp = (file: string, version: string) => spawnSync('node', [STAMP, file, version], { encoding: 'utf8' });

  it('writes an rc version and leaves every other field', () => {
    for (const v of ['2.22.0-rc.1', '2.22.0-rc.12', '3.0.0-rc.9999']) {
      const f = pkgFile();
      expect(stamp(f, v).status, v).toBe(0);
      expect(JSON.parse(readFileSync(f, 'utf8')), v).toEqual({ name: '@lynox-ai/core', version: v, type: 'module' });
    }
  });

  it('refuses every other rc-like shape and writes nothing', () => {
    for (const bad of ['2.22.0-rc.0', '2.22.0-rc.01', '2.22.0-rc.10000', '2.22.0-rc', '2.22.0-rc.1\n', '2.22.0-RC.1', '2.22.0-rc.1.2', '2.22.0-rc.x']) {
      const f = pkgFile();
      const before = readFileSync(f, 'utf8');
      expect(stamp(f, bad).status, JSON.stringify(bad)).toBe(1);
      expect(readFileSync(f, 'utf8'), bad).toBe(before);
    }
  });
});

type Step = { name?: string; id?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> };
type Workflow = { on: Record<string, unknown>; concurrency?: Record<string, unknown>; jobs: { build: { steps: Step[]; permissions?: Record<string, string> } } };
const workflow = parse(readFileSync(join(ROOT, '.github/workflows/release-rc.yml'), 'utf8')) as Workflow;
const steps = workflow.jobs.build.steps;
const meta = steps.find((s) => s.id === 'meta');

describe('release-rc.yml', () => {
  /** A `gh` that runs the workflow's own `--jq` filter over a fixed releases answer. */
  function ghReleases(releases: ReadonlyArray<{ tag_name: string; draft: boolean; prerelease: boolean }>): string {
    const fixture = join(root, `releases-${counter++}.json`);
    writeFileSync(fixture, JSON.stringify(releases));
    return [
      '[ "$1" = api ] && [ "$2" = repos/lynox-ai/lynox/releases ] || exit 9',
      'shift 2; filter=""; paginate=0',
      'while [ $# -gt 0 ]; do case "$1" in --paginate) paginate=1;; --jq) shift; filter="$1";; esac; shift; done',
      '[ "$paginate" = 1 ] && [ -n "$filter" ] || exit 9',
      `jq -r "$filter" ${JSON.stringify(fixture)}`,
    ].join('\n');
  }

  /**
   * A `docker` that answers `docker buildx imagetools inspect --raw <ref>` like the registry: a ref in
   * `existing` exists, one in `broken` fails with an auth error, anything else is not found.
   * Every probed ref is logged, so a test can see that nothing beyond the first free number is read.
   */
  function dockerRegistry(existing: readonly string[], broken: readonly string[] = []): { script: string; log: string } {
    const have = join(root, `have-${counter++}`);
    const bad = join(root, `bad-${counter++}`);
    const log = join(root, `probes-${counter++}`);
    writeFileSync(have, existing.map((t) => `${t}\n`).join(''));
    writeFileSync(bad, broken.map((t) => `${t}\n`).join(''));
    writeFileSync(log, '');
    const script = [
      '[ "$1 $2 $3 $4" = "buildx imagetools inspect --raw" ] || exit 9',
      `printf '%s\\n' "$5" >> ${JSON.stringify(log)}`,
      `if grep -qxF -- "$5" ${JSON.stringify(have)}; then echo '{}'; exit 0; fi`,
      `if grep -qxF -- "$5" ${JSON.stringify(bad)}; then echo "ERROR: unexpected status from HEAD request to https://ghcr.io/v2/: 401 Unauthorized" >&2; exit 1; fi`,
      'echo "ERROR: $5: not found" >&2; exit 1',
    ].join('\n');
    return { script, log };
  }

  function runMeta(dir: string, gh: string, docker: string, refName = 'release/2.22.0', sha?: string) {
    const bin = join(root, `bin-${counter++}`);
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), `#!/usr/bin/env bash\n${gh}\n`);
    writeFileSync(join(bin, 'docker'), `#!/usr/bin/env bash\n${docker}\n`);
    chmodSync(join(bin, 'gh'), 0o755);
    chmodSync(join(bin, 'docker'), 0o755);
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    copyFileSync(SCRIPT, join(dir, 'scripts/rc-version.sh'));
    // `git ls-remote origin` must see the branch head, as on the runner after checkout.
    if (spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: dir }).status !== 0) git(dir, 'remote', 'add', 'origin', dir);
    const out = join(root, `out-${counter++}`);
    writeFileSync(out, '');
    const tmp = join(root, `tmp-${counter++}`);
    mkdirSync(tmp);
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', meta!.run!], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env['PATH'] ?? ''}`,
        HOME: process.env['HOME'] ?? '',
        REF_NAME: refName,
        GITHUB_SHA: sha ?? git(dir, 'rev-parse', 'HEAD'),
        REPO: 'lynox-ai/lynox',
        GH_TOKEN: 'test-token',
        IMAGE: 'ghcr.io/lynox-ai/lynox',
        GITHUB_OUTPUT: out,
        RUNNER_TEMP: tmp,
      },
    });
    const outputs = Object.fromEntries(
      readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    );
    return { status: r.status, outputs, stdout: r.stdout, stderr: r.stderr };
  }

  const API = [
    { tag_name: 'v2.22.0', draft: true, prerelease: false },
    { tag_name: 'v2.21.1', draft: false, prerelease: false },
    { tag_name: 'v2.21.0', draft: false, prerelease: false },
  ];
  const IMG = 'ghcr.io/lynox-ai/lynox';

  it('the first head of a release branch gets rc.1 and its sha tag', () => {
    const { dir, head } = releaseRepo();
    const reg = dockerRegistry([]);
    const r = runMeta(dir, ghReleases(API), reg.script);
    expect(r.status).toBe(0);
    expect(r.outputs['rc_version']).toBe('2.22.0-rc.1');
    expect(r.outputs['sha_tag']).toBe(`sha-${head.slice(0, 7)}`);
    expect(r.outputs['sha_ref']).toBe(`${IMG}:sha-${head.slice(0, 7)}`);
    expect(readFileSync(reg.log, 'utf8')).toBe(`${IMG}:2.22.0-rc.1\n${IMG}:sha-${head.slice(0, 7)}\n`);
  });

  it('a sha tag the registry already holds (a canary of the same commit) is not written again', () => {
    const { dir, head } = releaseRepo();
    const r = runMeta(dir, ghReleases(API), dockerRegistry([`${IMG}:sha-${head.slice(0, 7)}`]).script);
    expect(r.status).toBe(0);
    expect(r.outputs['rc_version']).toBe('2.22.0-rc.1');
    expect(r.outputs['sha_ref']).toBe('');
  });

  it('a hotfix on a shipped release/X.Y.0 line gets the next patch through the real run block', () => {
    const { dir } = releaseRepo('release/2.21.0');
    const r = runMeta(dir, ghReleases(API), dockerRegistry([]).script, 'release/2.21.0');
    expect(r.status).toBe(0);
    expect(r.outputs['rc_version']).toBe('2.21.2-rc.1');
  });

  it('a decoy ref whose name ends like the branch neither hides the head nor stands in for it', () => {
    // `git ls-remote origin refs/heads/X` also lists `refs/heads/x/refs/heads/X`.
    const { dir, head } = releaseRepo();
    git(dir, 'branch', 'x/refs/heads/release/2.22.0', 'main');
    git(dir, 'tag', 'refs/heads/release/2.22.0', 'main');
    const r = runMeta(dir, ghReleases(API), dockerRegistry([]).script);
    expect(r.status).toBe(0);
    expect(r.outputs['rc_version']).toBe('2.22.0-rc.1');
    expect(r.outputs['sha_tag']).toBe(`sha-${head.slice(0, 7)}`);
    // and with the real branch gone, the decoys do not make an old commit the head
    const old = git(dir, 'rev-parse', 'main');
    git(dir, 'checkout', '-q', '--detach');
    git(dir, 'branch', '-D', 'release/2.22.0');
    const gone = runMeta(dir, ghReleases(API), dockerRegistry([]).script, 'release/2.22.0', old);
    expect(gone.status).toBe(0);
    expect(gone.outputs['rc_version']).toBeUndefined();
    expect(gone.stdout).toMatch(/::notice::.* is no longer the head of release\/2\.22\.0/);
  });

  it('a stale run ends with the notice before anything else is asked, even when the rest would fail', () => {
    const { dir, head } = releaseRepo();
    commit(dir, 'a newer pick');
    const reg = dockerRegistry([]);
    // the release list cannot be read: a run that got that far would end red
    const r = runMeta(dir, 'exit 1', reg.script, 'release/2.22.0', head);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/is no longer the head/);
    expect(readFileSync(reg.log, 'utf8')).toBe('');
  });

  it('a commit that is no longer the branch head builds nothing and asks the registry nothing', () => {
    // A re-run of an old run, or one that waited behind a newer push: a higher rc number must
    // never go to older code.
    const { dir, head } = releaseRepo();
    commit(dir, 'a newer pick');
    const reg = dockerRegistry([]);
    const r = runMeta(dir, ghReleases(API), reg.script, 'release/2.22.0', head);
    expect(r.status).toBe(0);
    expect(r.outputs['rc_version']).toBeUndefined();
    expect(r.stdout).toMatch(/::notice::.* is no longer the head of release\/2\.22\.0/);
    expect(readFileSync(reg.log, 'utf8')).toBe('');
  });

  it('an error that only mentions "not found" (a missing command, a proxy page) stops the job', () => {
    const { dir } = releaseRepo();
    for (const err of ['docker: command not found', 'exec: "docker-credential-x": executable file not found in $PATH', '404 page not found']) {
      const docker = `[ "$1" = buildx ] || exit 9\necho ${JSON.stringify(err)} >&2; exit 1`;
      const r = runMeta(dir, ghReleases(API), docker);
      expect(r.status, err).not.toBe(0);
      expect(r.outputs['rc_version'], err).toBeUndefined();
    }
  });

  it('a new head takes the next free number and never overwrites a tag the registry holds', () => {
    const { dir, head } = releaseRepo();
    // rc.3 exists without rc.2 (a deleted tag): the first free number is taken, never a held one.
    const reg = dockerRegistry([`${IMG}:2.22.0-rc.1`, `${IMG}:2.22.0-rc.3`, `${IMG}:2.21.2-rc.2`]);
    const r = runMeta(dir, ghReleases(API), reg.script);
    expect(r.status).toBe(0);
    expect(r.outputs['rc_version']).toBe('2.22.0-rc.2');
    expect(readFileSync(reg.log, 'utf8')).toBe(`${IMG}:2.22.0-rc.1\n${IMG}:2.22.0-rc.2\n${IMG}:sha-${head.slice(0, 7)}\n`);
  });

  it('numbers past 9 are taken in order', () => {
    const { dir } = releaseRepo();
    const held = Array.from({ length: 11 }, (_, i) => `${IMG}:2.22.0-rc.${i + 1}`);
    const r = runMeta(dir, ghReleases(API), dockerRegistry(held).script);
    expect(r.outputs['rc_version']).toBe('2.22.0-rc.12');
  });

  it('a registry error stops the job without an rc version, rather than guessing a number', () => {
    const { dir } = releaseRepo();
    const reg = dockerRegistry([`${IMG}:2.22.0-rc.1`], [`${IMG}:2.22.0-rc.2`]);
    const r = runMeta(dir, ghReleases(API), reg.script);
    expect(r.status).not.toBe(0);
    expect(r.outputs['rc_version']).toBeUndefined();
    expect(r.stdout).toMatch(/::error::could not read ghcr\.io\/lynox-ai\/lynox:2\.22\.0-rc\.2/);
  });

  it('an unreadable release list stops the job: an rc without a version is no rc', () => {
    const { dir } = releaseRepo();
    const r = runMeta(dir, 'exit 1', dockerRegistry([]).script);
    expect(r.status).not.toBe(0);
    expect(r.outputs['rc_version']).toBeUndefined();
  });

  it('a branch that is not the next release stops the job before the registry is asked', () => {
    const { dir } = releaseRepo('release/9.0.0');
    const reg = dockerRegistry([]);
    const r = runMeta(dir, ghReleases(API), reg.script, 'release/9.0.0');
    expect(r.status).not.toBe(0);
    expect(r.outputs['rc_version']).toBeUndefined();
    expect(readFileSync(reg.log, 'utf8')).toBe('');
  });

  it('a hostile branch name is never run and builds nothing', () => {
    const { dir } = releaseRepo();
    const marker = join(root, `pwned-${counter++}`);
    // origin holds no such head: the run ends at the head check, nothing is executed or built
    const r = runMeta(dir, ghReleases(API), dockerRegistry([]).script, `release/2.22.0$(touch ${marker})`);
    expect(r.outputs['rc_version']).toBeUndefined();
    expect(() => readFileSync(marker)).toThrow();
    // and as the head of a real branch (no space, so a valid ref name), rc-version.sh refuses it
    const name = 'release/2.22.0$(id)';
    git(dir, 'branch', name);
    const real = runMeta(dir, ghReleases(API), dockerRegistry([]).script, name);
    expect(real.status).not.toBe(0);
    expect(real.outputs['rc_version']).toBeUndefined();
  });

  it('runs on a push to release/** only: no dispatch, no other trigger', () => {
    expect(Object.keys(workflow.on)).toEqual(['push']);
    expect(workflow.on['push']).toEqual({ branches: ['release/**'] });
  });

  it('runs one build per release branch at a time and cancels none', () => {
    expect(workflow.concurrency).toEqual({ group: 'release-rc-${{ github.ref }}', 'cancel-in-progress': false });
  });

  it('may push packages and read the repo, nothing else', () => {
    expect(workflow.jobs.build.permissions).toEqual({ contents: 'read', packages: 'write' });
  });

  it('reads the branch name and sha from env, never interpolated into the shell', () => {
    expect(meta!.run).not.toMatch(/\$\{\{/);
    expect(meta!.env?.['REF_NAME']).toBe('${{ github.ref_name }}');
    expect(meta!.env?.['GITHUB_SHA']).toBe('${{ github.sha }}');
  });

  it('asks the API for published releases only, and checks out the whole history', () => {
    expect(meta!.run).toMatch(/select\(\.draft == false and \.prerelease == false\) \| \.tag_name/);
    expect(steps.find((s) => s.uses?.startsWith('actions/checkout@'))?.with?.['fetch-depth']).toBe(0);
  });

  it('both builds stamp the rc version, and the push carries exactly the rc and sha tags', () => {
    const builds = steps.filter((s) => s.uses?.startsWith('docker/build-push-action@'));
    expect(builds).toHaveLength(2);
    for (const b of builds) {
      expect(String(b.with?.['build-args'])).toContain('BUILD_SHA=${{ github.sha }}');
      expect(String(b.with?.['build-args'])).toContain('CANARY_VERSION=${{ steps.meta.outputs.rc_version }}');
    }
    const pushes = builds.filter((b) => b.with?.['push'] === true);
    expect(pushes).toHaveLength(1);
    const tags = String(pushes[0]!.with?.['tags']).split('\n').map((t) => t.trim()).filter((t) => t !== '');
    // A plain `X.Y.Z`, `latest` or `staging` tag here would pass floors meant for a release.
    expect(tags).toEqual([
      'ghcr.io/lynox-ai/lynox:${{ steps.meta.outputs.rc_version }}',
      '${{ steps.meta.outputs.sha_ref }}',
    ]);
  });

  it('every step after the meta step runs only when there is an rc version', () => {
    const after = steps.slice(steps.indexOf(meta!) + 1);
    expect(after.length).toBeGreaterThan(0);
    for (const s of after) expect(s.if, s.name ?? s.uses).toBe("steps.meta.outputs.rc_version != ''");
  });

  it('scans the image before it pushes', () => {
    const scan = steps.findIndex((s) => s.uses?.startsWith('aquasecurity/trivy-action@'));
    const push = steps.findIndex((s) => s.uses?.startsWith('docker/build-push-action@') && s.with?.['push'] === true);
    expect(scan).toBeGreaterThan(-1);
    expect(scan).toBeLessThan(push);
    expect(steps[scan]!.with?.['exit-code']).toBe('1');
  });
});
