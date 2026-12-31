import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/**
 * Every call of `principalHasEnded`, and of the functions that only pass its answer on (the GATES
 * below), is named here, and each name carries the tests that show it at work: live → let through,
 * ended → stopped or refused.
 *
 * A call the list does not name fails the first test, and so does a named call that is gone. A
 * new call is added here with its two tests.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PREDICATE = 'principalHasEnded';

/**
 * The predicate, and each function whose answer is the predicate's answer passed on, by the file
 * that defines it. A caller of one of these asks the same question one step removed, so it is a
 * place of its own.
 */
const GATES: Readonly<Record<string, string>> = {
  [PREDICATE]: 'src/core/request-principal.ts',
  grantHasEnded: 'src/core/request-principal.ts',
  '#planHasEnded': 'src/core/worker-loop.ts',
  '#stopIfStarterEnded': 'src/core/worker-loop.ts',
  sourceRefusal: 'src/orchestrator/run-source.ts',
  authorRefusal: 'src/orchestrator/run-source.ts',
  stopForEndedAuthor: 'src/orchestrator/runner.ts',
  _workflowAuthorEnded: 'src/server/http-api.ts',
};

/**
 * A test, by file and by (part of) its title. `ended` fails when the call answers "not ended" for
 * an ended access; `live` fails when it answers "ended" for a live one. Each pair was found that way:
 * the call replaced by `false`, then by `true`, and these tests among the ones that failed.
 */
type Witness = readonly [file: string, title: string];

/**
 * Key: `<file> · <where> · <callee> · <first argument>`. `<where>` is the nearest named function or method;
 * inside an HTTP route it is the route's method and path, because one method registers them all.
 */
