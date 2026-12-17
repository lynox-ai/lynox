/**
 * Every workflow names what its token may do, and none may report a check or a commit status.
 *
 * A required check is trusted by its name and by the app that posted it. A job whose GITHUB_TOKEN
 * can write checks or statuses could post a result under that name itself, so no workflow may grant
 * that right. A workflow without a top-level `permissions:` block falls back to the repository
 * default, which can be read-write, so every workflow carries one, and that top-level block grants
 * read access only (the few workflows listed in TOP_WRITE excepted): a job without its own block
 * inherits it. For GITHUB_TOKEN the permissions are the control. Tokens a step takes from secrets
 * are outside these blocks and outside this test. On top, a text scan looks for calls to the checks
 * and status APIs in step scripts; it is a backstop that catches the plain forms, not a proof.
 *
 * Read from the files as GitHub reads them (YAML), plus the run: and github-script text of every
 * step, in the workflows and in the local composite actions they use.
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

/** Workflows whose top-level block may grant a write, and which scope. Everything else reads. */
const TOP_WRITE: Readonly<Record<string, readonly string[]>> = {
  'dep-scan-daily.yml': ['issues'],
  'main-version-watch.yml': ['issues'],
  'run-alert.yml': ['issues'],
};

type Permissions = string | Record<string, string> | null | undefined;
interface Step { run?: string; with?: Record<string, unknown> }
interface Job { permissions?: Permissions; steps?: Step[] }
interface Workflow { permissions?: Permissions; jobs?: Record<string, Job> }

const workflows: Array<{ file: string; wf: Workflow }> = readdirSync(WORKFLOWS)
  .filter((f) => /\.ya?ml$/.test(f))
  .sort()
  .map((file) => ({ file, wf: parse(readFileSync(join(WORKFLOWS, file), 'utf8')) as Workflow }));

