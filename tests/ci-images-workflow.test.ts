/**
 * `.github/workflows/ci-images.yml`: copies the CI test images to GHCR by digest.
 *
 * The job's `run:` block is executed for real with a stub `skopeo` and a stub `curl` on the
 * PATH. The skopeo stub logs every call (argv only), takes the token from stdin, and answers
 * `copy` and `inspect --raw` per case; the curl stub answers the anonymous token request with
 * the HTTP code a case chooses, so the test never reaches the network. What is pinned is what
 * the job does: it copies only by digest, falls back to the mirror, fails unless the copy on
 * GHCR hashes to the digest it was given, and fails unless GHCR refuses an anonymous token.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW = join(ROOT, '.github/workflows/ci-images.yml');

interface Step { name?: string; run?: string; uses?: string; env?: Record<string, string> }
interface Job {
  permissions?: Record<string, string>;
  strategy: { matrix: { include: Array<{ name: string; source: string; tag: string; digest: string }> } };
  steps: Step[];
}
interface Workflow { on: Record<string, Record<string, unknown> | null>; permissions?: Record<string, string>; jobs: Record<string, Job> }

const wf = parse(readFileSync(WORKFLOW, 'utf8')) as Workflow;
const job = wf.jobs['copy']!;
const step = job.steps.find((s) => s.name === 'Copy by digest and check the copy');
if (step?.run === undefined) throw new Error('ci-images.yml: no copy step with a run: block');

const RAW = '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[]}';
const RAW_DIGEST = `sha256:${createHash('sha256').update(RAW).digest('hex')}`;
const TOKEN = 'stub-token-value';

let root: string;
let counter = 0;

/**
 * A stub skopeo and a stub curl. `failFrom` lists source registries whose copy fails; `raw` is
 * what inspect prints; `http` is the code curl reports, and `'fail'` makes curl exit 7 with 000.
 */
function stubSkopeo(failFrom: readonly string[], raw: string, http = '401'): { bin: string; log: string; stdin: string; curlLog: string } {
  const bin = join(root, `bin-${counter++}`);
  mkdirSync(bin, { recursive: true });
  const log = join(bin, 'calls.log');
  const stdin = join(bin, 'stdin.log');
  writeFileSync(join(bin, 'raw'), raw);
  writeFileSync(join(bin, 'fail'), failFrom.join('\n') + '\n');
  writeFileSync(join(bin, 'skopeo'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> '${log}'
case "$1" in
  login) cat >> '${stdin}' ;;
  logout) ;;
  copy)
    for a in "$@"; do
      case "$a" in docker://*)
        reg="\${a#docker://}"; reg="\${reg%%/*}"
        grep -qxF "$reg" '${bin}/fail' && exit 1
        break ;;
      esac
    done ;;
  inspect) cat '${bin}/raw' ;;
  *) exit 2 ;;