const SITES: Readonly<Record<string, { ended: Witness; live: Witness }>> = {
  'src/core/approval-executor.ts · execute · principalHasEnded · principal': {
    ended: ['src/core/approval-executor.test.ts', 'a mail a mandate filed is not sent once that mandate has ended'],
    live: ['src/core/approval-executor.test.ts', 'control: the same mail of a live mandate is sent'],
  },
  'src/core/takeover-core.ts · holds · principalHasEnded · member': {
    ended: ['src/core/plan-takeover.test.ts', 'a member whose end is proven is covered whatever its mark’s age'],
    live: ['src/core/plan-takeover.test.ts', 'a live member that changed the workflow after the pause stays, and the plan runs as that member'],
  },
  'src/core/plan-takeover.ts · planOf · principalHasEnded · principal': {
    ended: ['src/core/plan-takeover.test.ts', 'one person under two grants is two members, each with its own roles: the ended one and the live one that stays'],
    live: ['src/core/plan-takeover.test.ts', 'a renewed member that changed the workflow after the pause is not covered: the plan runs as that member'],
  },
  'src/core/plan-takeover.ts · named · principalHasEnded · p': {
    ended: ['src/core/plan-takeover.test.ts', 'every mandate whose mark it covers is named, also one that cannot be told live'],
    live: ['src/core/plan-takeover.test.ts', 'the member that stays is named, as live'],
  },
  'src/core/run-buffer.ts · closeEndedTails · principalHasEnded · holder.principal': {
    ended: ['src/core/run-buffer.test.ts', 'closes the tail of an ended grant, and leaves the run, the owner\'s tail and a tail with no holder'],
    live: ['src/core/run-buffer.test.ts', 'closes the tail of an ended grant, and leaves the run, the owner\'s tail and a tail with no holder'],
  },
  'src/core/run-executor.ts · abortEnded · principalHasEnded · run.starter': {
    ended: ['src/core/run-executor.test.ts', 'aborts a run whose starter\'s grant has ended, and only that'],
    live: ['src/core/run-executor.test.ts', 'aborts a run whose starter\'s grant has ended, and only that'],
  },
  'src/core/worker-loop.ts · #planHasEnded · principalHasEnded · m': {
    ended: ['src/core/worker-loop.test.ts', 'a stamped schedule the mandate set up, fired by the schedule after the grant ended, does not run'],
    live: ['src/core/plan-pause-worker.test.ts', 'a live plan still runs'],
  },
  'src/core/worker-loop.ts · #stopIfStarterEnded · principalHasEnded · starter': {
    ended: ['src/core/worker-loop.test.ts', 'a run whose starter\'s grant is ended by the time its turn starts, is stopped before the provider (§3.13 B8)'],
    live: ['src/core/worker-loop.test.ts', 'a run whose starter\'s grant is still live, runs (§3.13 B8)'],
  },
  'src/core/worker-loop.ts · stopEndedStarters · principalHasEnded · active.starter': {
    ended: ['src/core/worker-loop-stop.test.ts', 'is stopped once the grant has ended, and recorded as stopped'],
    live: ['src/core/worker-loop-stop.test.ts', 'leaves a run the schedule fired, which is the owner\'s'],
  },
  'src/orchestrator/run-source.ts · authorRefusal · principalHasEnded · p': {
    ended: ['src/orchestrator/workflow-author-liveness.test.ts', 'does not run a mandate\'s workflow once its grant ended'],
    live: ['src/orchestrator/workflow-author-liveness.test.ts', 'runs it while the grant lives'],
  },
  'src/orchestrator/run-source.ts · sourceRefusal · authorRefusal · source': {
    ended: ['src/orchestrator/workflow-author-liveness.test.ts', 'does not run a mandate\'s workflow once its grant ended'],
    live: ['src/orchestrator/workflow-author-liveness.test.ts', 'runs it while the grant lives'],
  },
  'src/server/http-api.ts · #stampListShown · principalHasEnded · m': {
    ended: ['src/server/http-api.test.ts', 'GET /api/triggers says on which side a member whose access ended sits'],
    live: ['src/server/http-api.test.ts', 'GET /api/triggers tells the owner what the stamp of a confirmed plan lists, and a helper nothing'],
  },
  'src/server/http-api.ts · POST /api/sessions/:id/run · principalHasEnded · askStamp.principal': {
    ended: ['src/server/http-api.test.ts', 'does not start a mandate\'s chat run whose grant ended while the request was on its way'],
    live: ['src/server/http-api.test.ts', 'does not start a mandate\'s chat run whose grant ended while the request was on its way'],
  },
  'src/server/http-api.ts · POST /api/workflows/:id/run · principalHasEnded · runAs': {
    ended: ['src/server/http-api.test.ts', 'refuses once that mandate\'s access ended, naming the person, and starts nothing'],
    live: ['src/server/http-api.test.ts', 'runs a live mandate\'s workflow as that mandate when the owner presses Run'],
  },
  'src/server/http-api.ts · POST /api/approvals/:id/decide · principalHasEnded · principalOfPrompt({ created_by: entry.createdBy, mandate_id: entry.mandateId })': {
    ended: ['src/server/http-api.test.ts', 'discards instead of approving a mail whose mandate has ended'],
    live: ['src/server/http-api.test.ts', 'control: approves a mail of a live mandate'],
  },
  'src/core/plan-pause.ts · pausedDoneWorkflow · principalHasEnded · member': {
    ended: ['src/core/plan-pause.test.ts', 'names the workflow when the mark a run reads has ended now, creator or editor, with or without a grant id'],
    live: ['src/core/plan-pause.test.ts', 'reads the mark now, not the frozen pause: a member who ended after it counts, one renewed since does not'],
  },
  'src/core/plan-stamp.ts · planActsForWith · principalHasEnded · m': {
    ended: ['src/server/http-api.test.ts', 'says whom the questions of a plan and of a workflow reach besides the owner, as the run reads it'],
    live: ['src/server/http-api.test.ts', 'says whom the questions of a plan and of a workflow reach besides the owner, as the run reads it'],
  },
  'src/core/plan-stamp.ts · workflowAsksWith · principalHasEnded · own': {
    ended: ['src/server/http-api.test.ts', 'says whom the questions of a plan and of a workflow reach besides the owner, as the run reads it'],
    live: ['src/server/http-api.test.ts', 'says whom the questions of a plan and of a workflow reach besides the owner, as the run reads it'],
  },
  "src/core/workflow-takeover.ts · workflowTakeoverOf · principalHasEnded · { kind: 'mandate', email, mandateId: m.id }": {
    ended: ['src/core/workflow-takeover.test.ts', 'the preview names each mark with its role and end'],
    live: ['src/core/workflow-takeover.test.ts', 'mixed: a live creator and an ended editor — available, and both marks are covered and recorded'],
  },
  'src/server/http-api.ts · _workflowAuthorEnded · principalHasEnded · author': {
    ended: ['src/server/http-api.test.ts', "says whether the workflow a schedule runs is one whose person's access ended: not where it lives, not where it was taken over"],
    live: ['src/server/http-api.test.ts', "says whether the workflow a schedule runs is one whose person's access ended: not where it lives, not where it was taken over"],
  },
  'src/server/http-api.ts · _beganMandateChange · principalHasEnded · principal': {
    ended: ['src/server/mandate-refused-trail.test.ts', "a revoke that lands while a change's body is still arriving: the change is refused, and no row after the revoke"],
    live: ['src/server/mandate-refused-trail.test.ts', 'a change whose outcome row cannot be written: the attempt row stands, and the failure is logged'],
  },
  'src/core/worker-loop.ts · #stopIfStarterEnded · #planHasEnded · entry': {
    ended: ['src/core/worker-loop.test.ts', 'access that ends between the dispatch and the turn stops the run before the provider'],
    live: ['src/core/worker-loop.test.ts', 'runs a mandate-changed agent trigger once the owner has stamped it again'],
  },
  'src/core/worker-loop.ts · stopEndedStarters · #planHasEnded · active': {
    ended: ['src/core/worker-loop.test.ts', 'the sweep stops a scheduled run of the plan when the access ends; who may stop it stays the starter'],
    live: ['src/core/worker-loop.test.ts', 'control: the sweep leaves a scheduled run of the owner\'s plan alone, and it is the owner\'s'],
  },
  'src/core/worker-loop.ts · #runFramed · #planHasEnded · entry': {
    ended: ['src/core/worker-loop.test.ts', '255-e: after the grant the plan was set up under ended, the pickup of its answer makes no run and no retry'],
    live: ['src/core/worker-loop.test.ts', 'runs a mandate-changed agent trigger once the owner has stamped it again'],
  },
  'src/core/worker-loop.ts · dispatch · #stopIfStarterEnded · entry': {
    ended: ['src/core/worker-loop.test.ts', 'a mandate\'s test run of a run_workflow proposal whose grant ended before it started runs no step (§3.13 B8)'],
    live: ['src/core/worker-loop.test.ts', 'the same plan, stamped by the owner and fired by the schedule, runs its steps for the mandate with the lock\'s tools'],
  },
  'src/core/worker-loop.ts · executeStandard · #stopIfStarterEnded · active': {
    ended: ['src/core/worker-loop.test.ts', 'a run whose starter\'s grant is ended by the time its turn starts, is stopped before the provider (§3.13 B8)'],
    live: ['src/core/worker-loop.test.ts', 'a run whose starter\'s grant is still live, runs (§3.13 B8)'],
  },
  'src/core/worker-loop.ts · planEnded · #planHasEnded · entry': {
    ended: ['src/core/workflow-ended-mid-run-worker.test.ts', 'is recorded as the stop for that end: the plan pauses and keeps its schedule'],
    live: ['src/core/workflow-ended-mid-run-worker.test.ts', 'control: the same error while every member is live is a failure, not that stop'],
  },
  'src/core/worker-loop.ts · executeWatch · #stopIfStarterEnded · stopEntry': {
    ended: ['src/core/worker-loop.test.ts', 'a watch whose starter\'s grant ended before its analysis is stopped before the provider (§3.13 B8)'],
    live: ['src/core/worker-loop.test.ts', 'SECURITY: the watch analysis run suppresses ALL tools (untrusted page content cannot reach a tool)'],
  },
  'src/orchestrator/runner.ts · runManifest · sourceRefusal · options.source': {
    ended: ['src/orchestrator/workflow-author-liveness.test.ts', 'the owner\'s chat does not run it once that mandate\'s grant ended, and no step reaches the provider'],
    live: ['src/orchestrator/workflow-author-liveness.test.ts', 'the owner\'s chat runs a workflow a live mandate made'],
  },
  'src/orchestrator/runner.ts · stopForEndedAuthor · authorRefusal · saved': {
    ended: ['src/orchestrator/workflow-author-liveness.test.ts', 'the owner\'s chat: B\'s grant ends during step one, step two never reaches the provider'],
    live: ['src/orchestrator/workflow-author-liveness.test.ts', 'a live author\'s run goes ahead (control)'],
  },
  'src/orchestrator/runner.ts · executeStep · stopForEndedAuthor · options': {
    ended: ['src/orchestrator/workflow-author-liveness.test.ts', 'the library\'s run (runSavedWorkflow): the same end'],
    live: ['src/orchestrator/workflow-author-liveness.test.ts', 'runs it while the grant lives'],
  },
  'src/core/bulk-ledger.ts · plannerHasEnded · grantHasEnded · row.mandate_id': {
    ended: ['src/core/bulk-mandate-end.test.ts', 'withdraws an unapproved run of an ended grant, and only that'],
    live: ['src/core/bulk-mandate-end.test.ts', 'leaves a live grant\'s run to be started'],
  },
  'src/core/plan-stamp.ts · stampEntriesFor · principalHasEnded · planOf': {
    ended: ['src/core/member-connection.test.ts', 'lists only the connections the plan\'s mandate made under its access now'],
    live: ['src/core/plan-stamp.test.ts', 'lists what a run may use, as listed, with the provider and the account'],
  },
  'src/core/plan-stamp.ts · stampListState · principalHasEnded · planOf': {
    ended: ['src/core/plan-stamp.test.ts', 'once the mandate\'s access ended, every entry waits and the list says ended'],
    live: ['src/core/plan-stamp.test.ts', 'a connection made since the stamp is new; nothing stored and nothing new shows nothing'],
  },
  'src/core/profile-secret-view.ts · releaseState · grantHasEnded · given.mandateId': {
    ended: ['src/core/profile-secret-view.test.ts', 'ends with the grant: once it is no longer live, not even the owner\'s run reads it'],
    live: ['src/core/profile-secret-view.test.ts', 'control: once released to it, a profile a mandate wrote gets the owner\'s name'],
  },
  'src/core/profile-secret-view.ts · connectionWaits · grantHasEnded · mandateId': {
    ended: ['src/tools/builtin/api-setup-adopt.test.ts', 'a mandate connection waits once its mandate is no longer active'],
    live: ['src/tools/builtin/api-setup-adopt.test.ts', 'does not wait while its mandate is active'],
  },
  'src/core/profile-secret-view.ts · memberConnectionReader · principalHasEnded · reader': {
    ended: ['src/core/member-connection.test.ts', 'write: not once that grant has ended, not without ends, not another author'],
    live: ['src/core/member-connection.test.ts', 'write: the profile\'s author under a grant live now, also a later grant of the same address'],
  },
  'src/core/person-erasure.ts · collect · grantHasEnded · g': {
    ended: ['src/core/person-erasure.test.ts', 'gives the plans that name the person, as someone with access, a pseudonym'],
    live: ['src/core/person-erasure.test.ts', 'refuses, preview and erase, while the person\'s access is live'],
  },
  'src/core/prompt-store.ts · expireEndedMandates · grantHasEnded · row.mandate_id': {
    ended: ['src/core/prompt-store.test.ts', 'closes the pending questions of an ended grant and of a mandate that names none, and nothing else'],
    live: ['src/core/prompt-store.test.ts', 'closes the pending questions of an ended grant and of a mandate that names none, and nothing else'],
  },
  'src/core/worker-loop.ts · executeStandard · principalHasEnded · asker': {
    ended: ['src/core/worker-loop.test.ts', '255-e twin: a mandate\'s answer from before v60 names no grant and is let go the same way'],
    live: ['src/core/worker-loop.test.ts', '255-d: the run that picks up a mandate\'s answer after a restart runs under the mandate, never as a hand run'],
  },
  'src/integrations/push/web-push-channel.ts · grantState · grantHasEnded · mandateId': {
    ended: ['src/integrations/push/web-push-channel.test.ts', 'refuses a mandate whose grant has already ended, or whose end was never recorded'],
    live: ['src/integrations/push/web-push-channel.test.ts', 'reaches a live mandate\'s device, and after the grant ended neither reaches nor keeps it'],
  },
  'src/server/http-api.ts · _handleRequest · principalHasEnded · session.principal': {
    ended: ['src/server/http-api.test.ts', 'refuses a revoked mandate with 403 and the code the browser logs out on'],
    live: ['src/server/http-api.test.ts', 'reads the mandate the Web UI minted into the session as the request principal'],
  },
  'src/server/http-api.ts · mayStillConnect · grantHasEnded · by.mandateId': {
    ended: ['src/server/http-api.test.ts', 'stores nothing when the mandate ended during the exchange'],
    live: ['src/server/http-api.test.ts', 'stamps a mandate\'s consent with the mandate and its id'],
  },
  'src/tools/builtin/api-setup.ts · handler · grantHasEnded · request.mandateId': {
    ended: ['src/tools/builtin/api-setup-release.test.ts', 'is refused once the mandate that asked is no longer active: its release could never be read'],
    live: ['src/tools/builtin/api-setup-release.test.ts', 'asks the person, naming the profile, its author, every host and the name, and records the release'],
  },
  'src/tools/builtin/api-setup.ts · handler · grantHasEnded · request.mandateId #2': {
    ended: ['src/tools/builtin/api-setup-release.test.ts', 'records nothing when the mandate that asked ended while the question was open'],
    live: ['src/tools/builtin/api-setup-release.test.ts', 'keeps the answer when only what the engine rewrites changed while the question was open'],
  },
  'src/tools/builtin/api-setup.ts · releaseRequestsNote · grantHasEnded · r.mandateId': {
    ended: ['src/tools/builtin/api-setup-release.test.ts', 'the owner hears of an open request in every answer, while the mandate that asked is active'],
    live: ['src/tools/builtin/api-setup-release.test.ts', 'the owner hears of an open request in every answer, while the mandate that asked is active'],
  },
  'src/server/http-api.ts · #stampPlanOf · _workflowAuthorEnded · plan.workflowMember': {
    ended: ['src/server/http-api.test.ts', "says whether the workflow a schedule runs is one whose person's access ended: not where it lives, not where it was taken over"],
    live: ['src/server/http-api.test.ts', "says whether the workflow a schedule runs is one whose person's access ended: not where it lives, not where it was taken over"],
  },
  'src/server/http-api.ts · #stampListShown · _workflowAuthorEnded · wf': {
    ended: ['src/server/http-api.test.ts', 'GET /api/triggers says on which side a member whose access ended sits'],
    live: ['src/server/http-api.test.ts', 'GET /api/triggers says on which side a member whose access ended sits'],
  },
  'src/server/http-api.ts · GET /api/workflows/library · _workflowAuthorEnded · runAs': {
    ended: ['src/server/http-api.test.ts', 'lists whom each workflow runs as for the owner, and whether that person\'s access ended'],
    live: ['src/server/http-api.test.ts', 'reads the paused plans once per list and only when a listed workflow has ended, and a failed read counts none instead of failing the list'],
  },
};

