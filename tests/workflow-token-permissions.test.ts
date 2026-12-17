/**
 * Every workflow names what its token may do, and none may report a check or a commit status.
 *
 * A required check is trusted by its name and by the app that posted it. A job whose token can
 * write checks or statuses could post a result under that name itself, so no workflow may hold
 * that right, and no step may call those APIs. A workflow without a top-level `permissions:` block
 * falls back to the repository default, which can be read-write, so every workflow carries one.
 *
 * Read from the files as GitHub reads them (YAML), plus the run: text of every step, in the
 * workflows and in the local composite actions they use.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOWS = join(ROOT, '.github/workflows');
const ACTIONS = join(ROOT, '.github/actions');

/** Workflows allowed to hold checks: write or statuses: write. Empty on purpose. */
const MAY_REPORT: readonly string[] = [];

type Permissions = string | Record<string, string> | undefined;
interface Step { run?: string }
interface Job { permissions?: Permissions; steps?: Step[] }
interface Workflow { permissions?: Permissions; jobs?: Record<string, Job> }

const workflows: Array<{ file: string; wf: Workflow }> = readdirSync(WORKFLOWS)
  .filter((f) => /\.ya?ml$/.test(f))
  .sort()
  .map((file) => ({ file, wf: parse(readFileSync(join(WORKFLOWS, file), 'utf8')) as Workflow }));

const actionRuns: Array<{ file: string; run: string }> = existsSync(ACTIONS)
  ? readdirSync(ACTIONS).flatMap((dir) => {
      const file = ['action.yml', 'action.yaml'].map((n) => join(ACTIONS, dir, n)).find((p) => existsSync(p));
      if (file === undefined) return [];
      const action = parse(readFileSync(file, 'utf8')) as { runs?: { steps?: Step[] } };
      return (action.runs?.steps ?? []).flatMap((s) => (s.run === undefined ? [] : [{ file: `${dir}/action`, run: s.run }]));
    })
  : [];

/** Every permissions block of a workflow, with where it sits. */
function blocks(file: string, wf: Workflow): Array<{ where: string; perms: Permissions }> {
  const out: Array<{ where: string; perms: Permissions }> = [{ where: `${file} (top)`, perms: wf.permissions }];
  for (const [name, job] of Object.entries(wf.jobs ?? {})) {
    if (job.permissions !== undefined) out.push({ where: `${file} job ${name}`, perms: job.permissions });
  }
  return out;
}

/** The rights a block grants that let a token report a result, as `scope: level`. */
function reportingRights(perms: Permissions): string[] {
  if (perms === undefined) return [];
  if (typeof perms === 'string') return perms === 'write-all' ? ['write-all'] : [];
  return ['checks', 'statuses'].filter((k) => perms[k] === 'write').map((k) => `${k}: write`);
}

/** A run: text that calls the checks or commit-status API. */
const REPORTING_CALL = /check-runs|check-suites|\/statuses\b|\bstatuses\/|checks\.create|createCommitStatus|repos\.createStatus/i;

describe('workflow token permissions', () => {
  it('reads every workflow', () => {
    expect(workflows.length).toBeGreaterThan(10);
  });

  it('gives every workflow a top-level permissions block', () => {
    const missing = workflows.filter(({ wf }) => wf.permissions === undefined).map(({ file }) => file);
    expect(missing).toEqual([]);
  });

  it('grants checks: write, statuses: write or write-all nowhere, top or job level', () => {
    const found = workflows
      .filter(({ file }) => !MAY_REPORT.includes(file))
      .flatMap(({ file, wf }) => blocks(file, wf))
      .flatMap(({ where, perms }) => reportingRights(perms).map((r) => `${where}: ${r}`));
    expect(found).toEqual([]);
  });

  it('calls the checks or status API from no step, in workflows or local actions', () => {
    const found = [
      ...workflows.flatMap(({ file, wf }) =>
        Object.entries(wf.jobs ?? {}).flatMap(([name, job]) =>
          (job.steps ?? []).filter((s) => s.run !== undefined && REPORTING_CALL.test(s.run)).map(() => `${file} job ${name}`))),
      ...actionRuns.filter(({ run }) => REPORTING_CALL.test(run)).map(({ file }) => file),
    ];
    expect(found).toEqual([]);
  });
});

describe('the rules themselves', () => {
  it('counts write-all and the two reporting scopes, and nothing else', () => {
    expect(reportingRights('write-all')).toEqual(['write-all']);
    expect(reportingRights('read-all')).toEqual([]);
    expect(reportingRights({ checks: 'write', statuses: 'write', contents: 'write' })).toEqual(['checks: write', 'statuses: write']);
    expect(reportingRights({ checks: 'read', statuses: 'read' })).toEqual([]);
    expect(reportingRights(undefined)).toEqual([]);
  });

  it('recognises the API calls a step would make', () => {
    for (const call of [
      'gh api repos/o/r/check-runs -f name=test',
      'curl -X POST https://api.github.com/repos/o/r/statuses/abc',
      'gh api "repos/$GITHUB_REPOSITORY/statuses/$SHA"',
      'await github.rest.checks.create({ name: "test" })',
      'github.rest.repos.createCommitStatus({})',
    ]) expect(REPORTING_CALL.test(call), call).toBe(true);
    for (const plain of ['gh pr view 1 --json statusCheckRollup', 'echo checks passed', 'npm run check']) {
      expect(REPORTING_CALL.test(plain), plain).toBe(false);
    }
  });
});
