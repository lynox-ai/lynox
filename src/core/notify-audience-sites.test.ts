/**
 * Census of the places in `src/` that hand a notification on: every call whose RESOLVED signature
 * takes a `NotificationMessage` (the router's `notify` and `sendTo`, a channel's `send`, and every
 * function a caller passes a message through). The router has no default reader: a message that
 * names no `audience` reaches every device of the instance, the owner's and every live grant's.
 * So every place says whom its message is for:
 *  - `audience`: the TYPE of what it hands over has an `audience` that is neither optional nor
 *    possibly undefined, in every member of a union;
 *  - `passes through`: it hands on a parameter of the function it sits in, whose own callers are
 *    places in turn;
 *  - `broadcast`: it names none on purpose, because every reader of the instance is to read the
 *    same sentence. Such a place stands here with its reason.
 * The census fails both ways: a place not in the list, a listed place that is gone, and a listed
 * place that no longer names what the list says.
 *
 * A place is told by file, function and how it names its reader, not by line: two places in one
 * function that trade how they name it, or a broadcast that takes another's place, read the same.
 *
 * What it does not see: a generic parameter inferred from a fresh object literal (its `audience` is
 * the literal's own); a message whose `audience` is removed after the place read its type
 * (`delete`, a looser alias), a cast on what a place hands over (believed by the type checker), a
 * call that does not resolve to such a signature (`any`, `Reflect`), and code outside the program.
 */
import { describe, it, expect } from 'vitest';
import ts from 'typescript';
import { join, relative } from 'node:path';

const ROOT = join(import.meta.dirname, '..', '..');

type Names = 'audience' | 'passes through' | 'broadcast';
interface Site { file: string; fn: string; names: Names | 'nothing'; why?: string }

