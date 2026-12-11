/**
 * `.github/workflows/dependabot-auto-merge.yml` — which dependabot PRs may merge themselves.
 *
 * The decision step's REAL `run:` block is executed here against a stub `gh`, so every branch of
 * the rule is driven, not just read: majors, groups, multi-dependency PRs and stale branches are
 * refused, and so is every case where the step cannot establish the facts (fail-closed). The one
 * case that is allowed — a single non-major update, 0 commits behind main — is the positive
 * control; without it a step that refuses everything would pass.
 *
 * The decision runs in a job with a read-only token, because on `pull_request` the action it uses
 * comes from the pull request. The write job's own check (`guard`) is executed the same way: it
 * confirms the proposal, reads the changed files itself and refuses a change to this workflow.
 * The wiring tests pin the trigger, both permission sets and every term of both job conditions.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const FILE = join(dirname(fileURLToPath(import.meta.url)), '../.github/workflows/dependabot-auto-merge.yml');

type Step = { id?: string; name?: string; if?: string; run?: string; uses?: string };
type Job = { if?: string; needs?: unknown; permissions?: unknown; outputs?: Record<string, string>; steps: Step[] };
const doc = parse(readFileSync(FILE, 'utf8')) as { on?: unknown; permissions?: unknown; jobs: Record<string, Job> };
const decideJob = doc.jobs['decide'];
const switchJob = doc.jobs['switch'];
const steps = decideJob?.steps ?? [];
const switchSteps = switchJob?.steps ?? [];
const decide = steps.find((s) => s.id === 'decide');
const guard = switchSteps.find((s) => s.id === 'guard');
const WORKFLOW = '.github/workflows/dependabot-auto-merge.yml';

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'automerge-')); });
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

/** Run the decision block. `gh` is a stub that prints `behind` or exits with `ghExit`. */
function decideWith(env: { UPDATE_TYPE?: string; GROUP?: string; NAMES?: string }, gh: { behind?: string; ghExit?: number }) {
  const bin = mkdtempSync(join(dir, 'bin-'));
  const argv = join(bin, 'argv');
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argv}'\n` + (gh.ghExit !== undefined ? `exit ${gh.ghExit}\n` : `printf '%s\\n' '${gh.behind ?? ''}'\n`));
  chmodSync(join(bin, 'gh'), 0o755);
  const out = join(bin, 'out');
  writeFileSync(out, '');
  const r = spawnSync('bash', ['-e', '-c', decide?.run ?? 'exit 99'], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:/usr/bin:/bin`, GITHUB_OUTPUT: out, REPO: 'o/r', HEAD_SHA: 'abc',
      UPDATE_TYPE: env.UPDATE_TYPE ?? 'version-update:semver-patch', GROUP: env.GROUP ?? '', NAMES: env.NAMES ?? 'left-pad',
    },
  });
  let ghArgs: string[] = [];
  try { ghArgs = readFileSync(argv, 'utf8').split('\n').filter(Boolean); } catch { /* gh not called */ }
  return { code: r.status, eligible: /eligible=true/.test(readFileSync(out, 'utf8')), log: `${r.stdout}${r.stderr}`, ghArgs };
}
/** Run the write job's check. `gh` is a stub that prints `files` (one per line) or exits with `ghExit`. */
function guardWith(proposed: string, gh: { files?: string[]; ghExit?: number }) {
  const bin = mkdtempSync(join(dir, 'gbin-'));
  const argv = join(bin, 'argv');
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argv}'\n` + (gh.ghExit !== undefined ? `exit ${gh.ghExit}\n` : `cat <<'LIST'\n${(gh.files ?? []).join('\n')}\nLIST\n`));
  chmodSync(join(bin, 'gh'), 0o755);
  const out = join(bin, 'out');
  writeFileSync(out, '');
  const r = spawnSync('bash', ['-e', '-c', guard?.run ?? 'exit 99'], {
    encoding: 'utf8',
    env: { PATH: `${bin}:/usr/bin:/bin`, GITHUB_OUTPUT: out, REPO: 'o/r', PR_NUMBER: '7', PROPOSED: proposed },
  });
  let ghArgs: string[] = [];
  try { ghArgs = readFileSync(argv, 'utf8').split('\n').filter(Boolean); } catch { /* gh not called */ }
  return { code: r.status, eligible: /eligible=true/.test(readFileSync(out, 'utf8')), log: `${r.stdout}${r.stderr}`, ghArgs };
}

describe('dependabot-auto-merge — the decision', () => {
  it('POSITIVE CONTROL: one non-major update, 0 behind main → eligible', () => {
    const r = decideWith({}, { behind: '0' });
    expect(r.code).toBe(0);
    expect(r.eligible).toBe(true);
    // The direction matters: base...head gives the main commits the PR LACKS.
    expect(r.ghArgs).toContain('repos/o/r/compare/main...abc');
  });

  it.each([
    ['a major update', { UPDATE_TYPE: 'version-update:semver-major' }, { behind: '0' }, 'not patch or minor'],
    ['an EMPTY update type (fetch-metadata could not parse)', { UPDATE_TYPE: '' }, { behind: '0' }, 'not patch or minor'],
    ['a group PR', { GROUP: 'minor-and-patch' }, { behind: '0' }, 'group PR'],
    ['a PR naming two dependencies without a group', { NAMES: 'a, b' }, { behind: '0' }, 'not exactly one'],
    ['a PR naming no dependency', { NAMES: '' }, { behind: '0' }, 'not exactly one'],
    ['a branch behind main', {}, { behind: '3' }, '3 commit(s) behind'],
    ['gh failing (fail-closed)', {}, { ghExit: 1 }, 'could not read'],
    ['gh answering garbage (fail-closed)', {}, { behind: 'null' }, 'could not read'],
  ])('%s → not eligible', (_t, env, gh, why) => {
    const r = decideWith(env, gh);
    expect(r.code).toBe(0);
    expect(r.eligible).toBe(false);
    expect(r.log).toContain(why);
  });
});