/**
 * The names a store of ends answers by (`isLive` and the adapters around it). Called anywhere but in
 * the arguments of a gate, such a call decides on its own whether a grant has ended, with its own
 * default for a missing store: the second test finds it. `liveIn` (mandate-ends.ts) is the one place
 * that turns a store into the function a gate takes.
 */
const LIVENESS = new Set(['isLive', 'isMandateLive', 'mandateLive', '_mandateLive']);

/**
 * The store's reads of an end itself (`MandateEnds.endRow`, `endOf`). A call of them on a store
 * (`ends.endRow(id)`) is counted like a liveness call; a bare `endRow()` is another function's own
 * name (the CSV reader's row end), so only the method form counts.
 */
const END_READS = new Set(['endRow', 'endOf']);

/**
 * The adapter itself: `liveIn(ends)` is the function a gate takes; `liveIn(ends)(id)` asks on its
 * own. That call is counted, unless it is the whole of a function named as a liveness name
 * (`const isLive = (id) => liveIn(ends)(id)`): such a function is the adapter under another name,
 * and its own calls are counted by that name.
 */
const ADAPTER = 'liveIn';

/** Where the rule itself is written: the store of ends, and the predicate. */
const LIVENESS_HOME = new Set(['src/core/mandate-ends.ts', 'src/core/request-principal.ts']);

