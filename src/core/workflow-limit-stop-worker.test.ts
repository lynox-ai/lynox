import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkerLoop } from './worker-loop.js';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { TaskManager, storedRunCause } from './task-manager.js';
import { WORKER_NOTICES, capResetAt, limitStopCard, limitStopPush, usd } from './worker-notices.js';
import { LIMIT_STOP_ERRORS, type LimitStop } from '../types/orchestration.js';
import type { LimitStopRunCause } from './not-run-cause.js';
import { resetPersistentBudget, setPersistentCaps } from './session-budget.js';
import type { Engine } from './engine.js';
import type { NotificationRouter } from './notification-router.js';
import type { RequestPrincipal } from './request-principal.js';
import { triggerForRoute } from '../server/http-api.js';

/**
 * A scheduled workflow whose run a spending limit stopped before a step (`LimitStop` on the
 * runner's result): after step 1 it is its own end, `limit_stopped`, told with priority normal and
 * no escalation thread; before step 1 it is a run that did not start. A real TaskManager,
 * RunHistory and engine.db; the runner is a double that answers with the stop.
 */

const runner = vi.hoisted(() => ({ run: (..._args: unknown[]): unknown => undefined }));
vi.mock('./saved-workflow-runner.js', () => ({ runGuardedSavedWorkflow: (...args: unknown[]) => runner.run(...args) }));
vi.mock('../tools/builtin/pipeline.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getPipeline: (id: string) => ({ id, name: 'Report', mode: 'autonomous', steps: [], confirmedAt: '2026-01-01T00:00:00.000Z' }),
}));

const DUE = '2026-01-05T09:00:00.000Z';
const dirs: string[] = [];
const closers: Array<() => void> = [];

