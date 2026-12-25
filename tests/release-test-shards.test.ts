import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

/**
 * release.yml runs the suite in four parts, as ci.yml does, and publishes only after all of them
 * passed. In one job the suite was cancelled at its ceiling for 2.21.0, and that release
 * shipped no artifacts. What must hold: every part runs, a failed, cancelled or skipped part fails
 * `test`, and nothing that publishes starts before `test`.
 */
type Step = { name?: string; run?: string; env?: Record<string, string>; if?: unknown; 'continue-on-error'?: unknown };
type Job = {
  needs?: string | string[];
  if?: string;
  'continue-on-error'?: unknown;
  strategy?: { 'fail-fast'?: boolean; matrix?: { shard?: number[] } };
  steps?: Step[];
};

const FILE = join(dirname(fileURLToPath(import.meta.url)), '../.github/workflows/release.yml');
const jobs = (parseYaml(readFileSync(FILE, 'utf8')) as { jobs: Record<string, Job> }).jobs;
const needsOf = (j: Job | undefined): string[] => (typeof j?.needs === 'string' ? [j.needs] : j?.needs ?? []);

describe('release.yml — the suite in parts', () => {
  it('runs four parts, each to its end', () => {
    const shard = jobs['test-shard'];
    expect(shard?.strategy?.matrix?.shard).toEqual([1, 2, 3, 4]);
    expect(shard?.strategy?.['fail-fast']).toBe(false);
    const runs = (shard?.steps ?? []).map((s) => s.run ?? '');
    expect(runs).toContain('pnpm exec vitest run --shard=${{ matrix.shard }}/4');
    // A part that may fail without failing reports success to `test`: no switch-off on the job or a step.
    expect(shard?.['continue-on-error']).toBeUndefined();
    expect(shard?.if).toBeUndefined();
    for (const s of shard?.steps ?? []) {
      expect(s['continue-on-error'], s.run ?? s.name).toBeUndefined();
      expect(s.if, s.run ?? s.name).toBeUndefined();
    }
  });

  it('gates on every part: `test` waits with always() and fails unless all parts succeeded', () => {
    const test = jobs['test'];
    expect(needsOf(test)).toEqual(['test-shard']);
    expect(test?.if).toBe('${{ always() }}');
    const gate = (test?.steps ?? []).find((s) => s.env?.['SHARDS'] !== undefined);
    expect(gate?.env).toEqual({ SHARDS: '${{ needs.test-shard.result }}' });
    // The whole text, so nothing can end the step early or soften the check.
    expect(gate?.run).toBe(
      'echo "test shards: $SHARDS"\n' +
        'if [ "$SHARDS" != "success" ]; then\n' +
        '  echo "::error::the test shards did not all pass (result: $SHARDS). A failed, cancelled or skipped shard fails this check."\n' +
        '  exit 1\n' +
        'fi\n',
    );
    expect(gate?.['continue-on-error']).toBeUndefined();
    expect(gate?.if).toBeUndefined();
    expect(test?.['continue-on-error']).toBeUndefined();
    // the gate is the last step: everything before it reports even when a part failed
    expect((test?.steps ?? []).at(-1)).toBe(gate);
    // the typecheck the single job ran still runs before publishing
    expect((test?.steps ?? []).slice(0, -1).map((s) => s.run)).toContain('pnpm run typecheck');
  });

  it('starts nothing that publishes before `test`', () => {
    expect(needsOf(jobs['pre-release-check'])).toEqual(['test']);
    for (const id of ['docker-build', 'npm']) expect(needsOf(jobs[id]), id).toEqual(['pre-release-check']);
    // no job but `test` waits on the parts directly: a publisher may not skip the gate
    const onShards = Object.entries(jobs).filter(([, j]) => needsOf(j).includes('test-shard')).map(([id]) => id);
    expect(onShards).toEqual(['test']);
  });

  it('lets every other job start only after `test` passed', () => {
    // Every job but the parts and the gate reaches `test` through its needs, and none carries a
    // condition or continue-on-error: an `always()` or `!cancelled()` there would start it after
    // `test` failed, and a job with no needs would not wait at all.
    const reaches = (id: string, seen: Set<string> = new Set()): boolean => {
      if (id === 'test') return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return needsOf(jobs[id]).some((n) => reaches(n, seen));
    };
    const others = Object.keys(jobs).filter((id) => id !== 'test' && id !== 'test-shard');
    expect(others.length).toBeGreaterThan(0);
    for (const id of others) {
      expect(reaches(id), `${id} does not wait for test`).toBe(true);
      expect(jobs[id]?.if, `${id}: a condition on the job`).toBeUndefined();
      expect(jobs[id]?.['continue-on-error'], id).toBeUndefined();
    }
  });
});