/** Every place in src that hands a notification on, and whom it is for; a helper that takes one (`copy`, `Object.freeze`) counts too. */
const SITES: readonly Site[] = [
  { file: 'core/approval-notice.ts', fn: 'notify', names: 'passes through' },
  { file: 'core/approval-notice.ts', fn: '<top>', names: 'audience' },
  { file: 'core/approval-notice.ts', fn: '<top>', names: 'audience' },
  { file: 'core/approval-notice.ts', fn: 'sendRound', names: 'audience' },
  { file: 'core/approval-notice.ts', fn: 'sendRound', names: 'audience' },
  { file: 'core/approval-notice.ts', fn: 'sendRound', names: 'audience' },
  { file: 'core/approval-notice.ts', fn: 'sendRound', names: 'audience' },
  { file: 'core/engine.ts', fn: '_initIntegrations', names: 'audience' },
  // A store connection's erasure that failed, and the last local backup it costs: the owner's only.
  { file: 'core/erasure-notice.ts', fn: 'sendFailed', names: 'audience' },
  { file: 'core/erasure-notice.ts', fn: 'lastBackupGoes', names: 'audience' },
  { file: 'core/erasure-notice.ts', fn: 'notify', names: 'audience' },
  // An escalation's report is free text: the owner's devices only, on each of its four ways.
  { file: 'core/escalation.ts', fn: 'escalateToUser', names: 'audience' },
  { file: 'core/escalation.ts', fn: 'escalateToUser', names: 'audience' },
  { file: 'core/escalation.ts', fn: 'escalateToUser', names: 'audience' },
  { file: 'core/escalation.ts', fn: 'escalateToUser', names: 'audience' },
  { file: 'core/escalation.ts', fn: 'sendWakeup', names: 'passes through' },
  { file: 'core/notification-router.ts', fn: 'notify', names: 'passes through' },
  { file: 'core/notification-router.ts', fn: 'sendTo', names: 'passes through' },
  { file: 'core/worker-loop.ts', fn: 'executeReminder', names: 'audience' },
  { file: 'core/worker-loop.ts', fn: 'executeStandard', names: 'audience' },
  { file: 'core/worker-loop.ts', fn: 'executeStandard', names: 'audience' },
  { file: 'core/worker-loop.ts', fn: 'executeStandard', names: 'audience' },
  { file: 'core/worker-loop.ts', fn: 'executeStandard', names: 'audience' },
  { file: 'core/worker-loop.ts', fn: '#holdForLockedSlot', names: 'audience' },
  // A run the lynox team's off halted: the owner is told, once per turning off.
  { file: 'core/worker-loop.ts', fn: '#endOperatorStop', names: 'audience' },
  // A failed workflow run: the escalation is the owner's, and the person the run is for hears it
  // where they may read the plan.
  { file: 'core/worker-loop.ts', fn: 'executePipeline', names: 'audience' },
  // A watch's finding: the escalation is the owner's, and the person with access the watch is for
  // hears only that it found a change.
  { file: 'core/worker-loop.ts', fn: 'executeWatch', names: 'audience' },
  { file: 'core/worker-loop.ts', fn: '#notifyMemberEnd', names: 'audience' },
  { file: 'core/worker-loop.ts', fn: '#notifyMemberEnd', names: 'audience' },
  { file: 'core/worker-loop.ts', fn: 'notify', names: 'passes through' },
  // Every worker push: inside a test run by hand only what is addressed to mandates leaves.
  { file: 'core/worker-loop.ts', fn: '#notify', names: 'passes through' },
  // The one place a worker push reaches the router; a notice it says again keeps the caller's audience.
  { file: 'core/worker-loop.ts', fn: '#pushOut', names: 'passes through' },
  // A run a spending limit stopped after a step: to the owner, and to the mandate it ran for; each
  // as lynox's own notice, or, with lines of the run's own beside it, held back like a run's end.
  { file: 'core/worker-loop.ts', fn: '#recordLimitStop', names: 'audience' },
  { file: 'core/worker-loop.ts', fn: '#recordLimitStop', names: 'audience' },
  { file: 'core/worker-loop.ts', fn: '#recordLimitStop', names: 'audience' },
  { file: 'core/worker-loop.ts', fn: '#recordLimitStop', names: 'audience' },
  // A run that did not start: to the owner, and inside a run to the mandate it ran for; refused at
  // admission there is no run, so the owner alone.
  { file: 'core/worker-loop.ts', fn: '#recordNotRun', names: 'audience' },
  { file: 'core/worker-loop.ts', fn: '#recordNotRun', names: 'audience' },
  // A bulk halt told by reader: the owner's push keeps the way. Any other end goes by #notifyMemberEnd.
  { file: 'core/worker-loop.ts', fn: 'recordAndNotify', names: 'audience' },
  // A test run by hand: the end goes to its starter, as the standard path's end does.
  { file: 'core/worker-loop.ts', fn: 'recordAndNotify', names: 'audience' },
  // The bulk halt as every grant reads it: the fixed sentence, not the owner's way.
  { file: 'core/worker-loop.ts', fn: 'recordAndNotify', names: 'audience' },
  { file: 'core/worker-loop.ts', fn: '#runFramed', names: 'audience' },
  { file: 'core/worker-loop.ts', fn: '#runFramed', names: 'audience' },
  // An event's report: the owner, and the mandate that set the trigger up while its mark is whole
  // and not taken over (`eventMandate`), under the name the plan has for that person.
  { file: 'core/worker-loop.ts', fn: '#sayEvent', names: 'audience' },
  { file: 'core/worker-loop.ts', fn: '#sayEvent', names: 'audience' },
  // Only the owner stamps a workflow.
  { file: 'core/worker-loop.ts', fn: '#tellAwaitsStampOnce', names: 'audience' },
  { file: 'core/worker-loop.ts', fn: 'tick', names: 'audience' },
  // Only the owner confirms a plan: the consent reminder.
  { file: 'core/worker-loop.ts', fn: 'tick', names: 'audience' },
  // The paused-plan notice and the advance warning before a grant's end: the owner's (plan-pause.ts, `OwnerNotice`).
  { file: 'core/worker-loop.ts', fn: 'tick', names: 'audience' },
  { file: 'core/worker-loop.ts', fn: 'tick', names: 'audience' },
  { file: 'core/workflow-questions.ts', fn: '#notify', names: 'audience' },
  { file: 'core/workflow-questions.ts', fn: '#notify', names: 'audience' },
  { file: 'integrations/inbox/inbox-reminder-poller.ts', fn: 'tick', names: 'audience' },
  { file: 'integrations/inbox/notifier.ts', fn: 'notifyNewItem', names: 'audience' },
  { file: 'integrations/mail/escalation-mail-channel.ts', fn: 'send', names: 'passes through' },
  { file: 'integrations/push/web-push-channel.ts', fn: 'sendDetailed', names: 'passes through' },
  { file: 'integrations/push/web-push-channel.ts', fn: 'send', names: 'passes through' },
  { file: 'integrations/push/web-push-channel.ts', fn: 'subscriptionCount', names: 'passes through' },
  // The test push, counted and sent: each to their own devices, the owner's to the owner's.
  { file: 'server/http-api.ts', fn: '_registerRoutes', names: 'audience' },
  { file: 'server/http-api.ts', fn: '_registerRoutes', names: 'audience' },
];

