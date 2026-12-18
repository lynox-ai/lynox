/**
 * The CI test containers run by digest, from one list.
 *
 * `.github/workflows/ci-images.yml` copies GreenMail and SearXNG to GHCR by digest, and its matrix
 * is the list. Each place that runs one of them must name the same digest: the greenmail and
 * smoke jobs in ci.yml (the GHCR copy, and the upstream image for a pull request from a fork,
 * which gets no package access) and the default in docker-compose.smoke.yml (a local run). A
 * version bump that changes the matrix but not a consumer would run the old image, or fail the
 * pull because the copy of the old digest is gone; this test fails first.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

interface Image { name: string; source: string; tag: string; digest: string }
interface Step { name?: string; run?: string; if?: string; uses?: string; with?: Record<string, unknown> }
interface Job { permissions?: unknown; env?: Record<string, string>; steps?: Step[] }

const matrix = (parse(read('.github/workflows/ci-images.yml')) as {
  jobs: { copy: { strategy: { matrix: { include: Image[] } } } };
}).jobs.copy.strategy.matrix.include;
const image = (name: string): Image => {
  const found = matrix.find((m) => m.name === name);
  if (found === undefined) throw new Error(`ci-images.yml has no ${name}`);
  return found;
};
const greenmail = image('ci-greenmail');
const searxng = image('ci-searxng');

const ci = parse(read('.github/workflows/ci.yml')) as { jobs: Record<string, Job> };
const compose = parse(read('docker-compose.smoke.yml')) as { services: Record<string, { image?: string }> };

/** All `run:` text of a job's steps. */
const runText = (job: string): string => (ci.jobs[job]?.steps ?? []).map((s) => s.run ?? '').join('\n');

describe('CI test images by digest', () => {
  it('lists both images with a sha256 digest', () => {
    for (const m of [greenmail, searxng]) expect(m.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('runs GreenMail from the GHCR copy, or upstream on a fork, by the listed digest only', () => {
    const run = runText('greenmail');
    expect(run).toContain(`ghcr.io/lynox-ai/ci-greenmail@${greenmail.digest}`);
    expect(run).toContain(`${greenmail.source}@${greenmail.digest}`);
    expect(run).not.toMatch(/greenmail\/standalone:/);
    expect(run.match(/@sha256:[0-9a-f]{64}/g)?.every((d) => d === `@${greenmail.digest}`)).toBe(true);
    // Upstream is the default; only a run that may read packages switches to the GHCR copy.
    expect(run).toMatch(new RegExp(`^\\s*image=${greenmail.source}@${greenmail.digest}$`, 'm'));
    expect(run).toContain(`if [ "$CI_IMAGES_FROM_GHCR" = true ]; then image=ghcr.io/lynox-ai/ci-greenmail@${greenmail.digest}; fi`);
    expect(run).toMatch(/"\$image"\s*$/m);
    // One step picks the image and runs it, and nothing else assigns it.
    const start = (ci.jobs['greenmail']?.steps ?? []).filter((s) => (s.run ?? '').includes('docker run'));
    expect(start).toHaveLength(1);
    expect(start[0]?.run?.match(/^\s*(?:if .*then )?image=/gm)).toHaveLength(2);
    expect(run.match(/\bimage=/g)).toHaveLength(2);
  });

  it('points the smoke job at the GHCR copy of SearXNG by the listed digest', () => {
    expect(runText('smoke')).toMatch(new RegExp(
      `if \\[ "\\$CI_IMAGES_FROM_GHCR" = true \\]; then\\s+export SMOKE_SEARXNG_IMAGE=ghcr\\.io/lynox-ai/ci-searxng@${searxng.digest}\\s+fi`));
  });

  it('defaults the smoke compose file to upstream SearXNG by the listed digest, never a tag', () => {
    expect(compose.services['searxng']?.image).toBe(`\${SMOKE_SEARXNG_IMAGE:-${searxng.source}@${searxng.digest}}`);
    expect(read('docker-compose.smoke.yml')).not.toMatch(/searxng\/searxng:/);
  });
});

describe('who pulls from GHCR', () => {
  for (const job of ['greenmail', 'smoke']) {
    it(`${job}: reads packages and nothing more, keeps the token out of .git/config, and logs in only when not on a fork`, () => {
      const j = ci.jobs[job];
      expect(j?.permissions).toEqual({ contents: 'read', packages: 'read' });
      const checkouts = (j?.steps ?? []).filter((s) => (s.uses ?? '').startsWith('actions/checkout@'));
      expect(checkouts).toHaveLength(1);
      expect(checkouts[0]?.with?.['persist-credentials']).toBe(false);
      expect(j?.env?.['CI_IMAGES_FROM_GHCR']).toBe(
        "${{ github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository }}");
      const login = (j?.steps ?? []).find((s) => (s.run ?? '').includes('docker login ghcr.io'));
      expect(login?.if).toBe("${{ env.CI_IMAGES_FROM_GHCR == 'true' }}");
      expect(runText(job)).toContain('if [ "$CI_IMAGES_FROM_GHCR" = true ]');
    });
  }

  it('asks GHCR for an anonymous pull token on the copied package', () => {
    const copy = read('.github/workflows/ci-images.yml');
    // What the check does when GHCR answers 200, 401, 403 or nothing is run in ci-images-workflow.test.ts.
    expect(copy).toContain('https://ghcr.io/token?scope=repository:${OWNER,,}/${NAME}:pull');
  });
});
