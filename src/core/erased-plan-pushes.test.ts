import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import ts from 'typescript';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkerLoop } from './worker-loop.js';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager } from './task-manager.js';
import { WorkflowStore } from './workflow-store.js';
import { InboundEventStore } from './inbound-events.js';
import { recordErasedPlanIds } from './erased-plans.js';
import { RunAbortedError } from './agent.js';
import { configurePersistentBudget, resetPersistentBudget } from './session-budget.js';
import type { PlannedPipeline } from '../types/pipeline.js';
import type { Engine } from './engine.js';
import type { Session } from './session.js';
import type { NotificationRouter, NotificationMessage } from './notification-router.js';

/**
 * A plan a store connection's erasure recorded (`erased-plans.ts`) is told to no one while its row
 * still exists: every push about it names it by its title or carries its description, which are what
 * the erasure deletes. Not before the run's start gate (a refusal at admission, a run lost on its
 * lease, the webhook drain's reports), not at the end of a run the erasure stops, and not at the end of
 * one that finished before the stop reached it. Nor does the container log name it by its title.
 * Each case has its control: the same plan without the record is told, under its title.
 *
 * A real TaskManager, RunHistory and engine.db; the agent session, the saved-workflow runner and the
 * notification router are doubles, so what they were asked to do is what the tests read.
 */

const runner = vi.hoisted(() => ({
  run: vi.fn<(...args: unknown[]) => Promise<{ ok: boolean; status?: string; runId?: string; error?: string }>>(),
  hasher: { value: null as EngineDb | null },
}));
// A tier holding a model the engine does not know holds a run back (`#holdForLockedSlot`); none by default.
const slots = vi.hoisted(() => ({ locked: (): Array<{ tier: string }> => [] }));
vi.mock('./config.js', async (importOriginal) => ({ ...(await importOriginal<object>()), lockedTierSlots: () => slots.locked() }));
vi.mock('./saved-workflow-runner.js', () => ({ runGuardedSavedWorkflow: (...args: unknown[]) => runner.run(...args) }));
vi.mock('../tools/builtin/pipeline.js', async (importOriginal) => {
  const { withOwnerStamp } = await import('./workflow-stamp.js');
  return {
    ...(await importOriginal<object>()),
    getPipeline: (id: string) => {
      const planned = { id, name: 'Orders', mode: 'autonomous', steps: [] } as unknown as PlannedPipeline;
      return runner.hasher.value === null ? planned : withOwnerStamp(runner.hasher.value, planned, '2026-10-01T00:00:00.000Z');
    },
  };
});

const DUE = '2026-01-05T09:00:00.000Z';
const TITLE = 'Weekly order digest for Kim';
const DESCRIPTION = 'Summarise the orders of the Kim account';

interface Proc {
  loop: WorkerLoop;
  manager: TaskManager;
  history: RunHistory;
  engineDb: EngineDb;
  db: ReturnType<EngineDb['getDb']>;
  ledger: InboundEventStore;
  sent: NotificationMessage[];
  /** Ends the agent turn that is going, with its answer. */
  finish: (answer: string) => void;
  agentRuns: () => number;
  /** The engine's escalations: each pushes and opens or bumps the plan's own thread. */
  escalated: () => unknown[][];
}

const dirs: string[] = [];
const closers: Array<() => void> = [];
let logged: string[] = [];