/** The name of the function, method or arrow binding a node sits in. */
function enclosingFn(node: ts.Node): string {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isGetAccessor(n)) && n.name) return n.name.getText();
    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isVariableDeclaration(n.parent)) return n.parent.name.getText();
    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && (ts.isPropertyAssignment(n.parent) || ts.isPropertyDeclaration(n.parent))) return n.parent.name.getText();
  }
  return '<top>';
}

/** The places in `srcRoot` that hand a `NotificationMessage` (declared in `routerFile`) on. */
export function censusOf(program: ts.Program, srcRoot: string, routerFile: string): Site[] {
  const checker = program.getTypeChecker();
  const router = program.getSourceFile(routerFile);
  if (router === undefined) throw new Error(`no ${routerFile} in the program`);
  let messageSymbol: ts.Symbol | undefined;
  ts.forEachChild(router, (n) => {
    if (ts.isInterfaceDeclaration(n) && n.name.text === 'NotificationMessage') messageSymbol = checker.getSymbolAtLocation(n.name);
  });
  if (messageSymbol === undefined) throw new Error('no NotificationMessage interface');
  /**
   * Whether a parameter of type `t` takes a message whose `audience` is the router's own: the
   * message type itself, or any form of it that keeps that field (`Readonly`, `Partial`, an
   * intersection, `| undefined`). A form without it (`Omit<…, 'audience'>`) is a callee that
   * addresses the message itself, and its own calls are places.
   */
  const isMessage = (t: ts.Type): boolean => {
    const prop = checker.getNonNullableType(t).getProperty('audience');
    // Any of its declarations: an intersection's property lists each side's, in the order written.
    return (prop?.declarations ?? []).some((d) => ts.isInterfaceDeclaration(d.parent) && checker.getSymbolAtLocation(d.parent.name) === messageSymbol);
  };

  /** Whether every member of `t` carries an `audience` that is required and never undefined. */
  const namesAudience = (t: ts.Type, at: ts.Node): boolean => {
    const members = t.isUnion() ? t.types : [t];
    return members.every((m) => {
      if (m.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return false;
      const prop = m.getProperty('audience');
      if (prop === undefined || (prop.flags & ts.SymbolFlags.Optional) !== 0) return false;
      const pt = checker.getTypeOfSymbolAtLocation(prop, at);
      const parts = pt.isUnion() ? pt.types : [pt];
      return parts.every((p) => (p.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Any | ts.TypeFlags.Unknown)) === 0);
    });
  };

  /** Whether `arg` is a parameter of a function it sits in, handed on unchanged. */
  const isOwnParameter = (arg: ts.Expression): boolean => {
    if (!ts.isIdentifier(arg)) return false;
    const decl = checker.getSymbolAtLocation(arg)?.valueDeclaration;
    return decl !== undefined && ts.isParameter(decl);
  };

  const sites: Site[] = [];
  for (const sf of program.getSourceFiles()) {
    if (!sf.fileName.startsWith(srcRoot) || sf.isDeclarationFile || /\.test\.ts$/.test(sf.fileName)) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const sig = checker.getResolvedSignature(node);
        const params = sig?.getParameters() ?? [];
        params.forEach((p, i) => {
          const decl = p.valueDeclaration;
          if (decl === undefined || !isMessage(checker.getTypeOfSymbolAtLocation(p, decl))) return;
          const arg = node.arguments[i];
          if (arg === undefined) return;
          const names: Site['names'] = namesAudience(checker.getTypeAtLocation(arg), arg) ? 'audience' : isOwnParameter(arg) ? 'passes through' : 'nothing';
          sites.push({ file: relative(srcRoot, sf.fileName), fn: enclosingFn(node), names });
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return sites;
}

/** How a found place compares to its listed one: a broadcast is listed where the census finds nothing named. */
const key = (s: Site): string => `${s.file} · ${s.fn} · ${s.names === 'broadcast' ? 'nothing' : s.names}`;

function programFor(root: string): ts.Program {
  const cfg = ts.readConfigFile(join(root, 'tsconfig.json'), (p) => ts.sys.readFile(p));
  const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, root);
  return ts.createProgram(parsed.fileNames, { ...parsed.options, noEmit: true, incremental: false });
}

describe('notification census', () => {
  it('every place in src that hands a notification on says whom it is for, or why every reader is', () => {
    const found = censusOf(programFor(ROOT), join(ROOT, 'src'), join(ROOT, 'src', 'core', 'notification-router.ts'));
    expect(found.map(key).sort()).toEqual(SITES.map(key).sort());
    // A broadcast carries its reason; a place that names nothing without one is the finding itself.
    expect(SITES.filter((s) => s.names === 'nothing' || (s.names === 'broadcast' && (s.why ?? '').length < 20))).toEqual([]);
  }, 120_000);
});