afterEach(async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  vi.restoreAllMocks();
  for (const c of closers.splice(0).reverse()) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Booted {
  loop: WorkerLoop;
  db: ReturnType<EngineDb['getDb']>;
  notify: ReturnType<typeof vi.fn>;
  escalateToUser: ReturnType<typeof vi.fn>;
  history: RunHistory;
}

function boot(opts: { scheduleCron?: string; language?: 'de' | 'en' } = { scheduleCron: '0 9 * * 1' }): Booted {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-limit-w-'));
  dirs.push(dir);
  const history = new RunHistory(join(dir, 'history.db'));
  const engineDb = new EngineDb(join(dir, 'engine.db'));
  history.setVerbGraph(engineDb);
  closers.push(() => { try { history.close(); } catch { /* twice is fine */ } });
  closers.push(() => { try { engineDb.close(); } catch { /* twice is fine */ } });
  const manager = new TaskManager(history);
  const escalateToUser = vi.fn(() => null);
  const engine = {
    config: { language: opts.language ?? 'en' },
    getTaskManager: () => manager,
    getToolContext: () => ({ containment: null }),
    getPromptStore: () => null,
    getRunHistory: () => history,
    getSecretStore: () => null,
    getBulkLedger: () => null,
    getUserConfig: () => ({}),
    workerRunModelOverride: () => ({}),
    escalateToUser,
    getEngineDb: () => engineDb,
    getMandateEnds: () => null,
    getAuditLog: () => null,
    getApprovalStore: () => null,
  } as unknown as Engine;
  const notify = vi.fn(async () => []);
  const router = { hasChannels: () => true, notify } as unknown as NotificationRouter;
  const loop = new WorkerLoop(engine, router, 60_000);
  closers.push(() => loop.stop());
  engineDb.getDb().prepare("INSERT INTO workflows (id, name, definition_json, created_by, created_at) VALUES ('wf', 'Report', ?, 'owner', '2026-01-01 00:00:00')")
    .run(JSON.stringify({ id: 'wf', name: 'Report', steps: [] }));
  history.insertTrigger({
    id: 'p', title: 'Weekly report', source: 'cron', effect: 'run_workflow', pipelineId: 'wf',
    ...(opts.scheduleCron !== undefined ? { scheduleCron: opts.scheduleCron } : {}), nextRunAt: DUE,
    confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner', createdBy: 'owner',
  });
  vi.spyOn(history, 'workflowStampState').mockReturnValue('holds');
  return { loop, db: engineDb.getDb(), notify, escalateToUser, history };
}

interface Row { status: string; last_run_status: string | null; last_run_result: string | null; last_run_cause: string | null; next_run_at: string | null }
const row = (p: Booted): Row => p.db.prepare('SELECT status, last_run_status, last_run_result, last_run_cause, next_run_at FROM triggers WHERE id = ?').get('p') as never;
const due = (p: Booted): void => { p.db.prepare('UPDATE triggers SET next_run_at = ? WHERE id = ?').run(DUE, 'p'); };

const STOP_RUN: LimitStop = { limit: 'run', capUSD: 0.1205, stepsDone: 1, stepsTotal: 2, spentUSD: 0.0035, nextStepUSD: 0.12 };
const stopped = (stop: LimitStop) => (): Promise<unknown> => Promise.resolve({ ok: true, status: 'failed', runId: 'run-1', error: LIMIT_STOP_ERRORS[stop.limit], limitStop: stop, costUsd: stop.spentUSD });

describe('a scheduled workflow a spending limit stopped after step 1', () => {
  for (const language of ['en', 'de'] as const) {
    it(`is recorded as stopped at the limit, with the card in ${language}, told once with priority normal and no escalation`, async () => {
      const p = boot({ scheduleCron: '0 9 * * 1', language });
      runner.run = stopped(STOP_RUN);
      vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      await p.loop.tick();
      await vi.waitFor(() => { expect(row(p).last_run_status).not.toBeNull(); }, { timeout: 5000 });
      const r = row(p);
      expect(r.last_run_status).toBe('limit_stopped');
      // Not failed: the cron keeps its status and goes on to its next time.
      expect(r.status).toBe('open');
      expect(Date.parse(r.next_run_at ?? '')).toBeGreaterThan(Date.now());
      const n = WORKER_NOTICES[language];
      const card = `${n.limitStopLead('run', 1, 2, '$0.12')} ${n.limitStopKept(1, language === 'de' ? 'unter $0.01' : 'less than $0.01')} ${n.limitStopRunNext}`;
      expect(r.last_run_result).toBe(card);
      if (language === 'de') {
        expect(r.last_run_result).toBe('Nach Schritt 1 von 2 angehalten: Der nächste Schritt hätte die Grenze pro Lauf von $0.12 überschritten. Bis dahin hat der Lauf unter $0.01 gekostet. Das Ergebnis von Schritt 1 bleibt erhalten, die übrigen Schritte holt lynox nicht nach. Ändern lässt sie sich unter Einstellungen → Limits, im Feld „Pro Gespräch oder Lauf“.');
      } else {
        expect(r.last_run_result).toBe('Stopped after step 1 of 2: the next step would have gone over the limit per run of $0.12. Up to then the run cost less than $0.01. The result of step 1 is kept, lynox does not catch up on the other steps. You can change it under Settings → Limits, in the field “Per conversation or run”.');
      }
      // The stored cause is the stop's numbers, read back for the Triggers view.
      expect(storedRunCause({ last_run_status: r.last_run_status ?? undefined, last_run_cause: r.last_run_cause ?? undefined })).toEqual({
        kind: 'limit_stop', limit: 'run', capUSD: 0.1205, spentUSD: 0.0035, stepsDone: 1, stepsTotal: 2, own: false, selfHosted: true, way: 'settings',
      });
      expect(p.notify).toHaveBeenCalledTimes(1);
      const pushed = p.notify.mock.calls[0]![0] as { title: string; body: string; priority: string; audience: string };
      expect(pushed.title).toBe(language === 'de' ? '\u26A0 Weekly report nach Schritt 1 am Limit angehalten' : '\u26A0 Weekly report stopped at the limit after step 1');
      expect(pushed.body).toBe(`${n.limitStopLead('run', 1, 2, '$0.12')} ${n.limitStopRunNext}`);
      expect(pushed.priority).toBe('normal');
      expect(pushed.audience).toBe('owner');
      expect(p.escalateToUser).not.toHaveBeenCalled();
      expect(JSON.stringify([r, p.notify.mock.calls])).not.toMatch(/Session cost ceiling|Pipeline failed|fehlgeschlagen/);
    });
  }

  it('a second stop of the same kind in a row is not pushed again; a stop at another limit is', async () => {
    const p = boot();
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    runner.run = stopped(STOP_RUN);
    await p.loop.tick();
    await vi.waitFor(() => { expect(row(p).last_run_status).toBe('limit_stopped'); }, { timeout: 5000 });
    expect(p.notify).toHaveBeenCalledTimes(1);
    const first = row(p).next_run_at;
    due(p);
    await p.loop.tick();
    await vi.waitFor(() => { expect(row(p).next_run_at).toBe(first); }, { timeout: 5000 });
    await vi.waitFor(() => { expect(row(p).last_run_status).toBe('limit_stopped'); }, { timeout: 5000 });
    expect(p.notify).toHaveBeenCalledTimes(1);
    // The daily budget is another kind of stop: told.
    runner.run = stopped({ limit: 'daily', capUSD: 5, stepsDone: 1, stepsTotal: 3, spentUSD: 0.4, periodSpentUSD: 5.1 });
    due(p);
    await p.loop.tick();
    await vi.waitFor(() => { expect(p.notify).toHaveBeenCalledTimes(2); }, { timeout: 5000 });
    const pushed = p.notify.mock.calls[1]![0] as { title: string; priority: string };
    expect(pushed.title).toBe('\u26A0 Weekly report stopped at the limit after step 1');
    expect(pushed.priority).toBe('normal');
  });

  // The same stop is told once per period: the day for the limit per run and the daily budget, the
  // month for the monthly budget. A cron that meets it every day is told every day.
  it.each([
    ['the limit per run', STOP_RUN, '2026-01-06T10:00:00Z', true],
    ['the daily budget', { limit: 'daily', capUSD: 5, stepsDone: 1, stepsTotal: 3, spentUSD: 0.4, periodSpentUSD: 5.1 } as LimitStop, '2026-01-06T10:00:00Z', true],
    ['the monthly budget, the next day', { limit: 'monthly', capUSD: 50, stepsDone: 1, stepsTotal: 3, spentUSD: 0.4, periodSpentUSD: 50.1 } as LimitStop, '2026-01-06T10:00:00Z', false],
    ['the monthly budget, the next month', { limit: 'monthly', capUSD: 50, stepsDone: 1, stepsTotal: 3, spentUSD: 0.4, periodSpentUSD: 50.1 } as LimitStop, '2026-02-02T10:00:00Z', true],
  ] as const)('%s: the same stop in a new period is told again', async (_what, stop, later, toldAgain) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-05T10:00:00Z'));
      const p = boot();
      vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      runner.run = stopped(stop);
      await p.loop.tick();
      await vi.waitFor(() => { expect(p.notify).toHaveBeenCalledTimes(1); }, { timeout: 5000 });
      vi.setSystemTime(new Date(later));
      p.db.prepare('UPDATE triggers SET next_run_at = ?, last_run_status = NULL WHERE id = ?').run(new Date(Date.parse(later) - 60_000).toISOString(), 'p');
      await p.loop.tick();
      await vi.waitFor(() => { expect(row(p).last_run_status).toBe('limit_stopped'); }, { timeout: 5000 });
      if (toldAgain) await vi.waitFor(() => { expect(p.notify).toHaveBeenCalledTimes(2); }, { timeout: 5000 });
      else {
        for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
        expect(p.notify).toHaveBeenCalledTimes(1);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps what the run must report beside the stop: in its stored result and in the push, also when the stop was told', async () => {
    const p = boot();
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const WRITE_NOTE = 'A write to the shop may have landed before a redirect lynox refused.';
    const GRANT_NOTE = 'Ran without its write grant: the contract names no accepted grant.';
    runner.run = () => Promise.resolve({ ok: true, status: 'failed', runId: 'run-1', error: LIMIT_STOP_ERRORS.run, limitStop: STOP_RUN, costUsd: 0.0035, writeNotes: [WRITE_NOTE], grantNote: GRANT_NOTE });
    await p.loop.tick();
    await vi.waitFor(() => { expect(row(p).last_run_status).toBe('limit_stopped'); }, { timeout: 5000 });
    const en = WORKER_NOTICES.en;
    const card = `${en.limitStopLead('run', 1, 2, '$0.12')} ${en.limitStopKept(1, 'less than $0.01')} ${en.limitStopRunNext}`;
    expect(row(p).last_run_result).toBe(`${card}\n\u2022 ${GRANT_NOTE}\n\u2022 ${WRITE_NOTE}`);
    const pushed = p.notify.mock.calls[0]![0] as { body: string };
    expect(pushed.body).toBe(`${en.limitStopLead('run', 1, 2, '$0.12')} ${en.limitStopRunNext}\n\u2022 ${GRANT_NOTE}\n\u2022 ${WRITE_NOTE}`);
    // The same stop again is told again, for its lines.
    due(p);
    await p.loop.tick();
    await vi.waitFor(() => { expect(p.notify).toHaveBeenCalledTimes(2); }, { timeout: 5000 });
  });

  it('a send the run was refused before the stop: a person with access reads the lines without plan or target in place of the owner\'s', async () => {
    const p = boot();
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const refusal = { targets: { values: ['x@refused-target.example'], unreadable: false }, noun: 'mail', origin: { kind: 'readContent' } } as const;
    runner.run = () => Promise.resolve({ ok: true, status: 'failed', runId: 'run-1', error: LIMIT_STOP_ERRORS.run, limitStop: STOP_RUN, costUsd: 0.0035, originRefusals: [refusal] });
    await p.loop.tick();
    await vi.waitFor(() => { expect(row(p).last_run_status).toBe('limit_stopped'); }, { timeout: 5000 });
    const stored = p.history.getTrigger('p')!;
    // Positive control: the owner's block, with plan and target, is in the stored result.
    expect(stored.last_run_result).toContain('x@refused-target.example');
    expect(stored.last_run_refused?.owner).toContain('x@refused-target.example');
    expect(stored.last_run_refused?.hidden).not.toContain('x@refused-target.example');
    const mandate: RequestPrincipal = { kind: 'mandate', email: 'ida@example.invalid', mandateId: 'G-1' };
    const read = String((triggerForRoute(stored, mandate) as Record<string, unknown>)['last_run_result']);
    expect(read).toContain(stored.last_run_refused!.hidden!);
    expect(read).not.toContain('x@refused-target.example');
    expect(read).not.toContain('Weekly report');
  });

  for (const [language, also] of [
    ['en', 'A spending limit also stopped the run. lynox does not make up the remaining steps. You can change the limits under Settings → Limits.'],
    ['de', 'Ausserdem hat ein Ausgabenlimit den Lauf angehalten. Die übrigen Schritte holt lynox nicht nach. Ändern lassen sich die Limits unter Einstellungen → Limits.'],
  ] as const) {
    it(`a run that also held an overwrite keeps that failure, and its report says the limit stopped it too, ${language}`, async () => {
      const p = boot({ scheduleCron: '0 9 * * 1', language });
      vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      runner.run = () => Promise.resolve({ ok: true, status: 'failed', runId: 'run-1', error: LIMIT_STOP_ERRORS.run, limitStop: STOP_RUN, costUsd: 0.0035, overwritesHeld: [{ table: 'products', rows: 120 }] });
      await p.loop.tick();
      await vi.waitFor(() => { expect(row(p).last_run_status).not.toBeNull(); }, { timeout: 5000 });
      const r = row(p);
      expect(r.last_run_status).toBe('failed');
      expect(storedRunCause({ last_run_status: r.last_run_status ?? undefined, last_run_cause: r.last_run_cause ?? undefined })).toMatchObject({ kind: 'overwrite_held', tables: ['products'], rows: 120, limitStopped: true });
      // Not the limit's card nor its push.
      const n = WORKER_NOTICES[language];
      expect(r.last_run_result ?? '').not.toContain(n.limitStopLead('run', 1, 2, '$0.12'));
      expect(JSON.stringify(p.notify.mock.calls)).not.toContain(n.limitStopLead('run', 1, 2, '$0.12'));
      // The report names the held overwrite, then the limit; the device gets the held overwrite only.
      expect(n.workflowOverwriteHeldLimitStopped).toBe(also);
      await vi.waitFor(() => { expect(p.escalateToUser).toHaveBeenCalledTimes(1); }, { timeout: 5000 });
      const report = p.escalateToUser.mock.calls[0]![0] as { body: string; pushBody?: string };
      expect(report.body).toContain(`${n.workflowOverwriteHeld}\n\n${also}\n\n`);
      expect(report.pushBody).toBe(n.workflowOverwriteHeld);
    });
  }

  it('a run that ended otherwise in between makes the next same stop told again', async () => {
    const p = boot();
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    runner.run = stopped(STOP_RUN);
    await p.loop.tick();
    await vi.waitFor(() => { expect(row(p).last_run_status).toBe('limit_stopped'); }, { timeout: 5000 });
    runner.run = () => Promise.resolve({ ok: true, status: 'completed', runId: 'run-2', costUsd: 0.01 });
    due(p);
    await p.loop.tick();
    await vi.waitFor(() => { expect(row(p).last_run_status).toBe('success'); }, { timeout: 5000 });
    const calls = p.notify.mock.calls.length;
    runner.run = stopped(STOP_RUN);
    due(p);
    await p.loop.tick();
    await vi.waitFor(() => { expect(row(p).last_run_status).toBe('limit_stopped'); }, { timeout: 5000 });
    await vi.waitFor(() => { expect(p.notify.mock.calls.length).toBe(calls + 1); }, { timeout: 5000 });
  });

  it('a one-shot stopped at the limit is not tried again: it is done', async () => {
    const p = boot({});
    runner.run = stopped(STOP_RUN);
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await p.loop.tick();
    await vi.waitFor(() => { expect(row(p).last_run_status).toBe('limit_stopped'); }, { timeout: 5000 });
    expect(row(p).status).toBe('completed');
    expect(row(p).next_run_at).toBeNull();
    expect(p.escalateToUser).not.toHaveBeenCalled();
  });
});

describe('a scheduled workflow a limit stopped before its first step', () => {
  it('the limit per run: recorded and told as a run that did not start, with the new sentence', async () => {
    const p = boot();
    runner.run = stopped({ limit: 'run', capUSD: 0.1, stepsDone: 0, stepsTotal: 2, spentUSD: 0, nextStepUSD: 0.12 });
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await p.loop.tick();
    await vi.waitFor(() => { expect(row(p).last_run_status).not.toBeNull(); }, { timeout: 5000 });
    const en = WORKER_NOTICES.en;
    expect(row(p).last_run_status).toBe('not_run');
    expect(row(p).last_run_result).toBe(`${en.runLimitTooLow('$0.10', '$0.12')} ${en.limitStopRunNext} ${en.notRunSkipped}`);
    expect(p.notify).toHaveBeenCalledWith(expect.objectContaining({ title: `\u26A0 ${en.notRunTitle('Weekly report')}`, priority: 'normal' }));
    expect(p.escalateToUser).not.toHaveBeenCalled();
  });

  it('the limit per run the plan sets on a hosted instance: the way out is support, kept with the cause', async () => {
    vi.stubEnv('LYNOX_BILLING_TIER', 'managed');
    setPersistentCaps({ setByEnv: ['session', 'daily', 'monthly'] });
    try {
      const p = boot();
      runner.run = stopped({ limit: 'run', capUSD: 0.1, stepsDone: 0, stepsTotal: 2, spentUSD: 0, nextStepUSD: 0.12 });
      vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      await p.loop.tick();
      await vi.waitFor(() => { expect(row(p).last_run_status).not.toBeNull(); }, { timeout: 5000 });
      expect(row(p).last_run_result).toBe('The limit per run of $0.10 is too low for the first step of this workflow (up to $0.12). The limit is set for this instance. To change it, write to support@lynox.ai. This time is skipped; the next one runs as scheduled.');
      expect(storedRunCause({ last_run_status: row(p).last_run_status ?? undefined, last_run_cause: row(p).last_run_cause ?? undefined })).toMatchObject({ kind: 'not_run', cause: { kind: 'run_limit', way: 'support' } });
    } finally {
      vi.unstubAllEnvs();
      resetPersistentBudget();
    }
  });

  it('the limit per run an environment variable sets on a self-hosted instance: no way out, kept with the stop', async () => {
    setPersistentCaps({ setByEnv: ['session'] });
    try {
      const p = boot({ scheduleCron: '0 9 * * 1', language: 'de' });
      runner.run = stopped({ limit: 'run', capUSD: 0.1205, stepsDone: 1, stepsTotal: 2, spentUSD: 0.0035 });
      vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      await p.loop.tick();
      await vi.waitFor(() => { expect(row(p).last_run_status).not.toBeNull(); }, { timeout: 5000 });
      expect(row(p).last_run_result).toBe('Nach Schritt 1 von 2 angehalten: Der nächste Schritt hätte die Grenze pro Lauf von $0.12 überschritten. Bis dahin hat der Lauf unter $0.01 gekostet. Das Ergebnis von Schritt 1 bleibt erhalten, die übrigen Schritte holt lynox nicht nach.');
      expect(storedRunCause({ last_run_status: row(p).last_run_status ?? undefined, last_run_cause: row(p).last_run_cause ?? undefined })).toEqual({
        kind: 'limit_stop', limit: 'run', capUSD: 0.1205, spentUSD: 0.0035, stepsDone: 1, stepsTotal: 2, own: false, selfHosted: true, way: 'none',
      });
    } finally {
      resetPersistentBudget();
    }
  });

  it('the daily budget: told as the budget reached, as the refusal before the start is', async () => {
    const p = boot();
    runner.run = stopped({ limit: 'daily', capUSD: 5, stepsDone: 0, stepsTotal: 2, spentUSD: 0, periodSpentUSD: 5.12 });
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await p.loop.tick();
    await vi.waitFor(() => { expect(row(p).last_run_status).not.toBeNull(); }, { timeout: 5000 });
    expect(row(p).last_run_status).toBe('not_run');
    expect(row(p).last_run_result?.startsWith(WORKER_NOTICES.en.capReached('daily', '$5.00', '$5.12'))).toBe(true);
  });
});

describe('the card and the push of a run stopped at the limit', () => {
  const NOW = new Date('2026-06-15T14:30:00Z');
  const ZONE = 'Europe/Zurich';
  const daily: LimitStopRunCause = { kind: 'limit_stop', limit: 'daily', capUSD: 5, spentUSD: 0.42, stepsDone: 2, stepsTotal: 4, own: true, selfHosted: false, resetAtMs: capResetAt('daily', NOW).getTime() };

  it('the daily budget carries the moment a new day starts and the way to change an own budget', () => {
    expect(limitStopCard('de', daily, NOW, ZONE)).toBe('Nach Schritt 2 von 4 angehalten: Der nächste Schritt hätte das Tagesbudget von $5.00 überschritten. Bis dahin hat der Lauf $0.42 gekostet. Das Ergebnis von Schritt 2 bleibt erhalten, die übrigen Schritte holt lynox nicht nach. Morgen um 02:00 MESZ beginnt ein neuer Tag. Ändern lässt es sich unter Einstellungen → Limits.');
    expect(limitStopCard('en', daily, NOW, ZONE)).toBe('Stopped after step 2 of 4: the next step would have gone over the daily budget of $5.00. Up to then the run cost $0.42. The result of step 2 is kept, lynox does not catch up on the other steps. A new day starts tomorrow at 02:00 AM GMT+2. You can change it under Settings → Limits.');
  });

  it('the monthly budget names the month; a managed budget the owner did not set names no page', () => {
    const monthly: LimitStopRunCause = { ...daily, limit: 'monthly', own: false, resetAtMs: capResetAt('monthly', NOW).getTime() };
    expect(limitStopCard('de', monthly, NOW, ZONE)).toBe('Nach Schritt 2 von 4 angehalten: Der nächste Schritt hätte das Monatsbudget von $5.00 überschritten. Bis dahin hat der Lauf $0.42 gekostet. Das Ergebnis von Schritt 2 bleibt erhalten, die übrigen Schritte holt lynox nicht nach. Am 1. Juli um 02:00 MESZ beginnt ein neuer Monat.');
  });

  it('amounts below a cent read so, also in the refusal before the start', () => {
    expect(usd(0.001, 'de')).toBe('unter $0.01');
    expect(usd(0.001, 'en')).toBe('less than $0.01');
    expect(usd(0, 'en')).toBe('$0.00');
    expect(usd(0.01, 'en')).toBe('$0.01');
    expect(WORKER_NOTICES.de.capTooSmall('daily', usd(0.001, 'de'), usd(0.001, 'de'), usd(50, 'de'), false)).toContain('Vom Tagesbudget von unter $0.01 ist heute nur noch unter $0.01 übrig');
  });

  it('the push body stays within 240 characters, at the longest numbers and words', () => {
    for (const lang of ['de', 'en'] as const) {
      for (const limit of ['run', 'daily', 'monthly'] as const) {
        for (const selfHosted of [true, false]) {
          const worst: LimitStopRunCause = {
            kind: 'limit_stop', limit, capUSD: 9_999_999.99, spentUSD: 9_999_999.99, stepsDone: 9999, stepsTotal: 10_000,
            own: limit !== 'run' && !selfHosted, selfHosted,
            ...(limit === 'run' ? {} : { resetAtMs: Date.parse('2026-09-30T23:00:00Z') }),
          };
          const push = limitStopPush(lang, worst, 'Weekly report', new Date('2026-09-01T10:00:00Z'), ZONE);
          expect(push.body.length, `${lang} ${limit} ${String(selfHosted)}: ${push.body}`).toBeLessThanOrEqual(240);
        }
      }
    }
  });
});