beforeEach(() => {
  vi.stubEnv('LYNOX_FEATURE_INBOUND_WEBHOOKS', 'true');
  runner.run.mockReset();
  runner.run.mockResolvedValue({ ok: true, status: 'completed', runId: 'run-1' });
  logged = [];
  const write = process.stderr.write.bind(process.stderr);
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
    logged.push(String(chunk));
    return (write as (c: string | Uint8Array, ...r: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write);
});

afterEach(async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetPersistentBudget();
  runner.hasher.value = null;
  slots.locked = () => [];
  for (const c of closers.splice(0).reverse()) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function boot(): Proc {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-erased-pushes-'));
  dirs.push(dir);
  const history = new RunHistory(join(dir, 'history.db'));
  const engineDb = new EngineDb(join(dir, 'engine.db'));
  history.setVerbGraph(engineDb);
  runner.hasher.value = engineDb;
  closers.push(() => { try { history.close(); } catch { /* twice is fine */ } });
  closers.push(() => { try { engineDb.close(); } catch { /* twice is fine */ } });
  const manager = new TaskManager(history);
  new WorkflowStore(engineDb).upsert({ id: 'wf-orders', name: 'Orders', definitionJson: '{}', isTemplate: false }, null);
  // The agent turn waits until the test ends it, or until a stop aborts the session, which ends
  // it as the real chain does (`RunAbortedError`).
  let end: { resolve: (a: string) => void; reject: (e: Error) => void } | null = null;
  const run = vi.fn(() => new Promise<string>((resolve, reject) => { end = { resolve, reject }; }));
  const session = {
    sessionId: 'thread-erased', _recreateAgent: vi.fn(), getAgent: () => null, getLastRunStop: () => null, promptUser: undefined,
    abort: vi.fn(() => { end?.reject(new RunAbortedError()); }), run,
  };
  const escalateToUser = vi.fn((_opts: unknown) => null);
  const engine = {
    getTaskManager: () => manager,
    getToolContext: () => ({ containment: null }),
    createSession: vi.fn(() => session as unknown as Session),
    getPromptStore: () => null,
    getRunHistory: () => history,
    getSecretStore: () => null,
    getBulkLedger: () => null,
    getApprovalStore: () => null,
    getThreadStore: () => null,
    getUserConfig: () => ({}),
    workerRunModelOverride: () => ({}),
    escalateToUser,
    getEngineDb: () => engineDb,
    getMandateEnds: () => null,
    getAuditLog: () => null,
  } as unknown as Engine;
  const sent: NotificationMessage[] = [];
  const router = {
    hasChannels: () => true,
    notify: vi.fn(async (m: NotificationMessage) => { sent.push(m); return [{ channel: 'push', outcome: 'delivered' }]; }),
  } as unknown as NotificationRouter;
  const loop = new WorkerLoop(engine, router, 60_000, undefined, { heartbeatMs: 20, ttlMs: 60_000 });
  closers.push(() => loop.stop());
  return {
    loop, manager, history, engineDb, db: engineDb.getDb(), ledger: new InboundEventStore(engineDb), sent,
    finish: (answer) => { end?.resolve(answer); },
    agentRuns: () => run.mock.calls.length,
    escalated: () => escalateToUser.mock.calls,
  };
}

/** The owner's weekly agent plan, due now. */
function plan(p: Proc, id = 'p'): string {
  p.history.insertTrigger({
    id, title: TITLE, description: DESCRIPTION, source: 'cron', effect: 'run_agent',
    scheduleCron: '0 9 * * 1', nextRunAt: DUE, confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner',
  });
  return id;
}

let erasures = 0;
/** What an erasure writes before it deletes anything: the plans it is about to delete. */
function recordErased(p: Proc, ...planIds: string[]): void {
  erasures++;
  recordErasedPlanIds(p.db, `er-${String(erasures)}`, planIds);
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

async function tick(p: Proc): Promise<void> {
  await p.loop.tick();
  await settle();
}

/** The pushes that carry the plan's title or description, in any field. */
const told = (p: Proc): NotificationMessage[] => p.sent.filter((m) => {
  const all = JSON.stringify(m);
  return all.includes(TITLE) || all.includes(DESCRIPTION);
});
/** Whether a log line names the plan by its title. */
const loggedTitle = (): boolean => logged.some((l) => l.includes(TITLE));

describe('before the start gate', () => {
  it.each([
    ['recorded', true],
    ['control, not recorded', false],
  ])('a refusal at admission by the spending cap (%s)', async (_what, erased) => {
    configurePersistentBudget({ costProvider: { getCostByDay: () => [{ day: new Date().toISOString().slice(0, 10), cost_usd: 100, run_count: 1 }] }, dailyCapUSD: 100 });
    const p = boot();
    plan(p);
    if (erased) recordErased(p, 'p');
    await tick(p);
    expect(p.agentRuns()).toBe(0);
    if (erased) {
      expect(p.sent).toEqual([]);
      expect(loggedTitle()).toBe(false);
    } else {
      expect(told(p).length).toBeGreaterThan(0);
      expect(loggedTitle()).toBe(true);
    }
  });

  it.each([
    ['recorded', true],
    ['control, not recorded', false],
  ])('a run lost on its lease, reported as interrupted (%s)', async (_what, erased) => {
    const p = boot();
    plan(p);
    // Another process held the lease from before the due time and is gone: its lease ran out.
    p.db.prepare('UPDATE triggers SET lease_holder = ?, lease_since = ?, lease_until = ? WHERE id = ?')
      .run('gone', '2026-01-05T09:00:01.000Z', '2026-01-05T09:30:00.000Z', 'p');
    if (erased) recordErased(p, 'p');
    await tick(p);
    expect(p.agentRuns()).toBe(0);
    expect(p.db.prepare('SELECT last_run_status FROM triggers WHERE id = ?').get('p')).toEqual({ last_run_status: 'interrupted' });
    expect(told(p).length > 0).toBe(!erased);
  });
});

describe('the webhook drain', () => {
  let seq = 0;
  const arrivedAt = (): string => new Date(Date.now() - 60 * 60 * 1000 + (++seq) * 1000).toISOString();
  function webhookPlan(p: Proc): string {
    return p.manager.createWebhookTrigger({ title: TITLE, pipelineId: 'wf-orders', verifier: 'shared-token', confirmedAt: '2026-10-01T00:00:00.000Z' }).trigger.id;
  }
  function deliver(p: Proc, triggerId: string): string {
    p.ledger.record({ triggerId, dedupKey: `k-${String(seq)}-${triggerId}`, headers: {}, state: 'received', values: { values: { email: 'kim@example.com' }, unread: {} }, now: arrivedAt() });
    return p.ledger.listByTrigger(triggerId).at(-1)!.id;
  }
  const stateOf = (p: Proc, t: string, id: string): string => p.ledger.listByTrigger(t).find((e) => e.id === id)!.state;

  it.each([
    ['recorded', true],
    ['control, not recorded', false],
  ])('the report of events dropped as not live (%s)', async (_what, erased) => {
    const p = boot();
    const t = webhookPlan(p);
    const id = deliver(p, t);
    if (erased) recordErased(p, t);
    // Switched off: no longer accepting, so the waiting event is dropped, and the next pass reports it.
    p.db.prepare('UPDATE triggers SET enabled = 0 WHERE id = ?').run(t);
    await tick(p);
    await tick(p);
    expect(stateOf(p, t, id)).toBe('dropped');
    expect(runner.run).not.toHaveBeenCalled();
    expect(told(p).length > 0).toBe(!erased);
    expect(loggedTitle()).toBe(!erased);
  });

  it.each([
    ['recorded', true],
    ['control, not recorded', false],
  ])('the report of an event a lost run left running, of unknown outcome (%s)', async (_what, erased) => {
    const p = boot();
    const t = webhookPlan(p);
    const id = deliver(p, t);
    // A run that began the event in a process that is gone: the event is running, and nobody reported it.
    expect(p.ledger.begin(id, 'attempt-gone')).toBe(true);
    if (erased) recordErased(p, t);
    await tick(p);
    expect(runner.run).not.toHaveBeenCalled();
    expect(told(p).length > 0).toBe(!erased);
    expect(loggedTitle()).toBe(!erased);
  });

  it.each([
    ['recorded', true],
    ['control, not recorded', false],
  ])('the report of an event whose values cannot be read (%s)', async (_what, erased) => {
    const p = boot();
    const t = webhookPlan(p);
    const id = deliver(p, t);
    if (erased) recordErased(p, t);
    vi.spyOn(EngineDb.prototype, 'tryDec').mockReturnValue(null);
    await tick(p);
    expect(stateOf(p, t, id)).toBe('failed');
    await tick(p);
    expect(runner.run).not.toHaveBeenCalled();
    expect(told(p).length > 0).toBe(!erased);
  });
});

describe('a run that is going when the erasure records its plan', () => {
  /** A due run of the plan, started and waiting on its agent turn. */
  async function going(p: Proc): Promise<void> {
    plan(p);
    await p.loop.tick();
    await vi.waitFor(() => expect(p.agentRuns()).toBe(1), { timeout: 5_000 });
    expect(p.loop.isPlanRunning('p')).toBe(true);
  }
  const ended = async (p: Proc): Promise<void> => {
    await vi.waitFor(() => expect(p.loop.isPlanRunning('p')).toBe(false), { timeout: 5_000 });
    await settle();
  };

  it.each([
    ['recorded', true],
    ['control, not recorded', false],
  ])('stopped through stopPlanRuns, as the erasure stops it, is told to no one (%s)', async (_what, erased) => {
    const p = boot();
    await going(p);
    if (erased) recordErased(p, 'p');
    expect(p.loop.stopPlanRuns(['p'])).toEqual(['p']);
    await ended(p);
    expect(p.db.prepare('SELECT last_run_status FROM triggers WHERE id = ?').get('p')).toEqual({ last_run_status: 'stopped' });
    if (erased) expect(p.sent).toEqual([]);
    else expect(told(p).length).toBeGreaterThan(0);
  });

  it.each([
    ['recorded', true],
    ['control, not recorded', false],
  ])('ending on its own before the stop reaches it pushes no result that names the plan (%s)', async (_what, erased) => {
    const p = boot();
    await going(p);
    if (erased) recordErased(p, 'p');
    p.finish(`The digest for ${TITLE} is ready.`);
    await ended(p);
    expect(p.db.prepare('SELECT last_run_status FROM triggers WHERE id = ?').get('p')).toEqual({ last_run_status: 'success' });
    if (erased) expect(p.sent).toEqual([]);
    else expect(told(p).length).toBeGreaterThan(0);
  });
});

describe('a workflow run that ends failed after the erasure recorded its plan', () => {
  it.each([
    ['recorded', 'recorded'],
    ['might be recorded: an erasure\'s plans are unknown', 'unknown'],
    ['control, not recorded', 'none'],
  ] as const)('escalates nothing, so no push and no thread under its title, and records no escalation start (%s)', async (_what, erased) => {
    const p = boot();
    p.history.insertTrigger({
      id: 'w', title: TITLE, description: DESCRIPTION, source: 'cron', effect: 'run_workflow', pipelineId: 'wf-orders',
      scheduleCron: '0 9 * * 1', nextRunAt: DUE, confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner',
    });
    // The erasure records the plan while its workflow runs, after the run's start gate let it in.
    runner.run.mockImplementation(async () => {
      if (erased === 'recorded') recordErased(p, 'w');
      if (erased === 'unknown') p.db.prepare('INSERT INTO erased_plans_unknown (erasure_id) VALUES (?)').run('er-unknown');
      // Ran, and ended failed: the end the worker escalates (a refusal before the run is `ok: false`).
      return { ok: true, status: 'failed', runId: 'run-1' };
    });
    await p.loop.tick();
    await vi.waitFor(() => expect(runner.run).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    await vi.waitFor(() => expect(p.loop.isPlanRunning('w')).toBe(false), { timeout: 5_000 });
    await settle();
    const started = (p.db.prepare('SELECT last_escalation_at FROM triggers WHERE id = ?').get('w') as { last_escalation_at: string | null }).last_escalation_at;
    if (erased !== 'none') {
      expect(p.escalated()).toEqual([]);
      expect(told(p)).toEqual([]);
      expect(started).toBeNull();
    } else {
      expect(p.escalated()).toHaveLength(1);
      expect(JSON.stringify(p.escalated()[0])).toContain(TITLE);
      expect(started).not.toBeNull();
    }
  });
});

describe('a workflow run held for want of budget after the erasure recorded its plan', () => {
  it.each([
    ['recorded', true],
    ['control, not recorded', false],
  ])('pushes nothing about the run that did not start, and logs it by id (%s)', async (_what, erased) => {
    const p = boot();
    p.history.insertTrigger({
      id: 'h', title: TITLE, description: DESCRIPTION, source: 'cron', effect: 'run_workflow', pipelineId: 'wf-orders',
      scheduleCron: '0 9 * * 1', nextRunAt: DUE, confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner',
    });
    // The erasure records the plan while the runner admits the run, after the start gate let it in;
    // nothing of the budget was free, so no step ran (the runner's hold).
    runner.run.mockImplementation(async () => {
      if (erased) recordErased(p, 'h');
      // Only what is logged from here on: the run's start was logged before the record.
      logged.length = 0;
      return { ok: false, error: 'Run blocked: held', refusal: { code: 'hold_exhausted', cap: '$5.00' } };
    });
    await p.loop.tick();
    await vi.waitFor(() => expect(runner.run).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    await vi.waitFor(() => expect(p.loop.isPlanRunning('h')).toBe(false), { timeout: 5_000 });
    await settle();
    expect(logged.some((l) => l.includes('Did not run'))).toBe(true);
    if (erased) {
      expect(p.sent).toEqual([]);
      expect(loggedTitle()).toBe(false);
    } else {
      expect(told(p).length).toBeGreaterThan(0);
      expect(loggedTitle()).toBe(true);
    }
  });
});

describe('the consent reminder of a plan that is not being deleted', () => {
  it('is not used up while an erasure\'s plans are unknown, and goes out once the record reads again', async () => {
    const p = boot();
    // An agent plan the owner has not confirmed: due, held back, and reminded of once.
    p.history.insertTrigger({ id: 'c', title: TITLE, description: DESCRIPTION, source: 'cron', effect: 'run_agent', scheduleCron: '0 9 * * 1', nextRunAt: DUE });
    const reminded = (): unknown => (p.db.prepare('SELECT consent_reminded_at FROM triggers WHERE id = ?').get('c') as { consent_reminded_at: string | null }).consent_reminded_at;
    // No erasure names it, but one's plans are unknown: every plan's record is unreadable until that is cleared.
    erasures++;
    p.db.prepare('INSERT INTO erased_plans_unknown (erasure_id) VALUES (?)').run(`er-${String(erasures)}`);
    await tick(p);
    expect(reminded()).toBeNull();
    expect(p.sent).toEqual([]);
    p.db.prepare('DELETE FROM erased_plans_unknown').run();
    await tick(p);
    expect(reminded()).not.toBeNull();
    expect(told(p)).toHaveLength(1);
  });
});

describe('the notice that a locked tier holds a run back', () => {
  it('is not marked told while the record cannot be read, and goes out once it reads again', async () => {
    const p = boot();
    plan(p);
    let first = true;
    slots.locked = () => {
      // The record becomes unreadable after the run's start gate read it, before the hold tells the owner.
      if (first) p.db.prepare('INSERT INTO erased_plans_unknown (erasure_id) VALUES (?)').run('er-slot');
      first = false;
      return [{ tier: 'balanced' }];
    };
    await tick(p);
    expect(p.agentRuns()).toBe(0);
    expect(p.sent).toEqual([]);
    // The record reads again, and the plan comes due again: the hold tells the owner now.
    p.db.prepare('DELETE FROM erased_plans_unknown').run();
    p.db.prepare('UPDATE triggers SET next_run_at = ? WHERE id = ?').run(DUE, 'p');
    await tick(p);
    expect(p.agentRuns()).toBe(0);
    expect(told(p)).toHaveLength(1);
  });
});

describe('a push that leaves while an erasure overlaps a run (a reminder)', () => {
  it.each([
    ['recorded after the start gate let the reminder in', true],
    ['control, not recorded', false],
  ])('is still held back for a plan the erasure recorded (%s)', async (_what, erased) => {
    const p = boot();
    p.history.insertTrigger({
      id: 'r', title: TITLE, description: DESCRIPTION, source: 'cron', effect: 'notify',
      scheduleCron: '0 9 * * 1', nextRunAt: DUE, confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner',
    });
    // The erasure records the plan between the start gate and the push: right as the reminder
    // books its delivery, the step before it pushes.
    const start = p.manager.startEscalation.bind(p.manager);
    vi.spyOn(p.manager, 'startEscalation').mockImplementation((...args: Parameters<typeof start>) => {
      if (erased) recordErased(p, 'r');
      return start(...args);
    });
    await tick(p);
    expect(p.manager.startEscalation).toHaveBeenCalled();
    expect(told(p).length > 0).toBe(!erased);
  });
});

describe('the worker\'s ways to the owner (source guard)', () => {
  // Every push about a plan goes through `#pushOut` and every escalation through `#escalateEnd`, which
  // send nothing about a plan an erasure recorded. The router and the engine's escalation are named
  // nowhere else in the worker, in any form (a call, `?.`, a bracket read, a copy into a local), save
  // the router's field and its `hasChannels()`; and nothing but types is imported from the escalation
  // module, whose functions would reach the router and a thread past both gates.
  const read = (text: string): ts.SourceFile => ts.createSourceFile('worker-loop.ts', text, ts.ScriptTarget.Latest, true);
  const GATED = /^(escalateToUser|notificationRouter)$/;
  /** Where `file` names the router or the engine's escalation outside the two gates, and what it imports from escalation.js as a value. */
  const outsideGates = (file: ts.SourceFile): string[] => {
    const found: string[] = [];
    const inGate = (node: ts.Node): boolean => {
      for (let n: ts.Node | undefined = node; n !== undefined; n = n.parent) {
        if (ts.isMethodDeclaration(n) && ts.isPrivateIdentifier(n.name) && (n.name.text === '#pushOut' || n.name.text === '#escalateEnd')) return true;
      }
      return false;
    };
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === './escalation.js') {
        const clause = node.importClause;
        const valueNames = clause === undefined ? ['(side effect)']
          : clause.isTypeOnly ? []
          : [...(clause.name ? [clause.name.text] : []), ...(clause.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements.filter((e) => !e.isTypeOnly).map((e) => e.name.text) : clause.namedBindings ? ['*'] : [])];
        for (const v of valueNames) found.push(`import ${v} from ./escalation.js`);
      }
      // An import is judged above, by what it imports; its names are not uses.
      if (ts.isImportDeclaration(node)) return;
      const name = ts.isIdentifier(node) ? node.text : ts.isStringLiteralLike(node) ? node.text : undefined;
      if (name !== undefined && GATED.test(name) && !inGate(node)) {
        const p = node.parent;
        // The field itself, as the constructor declares it.
        const field = ts.isParameter(p) && p.name === node;
        // `this.notificationRouter.hasChannels()`: asks whether a channel is set up, and sends nothing.
        const asks = ts.isPropertyAccessExpression(p) && p.name === node && ts.isPropertyAccessExpression(p.parent) && p.parent.expression === p && p.parent.name.text === 'hasChannels';
        if (!field && !asks) found.push(`${name} at line ${String(file.getLineAndCharacterOfPosition(node.getStart()).line + 1)}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    return found;
  };
  const source = read(readFileSync(new URL('./worker-loop.ts', import.meta.url), 'utf8'));

  it('names the router and the engine\'s escalation only inside #pushOut and #escalateEnd, and imports only types from escalation.js', () => {
    expect(outsideGates(source)).toEqual([]);
  });

  it('control: each gate reads the record first and holds its one call, and every form of a way around them is caught', () => {
    const calls = (gate: string): string[] => {
      const found: string[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isMethodDeclaration(node) && ts.isPrivateIdentifier(node.name) && node.name.text === gate) {
          const inner = (n: ts.Node): void => { if (ts.isCallExpression(n)) found.push(n.expression.getText()); ts.forEachChild(n, inner); };
          inner(node);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      return found;
    };
    expect(calls('#pushOut')).toContain('this.notificationRouter.notify');
    expect(calls('#escalateEnd')).toContain('this.engine.escalateToUser');
    // Each gate reads the erasure record before anything else it does.
    expect(calls('#pushOut')[0]).toBe('this.#erasedNow');
    expect(calls('#escalateEnd')[0]).toBe('this.#erasedNow');
    const wrapped = (body: string): ts.SourceFile => read(`class W {\n  constructor(private readonly notificationRouter: unknown) {}\n  m(): void {\n    ${body}\n  }\n}\n`);
    for (const bypass of [
      'this.notificationRouter.notify(msg);',
      'this.notificationRouter?.notify(msg);',
      'this.engine.escalateToUser(opts);',
      'this.engine.escalateToUser?.(opts);',
      "this.engine['escalateToUser'](opts);",
      'const r = this.notificationRouter; r.notify(msg);',
      'send(this.notificationRouter, msg);',
    ]) expect(outsideGates(wrapped(bypass)), bypass).not.toEqual([]);
    expect(outsideGates(read("import { escalateToUser } from './escalation.js';\n"))).toEqual(['import escalateToUser from ./escalation.js']);
    expect(outsideGates(read("import { sendWakeup, type EscalateOpts } from './escalation.js';\n"))).toEqual(['import sendWakeup from ./escalation.js']);
    // What the worker may do: ask the router whether a channel is set up, and import a type.
    expect(outsideGates(wrapped('if (!this.notificationRouter.hasChannels()) return;'))).toEqual([]);
    expect(outsideGates(read("import type { EscalateOpts } from './escalation.js';\n"))).toEqual([]);
  });
});

describe('a record that cannot be read', () => {
  it('holds back a push about the plan, as a recorded one, and says why in the log by its id alone', async () => {
    const p = boot();
    await (async () => {
      plan(p);
      await p.loop.tick();
      await vi.waitFor(() => expect(p.agentRuns()).toBe(1), { timeout: 5_000 });
    })();
    p.db.exec('ALTER TABLE erased_plans RENAME TO erased_plans_away');
    // From here: the first tick logged the late due time under the title, before the record was spoiled.
    logged = [];
    p.finish('done');
    await vi.waitFor(() => expect(p.loop.isPlanRunning('p')).toBe(false), { timeout: 5_000 });
    await settle();
    expect(p.sent).toEqual([]);
    expect(logged.some((l) => l.includes('could not read whether plan p is being deleted'))).toBe(true);
    expect(loggedTitle()).toBe(false);
  });
});
