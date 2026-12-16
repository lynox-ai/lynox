/**
 * `.github/workflows/ci-images.yml`: copies the CI test images to GHCR by digest.
 *
 * The job's `run:` block is executed for real with a stub `skopeo` on the PATH. The stub logs
 * every call (argv only), takes the token from stdin, and answers `copy` and `inspect --raw`
 * per case, so what is pinned is what the job does: it copies only by digest, falls back to
 * the mirror, and fails unless the copy on GHCR hashes to the digest it was given.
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

interface Step { name?: string; run?: string; env?: Record<string, string> }
interface Job {
  permissions?: Record<string, string>;
  strategy: { matrix: { include: Array<{ name: string; source: string; tag: string; digest: string }> } };
  steps: Step[];
}
interface Workflow { on: Record<string, unknown>; permissions?: Record<string, string>; jobs: Record<string, Job> }

const wf = parse(readFileSync(WORKFLOW, 'utf8')) as Workflow;
const job = wf.jobs['copy']!;
const step = job.steps.find((s) => s.run !== undefined)!;

const RAW = '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[]}';
const RAW_DIGEST = `sha256:${createHash('sha256').update(RAW).digest('hex')}`;
const TOKEN = 'stub-token-value';

let root: string;
let counter = 0;

/** A stub skopeo. `failFrom` lists source registries whose copy fails; `raw` is what inspect prints. */
function stubSkopeo(failFrom: readonly string[], raw: string): { bin: string; log: string; stdin: string } {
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
  return { bin, log, stdin };
}

function runStep(sk: { bin: string }, env: Record<string, string>) {
  const r = spawnSync('bash', ['-e', '-c', step.run!], {
    encoding: 'utf8',
    env: {
      PATH: `${sk.bin}:${process.env['PATH'] ?? ''}`,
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
  it('runs only when started by hand', () => {
    expect(Object.keys(wf.on)).toEqual(['workflow_dispatch']);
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
    expect(step.run).not.toContain('${{');
    expect(step.env?.['GHCR_TOKEN']).toBe('${{ secrets.GITHUB_TOKEN }}');
  });
});

describe('ci-images workflow: the copy step', () => {
  it('copies the source by digest to the lower-cased GHCR name and checks the copy', () => {
    const sk = stubSkopeo([], RAW);
    const r = runStep(sk, {});
    expect(r.status, r.err).toBe(0);
    expect(copies(sk)).toHaveLength(1);
    expect(copies(sk)[0]).toContain(`docker://docker.io/vendor/thing@${RAW_DIGEST} docker://ghcr.io/lynox-ai/ci-thing:1.2.3`);
    expect(calls(sk)).toContain('inspect --raw docker://ghcr.io/lynox-ai/ci-thing:1.2.3');
  });

  it('passes the token on stdin, never in argv', () => {
    const sk = stubSkopeo([], RAW);
    expect(runStep(sk, {}).status).toBe(0);
    expect(readFileSync(sk.stdin, 'utf8')).toBe(TOKEN);
    for (const c of calls(sk)) expect(c).not.toContain(TOKEN);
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
  });

  it('fails when the copy on GHCR hashes to another digest', () => {
    const sk = stubSkopeo([], `${RAW} `);
    const r = runStep(sk, {});
    expect(r.status).not.toBe(0);
    expect(r.out + r.err).toContain(`expected ${RAW_DIGEST}`);
  });

  it('refuses a digest that is not sha256:<64 hex> before copying anything', () => {
    for (const bad of ['sha256:abc', `${RAW_DIGEST}x`, 'latest', `sha256:${'A'.repeat(64)}`, '']) {
      const sk = stubSkopeo([], RAW);
      const r = runStep(sk, { DIGEST: bad });
      expect(r.status, bad).not.toBe(0);
      expect(copies(sk), bad).toEqual([]);
    }
  });
});