/**
 * Calls of those names that ask something else than a grant, by `<file> · <where> · <callee>`, with
 * what they ask.
 */
const NOT_A_GRANT: Readonly<Record<string, string>> = {
  'src/core/bulk-ledger.ts · deadReads · triggers.isLive': 'whether a preview trigger still fires',
  'src/core/workspace-rel.ts · workspaceBase · isLive': 'whether a workspace anchor is still open',
  'src/core/workspace-rel.ts · sidecarBase · isLive': 'whether a workspace anchor is still open',
  // Whether engine.db holds a connection id, so a pre-engine.db profile file is a copy: the cleanup
  // deletes on it, and no access is granted or refused from it.
  'src/core/flat-file-cleanup.ts · isLive · store?.isLive': 'whether engine.db holds a connection id, to judge a leftover profile file a copy: no decision on access',
  // These three each let one call through, by function and call text: a second `ends.endRow` call in
  // the same function fails as `twice`, another receiver or `endOf` as unnamed. A grant decision there
  // (`#gatePause` sits right before `if (ended)`) asks through a gate, never here.
  'src/core/engine.ts · endOf · ends.endRow': 'when a member\'s grant ended, to pause its plan: a proof of an end, stricter than liveness',
  'src/core/worker-loop.ts · #gatePause · ends.endRow': 'when a member\'s grant ended, to pause its plan: a proof of an end, stricter than liveness',
  'src/core/worker-loop.ts · #pauseForStop · ends.endRow': 'when a member\'s grant ended, to pause its plan: a proof of an end, stricter than liveness',
  // Not whether the grant still lets anyone in (the erasure asks that through the gate above), only
  // whether a revoke is already recorded, so the preview counts only the grants the erasure ends.
  'src/core/person-erasure.ts · collect · deps.grants?.endRow': 'whether a revoke is already recorded, for the count of grants an erasure ends: no decision on access',
};

