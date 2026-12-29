import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// Which mandate a plan acts for, and which connections the owner's stamp lets it use, is decided in
// one place: `planConnectionState` (profile-secret-view.ts). A second reader of the plan context
// would be a second answer to "may this plan use that connection", and the one that drifts. And a
// second place that starts a plan's run is one that could hand it a list the stamp never held. This
// counts both; a new site fails here until it says why it may stand. Tests are not counted.

const SRC = join(__dirname, '..');

const SITES: readonly RegExp[] = [/\bcurrentPlan(Of|Stamp)\(/, /\brunAsPlanOf\(/];

const PINNED: Readonly<Record<string, string>> = {
  "core/profile-secret-view.ts|if (currentPlanOf() === undefined) return 'no-plan';": 'planConnectionState: the one reader',
  'core/profile-secret-view.ts|const entry = currentPlanStamp()?.find((e) => e.profile === profile.id);': 'planConnectionState: the one reader',
  'server/http-api.ts|result = await runAsPlanOf(runAs, run, null, trail.key, /* the owner pressed Run */ true);': 'the library Run of a mandate\'s workflow (1055): no stamp, so it can only narrow; none of the mandate\'s connections is listed',
  'tools/builtin/pipeline.ts|const asPlan = (): Promise<T> => runAsPlanOf(runAs, () => underWorkflowRun(trail, runAs, fn), null, trail?.key, /* the owner started it */ true);': 'the owner\'s chat or session running a mandate\'s workflow (1100): no stamp, as the library Run',
  'core/worker-loop.ts|const collected = runCollectingMemberNotes(() => (entry.planOf !== undefined ? runAsPlanOf(entry.planOf, dispatch, stamp, trail?.key) : dispatch()), task.title);': 'the dispatch: the list read back against the stamp this run carries',
};

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else if (p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

// Which plan's run a write is part of decides which chats it records (`sourceChatsOf`): one place
// starts that context, the worker loop around a trigger's run, and one reads it. A second starter
// could name a plan the run is not, and a second reader would be a second answer to "whose chats".
// What the run was given is noted in one place and read in one (`notePlanWordsRead`, `sourceChatsOf`),
// and whether a chat made it is read in one (`madeFromChatOf`). A saved workflow run outside a plan
// carries its own words through one starter of its own, which names no plan (`runCarryingWorkflowWords`).
const RUN_OF_PLAN_SITES: readonly RegExp[] = [/\bcurrentRunOfPlan\(/, /\brunAsRunOfPlan\(/, /\brunCarryingWorkflowWords\(/, /\bnoteRunReadChats\(/, /\brunReadChats\(/, /\brunReadMadeFromChat\(/];

const RUN_OF_PLAN_PINNED: Readonly<Record<string, string>> = {
  'core/worker-loop.ts|await runAsRunOfPlan(task.id, () => runWithLeaseGate(() => this.#leaseGate(task, entry), () => workerTaskStorage.run(taskCtx, async () => {': 'the frame around a trigger\'s run: the one starter',
  'tools/builtin/private-thread.ts|const plan = currentRunOfPlan();': 'sourceChatsOf: the one reader',
  'tools/builtin/private-thread.ts|const running = currentRunOfPlan();': 'madeFromChatOf: a row a plan\'s run creates has the plan\'s maker',
  'tools/builtin/private-thread.ts|const chats = [...(own !== undefined && own !== \'\' ? [own] : []), ...runReadChats()];': 'sourceChatsOf: the one reader of what the run was given',
  'tools/builtin/private-thread.ts|const madeRead = runReadMadeFromChat();': 'madeFromChatOf: the one reader of whether a chat made what the run was given',
  'tools/builtin/private-thread.ts|noteRunReadChats(() => {': 'notePlanWordsRead and noteRunWordsRead: the one place that notes what the run was given',
  'core/session.ts|noteRunReadChats(this.briefingPlanWords);': 'Session._turnBriefing: the task overview, noted for the run it is delivered to',
  'core/saved-workflow-runner.ts|return await runCarryingWorkflowWords(': 'runGuardedSavedWorkflow: a saved workflow run carries its own words; it names no plan, and within a plan\'s run it opens nothing',
};

describe('the plan context has one reader and one writer', () => {
  it('finds the plan context read or started only where it is pinned', () => {
    const found: string[] = [];
    for (const f of files(SRC)) {
      const rel = relative(SRC, f);
      if (rel === join('core', 'plan-run-context.ts')) continue;
      for (const line of readFileSync(f, 'utf8').split('\n')) {
        if (SITES.some((r) => r.test(line))) found.push(`${rel}|${line.trim()}`);
      }
    }
    expect(found.filter((k) => !(k in PINNED))).toEqual([]);
    // A pin whose line is gone is a pin that guards nothing.
    expect(Object.keys(PINNED).filter((k) => !found.includes(k))).toEqual([]);
  });

  it('finds the run of a plan started or read only where it is pinned', () => {
    const found: string[] = [];
    for (const f of files(SRC)) {
      const rel = relative(SRC, f);
      if (rel === join('core', 'plan-run-context.ts')) continue;
      for (const line of readFileSync(f, 'utf8').split('\n')) {
        if (RUN_OF_PLAN_SITES.some((r) => r.test(line))) found.push(`${rel}|${line.trim()}`);
      }
    }
    expect(found.filter((k) => !(k in RUN_OF_PLAN_PINNED))).toEqual([]);
    expect(Object.keys(RUN_OF_PLAN_PINNED).filter((k) => !found.includes(k))).toEqual([]);
  });
});