const actionSteps: Array<{ file: string; step: Step }> = existsSync(ACTIONS)
  ? readdirSync(ACTIONS).flatMap((dir) => {
      const file = ['action.yml', 'action.yaml'].map((n) => join(ACTIONS, dir, n)).find((p) => existsSync(p));
      if (file === undefined) return [];
      const action = parse(readFileSync(file, 'utf8')) as { runs?: { steps?: Step[] } };
      return (action.runs?.steps ?? []).map((step) => ({ file: `${dir}/action`, step }));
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
  if (perms === undefined || perms === null) return [];
  if (typeof perms === 'string') return perms === 'write-all' ? ['write-all'] : [];
  return ['checks', 'statuses'].filter((k) => perms[k] === 'write').map((k) => `${k}: write`);
}

/** The scopes a block grants write on (`write-all` counts as one). */
function writeScopes(perms: Permissions): string[] {
  if (perms === undefined || perms === null) return [];
  if (typeof perms === 'string') return perms === 'write-all' ? ['write-all'] : [];
  return Object.keys(perms).filter((k) => perms[k] === 'write');
}

/** A workflow without a usable top-level block: none at all, or an empty `permissions:`. */
function lacksTopBlock(wf: Workflow): boolean {
  return wf.permissions === undefined || wf.permissions === null;
}

/** The top-level writes of a workflow that TOP_WRITE does not allow, as `file: scope`. */
function unlistedTopWrites(file: string, wf: Workflow): string[] {
  return writeScopes(wf.permissions).filter((s) => !(TOP_WRITE[file] ?? []).includes(s)).map((s) => `${file}: ${s}`);
}

/** The script text of a step: its run:, and the script of an actions/github-script step. */
function scriptOf(step: Step): string {
  const script = step.with?.['script'];
  return [step.run ?? '', typeof script === 'string' ? script : ''].join('\n');
}

/** A script that calls the checks or commit-status API, REST or GraphQL. */
const REPORTING_CALL = /check-runs|check-suites|\/statuses\b|\bstatuses\/|checks\.(?:create|update|rerequest)|(?:create|update)CheckRun|(?:create|rerequest)CheckSuite|createCommitStatus|repos\.createStatus/i;

describe('workflow token permissions', () => {
  it('reads every workflow', () => {
    expect(workflows.length).toBeGreaterThan(10);
  });

  it('gives every workflow a top-level permissions block', () => {
    const missing = workflows.filter(({ wf }) => lacksTopBlock(wf)).map(({ file }) => file);
    expect(missing).toEqual([]);
  });

  it('grants write at the top level only where TOP_WRITE says so', () => {
    const found = workflows.flatMap(({ file, wf }) => unlistedTopWrites(file, wf));
    expect(found).toEqual([]);
  });

  it('grants checks: write, statuses: write or write-all nowhere, top or job level', () => {
    const found = workflows
      .filter(({ file }) => !MAY_REPORT.includes(file))
      .flatMap(({ file, wf }) => blocks(file, wf))
      .flatMap(({ where, perms }) => reportingRights(perms).map((r) => `${where}: ${r}`));
    expect(found).toEqual([]);
  });

  it('finds no call to the checks or status API in a step script, in workflows or local actions', () => {
    const found = [
      ...workflows.flatMap(({ file, wf }) =>
        Object.entries(wf.jobs ?? {}).flatMap(([name, job]) =>
          (job.steps ?? []).filter((s) => REPORTING_CALL.test(scriptOf(s))).map(() => `${file} job ${name}`))),
      ...actionSteps.filter(({ step }) => REPORTING_CALL.test(scriptOf(step))).map(({ file }) => file),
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
    expect(reportingRights(null)).toEqual([]);
  });

  it('lists every scope a block writes', () => {
    expect(writeScopes({ contents: 'read', issues: 'write', packages: 'write' })).toEqual(['issues', 'packages']);
    expect(writeScopes('write-all')).toEqual(['write-all']);
    expect(writeScopes('read-all')).toEqual([]);
    expect(writeScopes(null)).toEqual([]);
  });

  it('counts an empty permissions key as no block', () => {
    expect(lacksTopBlock({})).toBe(true);
    expect(lacksTopBlock({ permissions: null })).toBe(true);
    expect(lacksTopBlock({ permissions: {} })).toBe(false);
    expect(lacksTopBlock({ permissions: { contents: 'read' } })).toBe(false);
  });

  it('allows a top-level write only for the workflow and scope TOP_WRITE names', () => {
    expect(unlistedTopWrites('ci.yml', { permissions: { contents: 'read', packages: 'write' } })).toEqual(['ci.yml: packages']);
    expect(unlistedTopWrites('ci.yml', { permissions: 'write-all' })).toEqual(['ci.yml: write-all']);
    expect(unlistedTopWrites('run-alert.yml', { permissions: { issues: 'write' } })).toEqual([]);
    expect(unlistedTopWrites('run-alert.yml', { permissions: { issues: 'write', checks: 'write' } })).toEqual(['run-alert.yml: checks']);
  });

  it('reads job-level blocks as well as the top-level one', () => {
    const wf: Workflow = { permissions: {}, jobs: { a: { permissions: { checks: 'write' } }, b: {} } };
    expect(blocks('x.yml', wf).flatMap(({ where, perms }) => reportingRights(perms).map((r) => `${where}: ${r}`)))
      .toEqual(['x.yml job a: checks: write']);
  });

  it('reads the script of a github-script step', () => {
    expect(REPORTING_CALL.test(scriptOf({ with: { script: 'await github.rest.checks.create({})' } }))).toBe(true);
    expect(REPORTING_CALL.test(scriptOf({ with: { script: 'console.log(1)' } }))).toBe(false);
  });

  it('recognises the API calls a step would make', () => {
    for (const call of [
      'gh api repos/o/r/check-runs -f name=test',
      'curl -X POST https://api.github.com/repos/o/r/statuses/abc',
      'gh api "repos/$GITHUB_REPOSITORY/statuses/$SHA"',
      'await github.rest.checks.create({ name: "test" })',
      'github.rest.repos.createCommitStatus({})',
      "gh api graphql -f query='mutation { createCheckRun(input: {}) { checkRun { id } } }'",
      'await github.rest.checks.update({ check_run_id: 1, conclusion: "success" })',
      "gh api graphql -f query='mutation { updateCheckRun(input: {}) { checkRun { id } } }'",
      "gh api graphql -f query='mutation { rerequestCheckSuite(input: {}) { checkSuite { id } } }'",
    ]) expect(REPORTING_CALL.test(call), call).toBe(true);
    for (const plain of ['gh pr view 1 --json statusCheckRollup', 'echo checks passed', 'npm run check']) {
      expect(REPORTING_CALL.test(plain), plain).toBe(false);
    }
  });
});