/**
 * The calls of the liveness names in one source text that are not the whole of a function handed to a
 * gate as an argument. Only a function that passes its parameters on and does nothing else counts as
 * handed on: `(m) => ends?.isLive(m) ?? true` decides on its own, and is reported.
 */
function passesOn(fn: ts.ArrowFunction | ts.FunctionExpression, node: ts.Node): boolean {
  const body = fn.body;
  const whole = body === node
    || (ts.isBlock(body) && body.statements.length === 1 && ts.isReturnStatement(body.statements[0]!) && body.statements[0].expression === node);
  if (!whole || !ts.isCallExpression(node)) return false;
  // The store asked is named, `this`, or a field of `this`: `(ends ?? always).isLive(m)` brings a default of its own.
  const callee = node.expression;
  const receiver = ts.isPropertyAccessExpression(callee) ? callee.expression : undefined;
  const named = (e: ts.Expression): boolean => ts.isIdentifier(e) || e.kind === ts.SyntaxKind.ThisKeyword
    || (ts.isPropertyAccessExpression(e) && e.expression.kind === ts.SyntaxKind.ThisKeyword);
  if (receiver !== undefined && !named(receiver)) return false;
  const params = fn.parameters.map((p) => p.name.getText());
  return node.arguments.length === params.length && node.arguments.every((arg, i) => ts.isIdentifier(arg) && arg.text === params[i]);
}

function directLiveness(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const handedToGate = (node: ts.Node): boolean => {
    for (let a: ts.Node | undefined = node.parent; a !== undefined && !ts.isSourceFile(a); a = a.parent) {
      if (ts.isArrowFunction(a) || ts.isFunctionExpression(a)) {
        const call = a.parent;
        const toGate = ts.isCallExpression(call) && call.arguments.includes(a) && ts.isIdentifier(call.expression) && Object.hasOwn(GATES, call.expression.text);
        return toGate && passesOn(a, node);
      }
      if (ts.isFunctionDeclaration(a) || ts.isMethodDeclaration(a) || ts.isGetAccessor(a)) return false;
    }
    return false;
  };
  // `liveIn(ends)(id)` as the whole of a function that passes its parameters on, under a liveness name.
  const namedAdapter = (node: ts.CallExpression): boolean => {
    for (let a: ts.Node | undefined = node.parent; a !== undefined && !ts.isSourceFile(a); a = a.parent) {
      if (ts.isArrowFunction(a) || ts.isFunctionExpression(a) || ts.isMethodDeclaration(a) || ts.isFunctionDeclaration(a)) {
        const body = a.body;
        const whole = body === node
          || (body !== undefined && ts.isBlock(body) && body.statements.length === 1 && ts.isReturnStatement(body.statements[0]!) && body.statements[0].expression === node);
        const params = a.parameters.map((p) => p.name.getText(sf));
        const passes = node.arguments.length === params.length && node.arguments.every((arg, i) => ts.isIdentifier(arg) && arg.text === params[i]);
        const holder = ts.isArrowFunction(a) || ts.isFunctionExpression(a) ? a.parent : a;
        const named = (ts.isMethodDeclaration(holder) || ts.isFunctionDeclaration(holder) || ts.isVariableDeclaration(holder)
          || ts.isPropertyAssignment(holder) || ts.isPropertyDeclaration(holder) || ts.isParameter(holder)) && holder.name !== undefined
          ? holder.name.getText(sf) : undefined;
        return whole && passes && named !== undefined && LIVENESS.has(named);
      }
    }
    return false;
  };
  const visit = (node: ts.Node, where: string | undefined): void => {
    let here = where;
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isGetAccessor(node)) && node.name) here = node.name.getText(sf);
    else if ((ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) && node.initializer
      && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) here = node.name.getText(sf);
    if (ts.isCallExpression(node)) {
      const e = node.expression;
      const name = ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : undefined;
      const endRead = name !== undefined && END_READS.has(name) && ts.isPropertyAccessExpression(e);
      if (name !== undefined && (LIVENESS.has(name) || endRead) && !handedToGate(node)) {
        found.push(`${file} · ${here ?? '(top level)'} · ${e.getText(sf).replace(/\s+/g, '')}`);
      }
      if (ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === ADAPTER && !handedToGate(node) && !namedAdapter(node)) {
        found.push(`${file} · ${here ?? '(top level)'} · ${ADAPTER}(…)`);
      }
    }
    ts.forEachChild(node, (child) => visit(child, here));
  };
  visit(sf, undefined);
  return found;
}

/** Whether a source text may hold a call the scan counts: a liveness name, the adapter, or an end read. */
function mayAsk(text: string): boolean {
  return [...LIVENESS, ADAPTER, ...END_READS].some((n) => text.includes(n));
}

function directLivenessInTree(): string[] {
  return sourceFiles(join(ROOT, 'src')).flatMap((path) => {
    const file = relative(ROOT, path);
    if (LIVENESS_HOME.has(file)) return [];
    const text = readFileSync(path, 'utf8');
    return mayAsk(text) ? directLiveness(file, text) : [];
  });
}

interface Site { key: string; line: number }