describe('dependabot-auto-merge — the wiring', () => {
  it('feeds the decision from the right metadata outputs (a typo would silently empty a check)', () => {
    const env = (decide as { env?: Record<string, string> } | undefined)?.env ?? {};
    const norm = (v: string | undefined) => (v ?? '').replace(/\s/g, '');
    expect(norm(env['UPDATE_TYPE'])).toBe('${{steps.meta.outputs.update-type}}');
    expect(norm(env['GROUP'])).toBe('${{steps.meta.outputs.dependency-group}}');
    expect(norm(env['NAMES'])).toBe('${{steps.meta.outputs.dependency-names}}');
    expect(norm(env['HEAD_SHA'])).toBe('${{github.event.pull_request.head.sha}}');
  });

  it('hands the decision on as the job output the write job reads', () => {
    expect(decideJob?.outputs?.['eligible']?.replace(/\s/g, '')).toBe('${{steps.decide.outputs.eligible}}');
    const env = (guard as { env?: Record<string, string> } | undefined)?.env ?? {};
    expect(env['PROPOSED']?.replace(/\s/g, '')).toBe("${{needs.decide.result=='success'&&needs.decide.outputs.eligible=='true'}}");
    expect(env['PR_NUMBER']?.replace(/\s/g, '')).toBe('${{github.event.pull_request.number}}');
  });

  it('enables auto-merge ONLY on the write job\'s own check, bound to the decided head, and switches it off otherwise', () => {
    const enable = switchSteps.find((s) => (s.run ?? '').includes('gh pr merge --auto'));
    const disable = switchSteps.find((s) => (s.run ?? '').includes('--disable-auto'));
    expect(enable?.if?.replace(/\s/g, '')).toBe("steps.guard.outputs.eligible=='true'");
    expect(enable?.run).toContain('--match-head-commit "$HEAD_SHA"');
    expect(((enable as { env?: Record<string, string> } | undefined)?.env?.['HEAD_SHA'] ?? '').replace(/\s/g, '')).toBe('${{github.event.pull_request.head.sha}}');
    expect(disable?.if?.replace(/\s/g, '')).toBe("steps.guard.outputs.eligible!='true'");
  });

  it('checks nothing out in either job', () => {
    expect([...steps, ...switchSteps].filter((s) => (s.uses ?? '').startsWith('actions/checkout'))).toEqual([]);
  });
});

describe('dependabot-auto-merge — the write job\'s own check', () => {
  it('POSITIVE CONTROL: proposed, and the changed files do not include this workflow → eligible', () => {
    const r = guardWith('true', { files: ['package.json', 'pnpm-lock.yaml'] });
    expect(r.code).toBe(0);
    expect(r.eligible).toBe(true);
    expect(r.ghArgs).toContain('repos/o/r/pulls/7/files');
    // Every page, not the first 30 files: the workflow could sit on a later one.
    expect(r.ghArgs).toContain('--paginate');
    // A rename names the old path only as previous_filename.
    expect(r.ghArgs).toContain('.[] | .filename, (.previous_filename // empty)');
  });

  it.each([
    ['not proposed', 'false', { files: ['package.json'] }, 'did not propose'],
    ['a pull request that changes this workflow', 'true', { files: ['package.json', WORKFLOW] }, 'changes this workflow'],
    ['gh failing (fail-closed)', 'true', { ghExit: 1 }, 'could not read the changed files'],
    ['an empty file list (fail-closed)', 'true', { files: [] }, 'could not read the changed files'],
  ])('%s → not eligible', (_t, proposed, gh, why) => {
    const r = guardWith(proposed, gh);
    expect(r.code).toBe(0);
    expect(r.eligible).toBe(false);
    expect(r.log).toContain(why);
  });

  it('runs no action at all', () => {
    expect(switchSteps.filter((s) => s.uses !== undefined)).toEqual([]);
  });
});

describe('dependabot-auto-merge — who gets the write token', () => {
  it('starts on pull_request, never on pull_request_target or another event', () => {
    expect(Object.keys(doc.on as Record<string, unknown>)).toEqual(['pull_request']);
  });

  it('grants the workflow nothing, the job that runs the pull request\'s action only reads, and the write job only what switching auto-merge needs', () => {
    expect(doc.permissions).toEqual({});
    expect(Object.keys(doc.jobs)).toEqual(['decide', 'switch']);
    expect(decideJob?.permissions).toEqual({ contents: 'read', 'pull-requests': 'read' });
    expect(switchJob?.permissions).toEqual({ contents: 'write', 'pull-requests': 'write' });
    expect(switchJob?.needs).toBe('decide');
  });

  const ONLY_DEPENDABOT = [
    "github.event.pull_request.user.login=='dependabot[bot]'",
    "github.actor=='dependabot[bot]'",
    'github.event.pull_request.head.repo.full_name==github.repository',
    'github.event.pull_request.draft==false',
  ];
  const terms = (j: Job | undefined) => (j?.if ?? '').split('&&').map((t) => t.replace(/\s/g, ''));

  it('runs both jobs only for a non-draft pull request dependabot opened and pushed, on a branch of this repository', () => {
    expect(terms(decideJob)).toEqual(ONLY_DEPENDABOT);
    expect(terms(switchJob)).toEqual(['always()', ...ONLY_DEPENDABOT]);
  });
});