esac
`);
  chmodSync(join(bin, 'skopeo'), 0o755);
  const curlLog = join(bin, 'curl.log');
  writeFileSync(join(bin, 'curl'), http === 'fail'
    ? `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> '${curlLog}'\nprintf 'curl %s\\n' "$*" >> '${log}'\nprintf 000\nexit 7\n`
    : `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> '${curlLog}'\nprintf 'curl %s\\n' "$*" >> '${log}'\nprintf '%s' '${http}'\n`);
  chmodSync(join(bin, 'curl'), 0o755);
  return { bin, log, stdin, curlLog };
}

/** The PATH a step runs with: the stubs first. */
const pathFor = (sk: { bin: string }): string => `${sk.bin}:${process.env['PATH'] ?? ''}`;

function runStep(sk: { bin: string }, env: Record<string, string>) {
  // Without the stub, the host's curl would answer and the test would reach the network.
  const which = spawnSync('bash', ['-c', 'command -v curl'], { encoding: 'utf8', env: { PATH: pathFor(sk) } });
  if (which.stdout.trim() !== join(sk.bin, 'curl')) throw new Error(`curl resolves to ${which.stdout.trim() || 'nothing'}, not the stub`);
  const r = spawnSync('bash', ['-e', '-c', step.run!], {
    encoding: 'utf8',
    env: {
      PATH: pathFor(sk),
      GHCR_TOKEN: TOKEN,
      ACTOR: 'actor',
      OWNER: 'Lynox-AI',
      NAME: 'ci-thing',
      SOURCE: 'vendor/thing',
      TAG: '1.2.3',
      DIGEST: RAW_DIGEST,
      ...env,
    },
  });
  return { status: r.status, out: r.stdout, err: r.stderr };
}
const calls = (sk: { log: string }): string[] => (existsSync(sk.log) ? readFileSync(sk.log, 'utf8').trim().split('\n') : []);
const copies = (sk: { log: string }): string[] => calls(sk).filter((c) => c.startsWith('copy '));

beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'ci-images-')); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

describe('ci-images workflow: trigger and token', () => {
  it('runs only when started by hand, without inputs', () => {
    expect(Object.keys(wf.on)).toEqual(['workflow_dispatch']);
    expect(wf.on['workflow_dispatch']?.['inputs']).toBeUndefined();
  });

  it('has one job with one step, and no action that would hold the write token', () => {
    expect(Object.keys(wf.jobs)).toEqual(['copy']);
    expect(job.steps).toHaveLength(1);
    expect(job.steps[0]!.uses).toBeUndefined();
  });

  it('grants nothing at the top and only packages: write to the job', () => {
    expect(wf.permissions).toEqual({});
    expect(job.permissions).toEqual({ packages: 'write' });
  });

  it('pins every matrix image by a sha256 digest', () => {
    const include = job.strategy.matrix.include;
    expect(include.length).toBeGreaterThan(0);
    for (const m of include) expect(m.digest, m.name).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('feeds the token and every matrix value through env, never into run: directly', () => {
    for (const s of Object.values(wf.jobs).flatMap((j) => j.steps)) {
      if (s.run !== undefined) expect(s.run, s.name).not.toContain('${{');
    }
    expect(step.env).toEqual({
      GHCR_TOKEN: '${{ secrets.GITHUB_TOKEN }}',
      ACTOR: '${{ github.actor }}',
      OWNER: '${{ github.repository_owner }}',
      NAME: '${{ matrix.name }}',
      SOURCE: '${{ matrix.source }}',
      TAG: '${{ matrix.tag }}',
      DIGEST: '${{ matrix.digest }}',
    });
  });
});

describe('ci-images workflow: the copy step', () => {
  it('copies the source by digest to the lower-cased GHCR name and checks the copy', () => {
    const sk = stubSkopeo([], RAW);
    const r = runStep(sk, {});
    expect(r.status, r.err).toBe(0);
    expect(copies(sk)).toHaveLength(1);
    expect(copies(sk)[0]).toMatch(/^copy --all --preserve-digests /);
    expect(copies(sk)[0]).toContain(`docker://docker.io/vendor/thing@${RAW_DIGEST} docker://ghcr.io/lynox-ai/ci-thing:1.2.3`);
    expect(calls(sk)).toContain('inspect --raw docker://ghcr.io/lynox-ai/ci-thing:1.2.3');
  });

  it('passes the token on stdin, never in argv or in the output', () => {
    const sk = stubSkopeo([], RAW);
    const r = runStep(sk, {});
    expect(r.status).toBe(0);
    expect(readFileSync(sk.stdin, 'utf8')).toBe(TOKEN);
    for (const c of calls(sk)) expect(c).not.toContain(TOKEN);
    expect(r.out + r.err).not.toContain(TOKEN);
  });

  it('falls back to the mirror when Docker Hub refuses, still by digest', () => {
    const sk = stubSkopeo(['docker.io'], RAW);
    const r = runStep(sk, {});
    expect(r.status, r.err).toBe(0);
    expect(copies(sk)).toHaveLength(2);
    expect(copies(sk)[1]).toContain(`docker://mirror.gcr.io/vendor/thing@${RAW_DIGEST} `);
  });

  it('fails when neither source serves the digest', () => {
    const sk = stubSkopeo(['docker.io', 'mirror.gcr.io'], RAW);
    const r = runStep(sk, {});
    expect(r.status).not.toBe(0);
    expect(r.out + r.err).toContain('no source served');
    expect(existsSync(sk.curlLog)).toBe(false);
  });

  it('fails when the copy on GHCR hashes to another digest', () => {
    const sk = stubSkopeo([], `${RAW} `);
    const r = runStep(sk, {});
    expect(r.status).not.toBe(0);
    expect(r.out + r.err).toContain(`expected ${RAW_DIGEST}`);
    expect(existsSync(sk.curlLog)).toBe(false);
  });

  it('asks GHCR anonymously, with a time limit, for a pull token on the copied package', () => {
    const sk = stubSkopeo([], RAW);
    const r = runStep(sk, {});
    expect(r.status, r.err).toBe(0);
    const asked = readFileSync(sk.curlLog, 'utf8').trim().split('\n');
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('https://ghcr.io/token?scope=repository:lynox-ai/ci-thing:pull');
    expect(asked[0]).toMatch(/--max-time \d+/);
    expect(asked[0]).not.toContain(TOKEN);
    // Asked only once the copy is on GHCR and checked: before it, the package may not exist yet.
    const order = calls(sk).map((c) => c.split(' ')[0]);
    expect(order.indexOf('curl')).toBeGreaterThan(order.indexOf('inspect'));
    expect(order.indexOf('curl')).toBeGreaterThan(order.indexOf('logout'));
    expect(order.at(-1)).toBe('curl');
  });

  for (const code of ['401', '403']) {
    it(`passes when GHCR refuses the anonymous token with ${code}`, () => {
      const r = runStep(stubSkopeo([], RAW, code), {});
      expect(r.status, r.err).toBe(0);
      expect(r.out).toContain(`anonymous pull token refused (HTTP ${code})`);
    });
  }

  it('fails when GHCR hands out an anonymous token (200): the package is public', () => {
    const r = runStep(stubSkopeo([], RAW, '200'), {});
    expect(r.status).not.toBe(0);
    expect(r.out + r.err).toContain('hands out an anonymous pull token (HTTP 200)');
  });

  it('fails, and says why, when GHCR cannot be asked (no answer, 000)', () => {
    const r = runStep(stubSkopeo([], RAW, 'fail'), {});
    expect(r.status).not.toBe(0);
    expect(r.out + r.err).toContain('could not ask ghcr.io whether lynox-ai/ci-thing is private');
  });

  it('refuses to run the step at all when the curl stub is missing', () => {
    const sk = stubSkopeo([], RAW);
    rmSync(join(sk.bin, 'curl'));
    expect(() => runStep(sk, {})).toThrow(/not the stub/);
    expect(calls(sk)).toEqual([]);
  });

  it('refuses a digest that is not sha256:<64 hex> before copying anything', () => {
    for (const bad of ['sha256:abc', `${RAW_DIGEST}x`, 'latest', `sha256:${'A'.repeat(64)}`, '']) {
      const sk = stubSkopeo([], RAW);
      const r = runStep(sk, { DIGEST: bad });
      expect(r.status, bad).not.toBe(0);
      expect(r.out + r.err, bad).toContain('digest is not sha256:<64 hex>');
      expect(calls(sk), bad).toEqual([]);
    }
  });
});