/**
 * The route a handler belongs to: the handler is an argument of a registration call whose string
 * arguments name the method and the path (`parseDynamicRoute('user', 'POST', '/api/x', handler)`,
 * `addStatic('user', 'GET /api/x', handler)`).
 */
function routeOf(node: ts.Node): string | undefined {
  const call = node.parent;
  if (!(ts.isArrowFunction(node) || ts.isFunctionExpression(node)) || !call || !ts.isCallExpression(call) || !call.arguments.includes(node as ts.Expression)) return undefined;
  const parts = call.arguments.filter(ts.isStringLiteral).map((a) => a.text).filter((t) => /^(GET|POST|PUT|PATCH|DELETE|HEAD)\b|^\//.test(t));
  return parts.some((t) => t.includes('/')) ? parts.join(' ') : undefined;
}

/**
 * The calls of the gates in one source text, and every other use of their names. Another use (an
 * alias, the function handed on as a value, a call through a literal name like `x['name']`) would ask without a call
 * this scan can name, so it is reported, not skipped.
 */
function scan(file: string, text: string): { sites: Site[]; otherUses: string[] } {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const sites: Site[] = [];
  const otherUses: string[] = [];
  const visit = (node: ts.Node, where: string | undefined): void => {
    let here = where;
    const route = routeOf(node);
    if (route !== undefined) here = route;
    else if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isGetAccessor(node)) && node.name) here = node.name.getText(sf);
    else if (ts.isVariableDeclaration(node) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) here = node.name.getText(sf);
    else if (ts.isPropertyAssignment(node) && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) here = node.name.getText(sf);
    const line = (): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    const site = (name: string, call: ts.CallExpression): void => {
      // The predicate asks `grantHasEnded` for a mandate where both are defined: that is the rule itself.
      if (here === PREDICATE && name === 'grantHasEnded' && file === GATES[PREDICATE]) return;
      const first = call.arguments[0]?.getText(sf).replace(/\s+/g, ' ') ?? '';
      const key = `${file} · ${here ?? '(top level)'} · ${name} · ${first}`;
      // The same call twice in one function: the second and later are numbered in source order.
      const n = sites.filter((s) => s.key === key || s.key.startsWith(`${key} #`)).length;
      sites.push({ key: n === 0 ? key : `${key} #${n + 1}`, line: line() });
    };
    if ((ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) && Object.hasOwn(GATES, node.text)) {
      const name = node.text;
      const parent = node.parent;
      const declared = (ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent)) && parent.name === node && file === GATES[name];
      if (declared) {
        // The definition.
      } else if (ts.isIdentifier(node) && ts.isCallExpression(parent) && parent.expression === node) {
        site(name, parent);
      } else if (ts.isPropertyAccessExpression(parent) && parent.name === node
        && parent.expression.kind === ts.SyntaxKind.ThisKeyword && ts.isCallExpression(parent.parent) && parent.parent.expression === parent) {
        site(name, parent.parent);
      } else if (ts.isImportSpecifier(parent) && parent.propertyName === undefined) {
        // `import { principalHasEnded }`: the name itself, used below as calls.
      } else {
        otherUses.push(`${file}:${line()}`);
      }
    }
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && Object.hasOwn(GATES, node.text) && ts.isElementAccessExpression(node.parent)) {
      otherUses.push(`${file}:${line()}`);
    }
    ts.forEachChild(node, (child) => visit(child, here));
  };
  visit(sf, undefined);
  return { sites, otherUses };
}

const isTest = (e: ts.Expression): boolean => ts.isIdentifier(e) && (e.text === 'it' || e.text === 'test');
const isBlock = (e: ts.Expression): boolean => ts.isIdentifier(e) && (e.text === 'it' || e.text === 'test' || e.text === 'describe');

/** `describe.skip(…)`, `it.todo(…)`, `describe.skipIf(c)(…)`, `describe.runIf(c)(…)`: what is inside may not run. */
function mayNotRun(call: ts.CallExpression): boolean {
  // The modifiers between `describe`/`it`/`test` and the call, also through `.each(…)` and `.skipIf(c)`.
  let e: ts.Expression = call.expression;
  const modifiers: string[] = [];
  for (;;) {
    if (ts.isCallExpression(e)) e = e.expression;
    else if (ts.isPropertyAccessExpression(e)) { modifiers.push(e.name.text); e = e.expression; } else break;
  }
  if (!isBlock(e)) return false;
  if (modifiers.some((m) => ['skip', 'todo', 'skipIf', 'runIf'].includes(m))) return true;
  // `it('t', { skip: true }, fn)`: the options form.
  const options = call.arguments[1];
  return options !== undefined && ts.isObjectLiteralExpression(options) && options.properties.some((p) =>
    ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && ['skip', 'todo'].includes(p.name.text) && p.initializer.kind !== ts.SyntaxKind.FalseKeyword);
}
const literal = (e: ts.Expression | undefined): string | undefined =>
  e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) ? e.text : undefined;

/**
 * The titles of the tests in a test file, as the strings they are: the first argument of each
 * `it(…)` / `test(…)`, and for `it.each([[…], …])(title, …)` the title with each row's first cell in
 * place of its `%s`. Nothing under a skip, a todo or a run condition counts.
 */
function testTitles(file: string): string[] {
  return titlesOf(readFileSync(join(ROOT, file), 'utf8'));
}

function titlesOf(text: string): string[] {
  const sf = ts.createSourceFile('titles.test.ts', text, ts.ScriptTarget.Latest, true);
  const titles: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && mayNotRun(node)) return;
    if (ts.isCallExpression(node)) {
      const title = literal(node.arguments[0]);
      if (title !== undefined && isTest(node.expression)) titles.push(title);
      const each = node.expression;
      if (title !== undefined && ts.isCallExpression(each) && ts.isPropertyAccessExpression(each.expression)
        && isTest(each.expression.expression) && each.expression.name.text === 'each') {
        let table = each.arguments[0];
        while (table && (ts.isAsExpression(table) || ts.isParenthesizedExpression(table))) table = table.expression;
        if (table && ts.isArrayLiteralExpression(table)) {
          for (const row of table.elements) {
            const cell = ts.isArrayLiteralExpression(row) ? literal(row.elements[0]) : literal(row);
            if (cell !== undefined) titles.push(title.replace('%s', cell));
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return titles;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|mts|cts|tsx)$/.test(path) && !/\.test\.\w+$/.test(path) && !/\.d\.\w+$/.test(path) ? [path] : [];
  });
}

function scanTree(): { sites: Site[]; otherUses: string[]; files: number } {
  const sites: Site[] = [];
  const otherUses: string[] = [];
  let files = 0;
  for (const path of sourceFiles(join(ROOT, 'src'))) {
    const text = readFileSync(path, 'utf8');
    files++;
    if (!Object.keys(GATES).some((name) => text.includes(name))) continue;
    const found = scan(relative(ROOT, path), text);
    sites.push(...found.sites);
    otherUses.push(...found.otherUses);
  }
  return { sites, otherUses, files };
}

describe('every call that asks whether an access has ended', () => {
  it('is named in the list, and every name in the list is still a place', () => {
    const { sites, otherUses } = scanTree();
    const keys = sites.map((s) => s.key);
    const unnamed = sites.filter((s) => !Object.hasOwn(SITES, s.key)).map((s) => `${s.key} (line ${s.line})`);
    const gone = Object.keys(SITES).filter((k) => !keys.includes(k));
    const twice = keys.filter((k, i) => keys.indexOf(k) !== i);
    expect({ unnamed, gone, twice, otherUses }).toEqual({ unnamed: [], gone: [], twice: [], otherUses: [] });
  });

  it.each(Object.entries(SITES))('%s names a test for an ended access and one for a live access, and both exist', (_key, { ended, live }) => {
    for (const [file, title] of [ended, live]) {
      expect(testTitles(file).some((t) => t.includes(title)), `${file} has no test titled "${title}"`).toBe(true);
    }
  });

  it('asks a store of ends only through a gate, outside the calls that ask something else', () => {
    const direct = directLivenessInTree();
    const unnamed = direct.filter((k) => !Object.hasOwn(NOT_A_GRANT, k));
    const gone = Object.keys(NOT_A_GRANT).filter((k) => !direct.includes(k));
    // A second call under a listed name is a call the list has not looked at.
    const twice = direct.filter((k, i) => direct.indexOf(k) !== i);
    expect({ unnamed, gone, twice }).toEqual({ unnamed: [], gone: [], twice: [] });
  });
});

describe('the scan the list is held against', () => {
  it('reads the source tree, and finds each gate where it is defined', () => {
    const { files } = scanTree();
    expect(files).toBeGreaterThan(100);
    for (const [name, file] of Object.entries(GATES)) {
      const text = readFileSync(join(ROOT, file), 'utf8');
      // A private method (`#name`, or `private name` in a class), else an exported function.
      const defined = name.startsWith('#') ? `  ${name}(` : new RegExp(`^(export function |  private )${name}\\(`, 'm');
      expect(text, `${file} defines no ${name}`).toMatch(defined);
    }
    // A file left out of the second scan holds the rule itself, and nothing else is left out.
    for (const file of LIVENESS_HOME) {
      expect(readFileSync(join(ROOT, file), 'utf8'), `${file} is left out of the scan but defines neither the store of ends nor the predicate`)
        .toMatch(/^export (class MandateEnds\b|function principalHasEnded\()/m);
    }
  });

  it('names a call by its function, by its route inside a route handler, by its gate and by its first argument', () => {
    const text = [
      `import { ${PREDICATE} } from './request-principal.js';`,
      `function gate(p) { return ${PREDICATE}(p, live); }`,
      'class Api {',
      '  register() {',
      `    this.routes.push(parseDynamicRoute('user', 'POST', '/api/x/:id/run', async (req) => { if (${PREDICATE}(req.who, live)) return; }));`,
      `    this.addStatic('user', 'GET /api/y', async (req) => ${PREDICATE}(req.viewer, live));`,
      `    const inner = () => ${PREDICATE}(\n      other,\n      live);`,
      '    this.#planHasEnded(entry);',
      '    return sourceRefusal(source, 0);',
      '    this._workflowAuthorEnded(author);',
      '    other._workflowAuthorEnded(author);',
      '  }',
      '}',
      `${PREDICATE}(top, live);`,
    ].join('\n');
    expect(scan('src/x.ts', text)).toEqual({
      sites: [
        { key: `src/x.ts · gate · ${PREDICATE} · p`, line: 2 },
        { key: `src/x.ts · POST /api/x/:id/run · ${PREDICATE} · req.who`, line: 5 },
        { key: `src/x.ts · GET /api/y · ${PREDICATE} · req.viewer`, line: 6 },
        { key: `src/x.ts · inner · ${PREDICATE} · other`, line: 7 },
        { key: 'src/x.ts · register · #planHasEnded · entry', line: 10 },
        { key: 'src/x.ts · register · sourceRefusal · source', line: 11 },
        { key: 'src/x.ts · register · _workflowAuthorEnded · author', line: 12 },
        { key: `src/x.ts · (top level) · ${PREDICATE} · top`, line: 16 },
      ],
      // Only `this.<name>(…)` is a call the scan can name; on another object it is reported.
      otherUses: ['src/x.ts:13'],
    });
  });

  it('finds a store of ends asked outside a gate, or by a function handed to a gate that does more than pass it on', () => {
    const text = [
      'const a = grantHasEnded(id, (m) => ends.isLive(m));',
      `const b = ${PREDICATE}(p, function (m) { return this._mandateLive(m); });`,
      'function decide(id) { return ends?.isLive(id) ?? true; }',
      'const adapter = (id) => store.isMandateLive(id);',
      `const c = ${PREDICATE}(p, (m) => helper(() => ends.isLive(m)));`,
      'isLive(x);',
      'const d = grantHasEnded(id, (m) => ends?.isLive(m) ?? true);',
      'const e = grantHasEnded(id, (m) => ends.isLive(m) || owner);',
      'const f = grantHasEnded(id, (m) => ends.isLive(other));',
      'const g = grantHasEnded(id, (m) => { log(m); return ends.isLive(m); });',
      'const h = grantHasEnded(id, (m) => (ends ?? always).isLive(m));',
      'const i = grantHasEnded(id, (m) => this.ends.isLive(m));',
    ].join('\n');
    expect(directLiveness('src/z.ts', text)).toEqual([
      'src/z.ts · decide · ends?.isLive',
      'src/z.ts · adapter · store.isMandateLive',
      'src/z.ts · (top level) · ends.isLive',
      'src/z.ts · (top level) · isLive',
      'src/z.ts · (top level) · ends?.isLive',
      'src/z.ts · (top level) · ends.isLive',
      'src/z.ts · (top level) · ends.isLive',
      'src/z.ts · (top level) · ends.isLive',
      'src/z.ts · (top level) · (ends??always).isLive',
    ]);
  });

  it('finds the adapter called on its own and a store\'s read of an end, and lets the adapter under a liveness name be', () => {
    const text = [
      'if (!liveIn(ends)(id)) refuse();',
      'const ok = grantHasEnded(id, liveIn(ends));',
      'const isLive = (id) => liveIn(ends)(id);',
      'const alive = (id) => liveIn(ends)(id);',
      'const isMandateLive = (id) => liveIn(ends)(id) || owner;',
      'class A { _mandateLive(id) { return liveIn(this.ends)(id); } }',
      'function plan(isLive = (id) => liveIn(ends)(id)) {}',
      'const row = ends.endRow(id);',
      'const at = store.endOf(id);',
      'endRow();',
      'const z = grantHasEnded(id, (m) => liveIn(ends)(m));',
      'const mandateLive = () => liveIn(ends)(fixed);',
    ].join('\n');
    expect(directLiveness('src/z.ts', text)).toEqual([
      'src/z.ts · (top level) · liveIn(…)',
      'src/z.ts · alive · liveIn(…)',
      'src/z.ts · isMandateLive · liveIn(…)',
      'src/z.ts · (top level) · ends.endRow',
      'src/z.ts · (top level) · store.endOf',
      'src/z.ts · mandateLive · liveIn(…)',
    ]);
    // A file that holds only the adapter, or only an end read, is read by the tree scan too.
    expect(mayAsk(readFileSync(join(ROOT, 'src/tools/builtin/api-setup.ts'), 'utf8'))).toBe(true);
    expect(mayAsk('const f = liveIn(ends);')).toBe(true);
    expect(mayAsk('x.endOf(id);')).toBe(true);
    expect(mayAsk('const y = 1;')).toBe(false);
  });

  it('reads a test title as the string it is, also from an it.each table, and not under a skip', () => {
    expect(testTitles('src/core/principal-ended-sites.test.ts')).toContain('reads a test title as the string it is, also from an it.each table, and not under a skip');
    expect(testTitles('src/core/worker-loop.test.ts')).toEqual(expect.arrayContaining([
      'a run whose starter\'s grant is ended by the time its turn starts, is stopped before the provider (§3.13 B8)',
      'a run whose starter\'s grant is still live, runs (§3.13 B8)',
    ]));
    expect(testTitles('src/core/worker-loop.test.ts')).not.toContain('a run whose starter\'s grant is %s (§3.13 B8)');
    expect(titlesOf([
      "it('runs', () => {});",
      "describe.skip('off', () => { it('skipped in a block', () => {}); });",
      "describe.skipIf(ci)('maybe', () => { it('skipped by a condition', () => {}); });",
      "it.skip('skipped itself', () => {});",
      "it.todo('not written');",
      "describe.skip.each([['a']])('row %s', () => { it('skipped in a table block', () => {}); });",
      "it('skipped by its options', { skip: true }, () => {});",
      "it('runs with options', { timeout: 5 }, () => {});",
    ].join('\n'))).toEqual(['runs', 'runs with options']);
  });

  it('reports a gate used other than by a call: an alias, a value handed on, a computed name, a call not on this', () => {
    const text = [
      `import { ${PREDICATE} as ended } from './request-principal.js';`,
      `const f = ${PREDICATE};`,
      `members.some(${PREDICATE});`,
      `rp['${PREDICATE}'](p, live);`,
      'other.#planHasEnded(entry);',
      'const g = this.#stopIfStarterEnded;',
    ].join('\n');
    expect(scan('src/y.ts', text).otherUses).toEqual(['src/y.ts:1', 'src/y.ts:2', 'src/y.ts:3', 'src/y.ts:4', 'src/y.ts:5', 'src/y.ts:6']);
  });
});
