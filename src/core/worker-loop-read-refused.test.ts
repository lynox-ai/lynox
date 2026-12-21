import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Engine } from './engine.js';
import type { ChannelOutcome, NotificationMessage } from './notification-router.js';
import type { EscalateOpts } from './escalation.js';
import type { OriginRefusal } from './origin-notices.js';
import type { PlannedPipeline } from '../types/index.js';

/**
 * A scheduled workflow whose step was refused a page (nobody was there to say yes): the run fails,
 * is told once, and is recorded without being told again while nothing about it changes. A real
 * TaskManager, RunHistory, engine.db, thread store, escalation and router; the workflow runner is a
 * double that ends as the real one does (`scheduled-step-read.test.ts` drives that one).
 */

const runner = vi.hoisted(() => ({ result: {} as Record<string, unknown>, planned: {} as Record<string, unknown>, during: (): void => undefined }));
vi.mock('./saved-workflow-runner.js', () => ({ runGuardedSavedWorkflow: async () => { runner.during(); return runner.result; } }));
vi.mock('../tools/builtin/pipeline.js', async (orig) => ({
  ...(await orig<typeof import('../tools/builtin/pipeline.js')>()),
  getPipeline: () => runner.planned,
}));

const { WorkerLoop } = await import('./worker-loop.js');
const { RunHistory } = await import('./run-history.js');
const { EngineDb } = await import('./engine-db.js');
const { TaskManager, storedRunCause } = await import('./task-manager.js');
const { ThreadStore } = await import('./thread-store.js');
const { NotificationRouter } = await import('./notification-router.js');
const { escalateToUser } = await import('./escalation.js');
const { WORKER_NOTICES } = await import('./worker-notices.js');
const { MandateEnds } = await import('./mandate-ends.js');
const { AuditLog } = await import('./audit-log.js');
const { STEP_READ_REFUSED_ERROR } = await import('../types/orchestration.js');

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PAST = '2026-01-01T09:00:00.000Z';
const HOST = 'source.example.net';
const page = (...values: string[]): OriginRefusal => ({ targets: { values, unreadable: false }, noun: 'page', origin: { kind: 'readContent' } });
const mail: OriginRefusal = { targets: { values: ['x@other.example'], unreadable: false }, noun: 'mail', origin: { kind: 'readContent' } };
const refusedRun = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ok: true, status: 'failed', runId: 'run-1', error: STEP_READ_REFUSED_ERROR,
  stepErrors: [{ stepId: 'fetch', error: STEP_READ_REFUSED_ERROR, costUsd: 0 }], readsRefusedOnly: true, originRefusals: [page(HOST)], ...over,
});

const closers: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  runner.during = () => undefined;
  for (const c of closers.splice(0).reverse()) c();
});

interface Opts { cron?: boolean; maxRetries?: number; mandate?: boolean; byMandate?: boolean; push?: ChannelOutcome; threads?: boolean; lang?: 'de' | 'en' }

function boot(o: Opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-read-refused-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  const history = new RunHistory(join(dir, 'history.db'));
  vi.spyOn(history, 'workflowStampState').mockReturnValue('holds');
  const engineDb = new EngineDb(join(dir, 'engine.db'));
  history.setVerbGraph(engineDb);
  closers.push(() => { history.close(); engineDb.close(); });
  const db = engineDb.getDb();
  const manager = new TaskManager(history);
  const threads = new ThreadStore(history.getDb());
  const router = new NotificationRouter();
  const pushed: NotificationMessage[] = [];
  const channel = { outcome: o.push ?? ('delivered' as ChannelOutcome) };
  router.register({ name: 'push', send: async (msg) => { pushed.push(msg); return channel.outcome; } });
  const ends = new MandateEnds(db);
  const nowS = Math.floor(Date.now() / 1000);
  ends.record({ kind: 'mandate', email: 'eva@example.com', mandateId: 'M-1', mandateExp: nowS + 86_400 }, nowS - 60);
  const audit = new AuditLog(db);
  const reported: Array<Promise<void>> = [];
  const erased = { unreadable: false, failsAt: 0 };
  const engine = {
    getTaskManager: () => manager, getToolContext: () => ({ containment: null }), getPromptStore: () => null,
    getRunHistory: () => history, getSecretStore: () => null, getBulkLedger: () => null,
    config: { language: o.lang ?? 'en' }, getUserConfig: () => ({}), workerRunModelOverride: () => ({}),
    escalateToUser: (opts: EscalateOpts) => {
      let done!: () => void;
      reported.push(new Promise((r) => { done = r; }));
      return escalateToUser(o.threads === false ? null : threads, router, { ...opts, onReported: (d, detail) => { try { opts.onReported?.(d, detail); } finally { done(); } } });
    },
    getEngineDb: () => { if (erased.unreadable || --erased.failsAt === 0) throw new Error('engine.db busy'); return null; }, getAuditLog: () => audit, getMandateEnds: () => ends,
  } as unknown as Engine;
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  runner.planned = { id: 'wf', name: 'Research', mode: 'autonomous', confirmedAt: '2026-01-01T00:00:00.000Z', steps: [{ id: 'fetch', task: 'Read the source' }] } satisfies Partial<PlannedPipeline>;
  db.prepare("INSERT INTO workflows (id, name, definition_json) VALUES ('wf', 'Research', '{}')").run();
  if (o.byMandate === true) db.prepare("UPDATE workflows SET created_by = 'mandate:eva@example.com', created_mandate_id = 'M-1' WHERE id = 'wf'").run();
  history.insertTrigger({
    id: 'trg', title: 'Research', source: 'cron', effect: 'run_workflow', nextRunAt: PAST, pipelineId: 'wf',
    ...(o.cron === false ? {} : { scheduleCron: '0 9 * * *' }), ...(o.maxRetries !== undefined ? { maxRetries: o.maxRetries } : {}),
    confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner',
    ...(o.mandate === true ? { createdBy: 'mandate:eva@example.com', createdMandateId: 'M-1' } : {}),
  });
  const loop = new WorkerLoop(engine, router, 60_000);
  closers.push(() => loop.stop());
  const row = () => db.prepare('SELECT * FROM triggers WHERE id = ?').get('trg') as Record<string, string | number | null>;
  const ended = async (go: () => Promise<unknown>): Promise<void> => {
    db.prepare("UPDATE triggers SET last_run_at = NULL WHERE id = 'trg'").run();
    await go();
    await vi.waitFor(() => { expect(row()['last_run_at']).not.toBeNull(); }, { timeout: 30_000 });
    for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
    await Promise.all(reported);
  };
  return {
    db, row, pushed, erased,
    /** One due run that ends as `result`. */
    run: async (result: Record<string, unknown>) => { runner.result = result; await ended(async () => { db.prepare("UPDATE triggers SET next_run_at = ? WHERE id = 'trg'").run(PAST); await loop.tick(); }); },
    byHand: async (result: Record<string, unknown>) => { runner.result = result; await ended(() => loop.runTriggerNow('trg')); },
    owner: () => pushed.filter((m) => m.audience === 'owner').length,
    chat: () => { const id = (history.getDb().prepare('SELECT id FROM threads').all() as Array<{ id: string }>)[0]?.id; return id === undefined ? '' : JSON.stringify(threads.getMessages(id)); },
  };
}

describe('a scheduled workflow whose step was refused a page', () => {
  it.each(['en', 'de'] as const)('fails and says so without the host, which its stored result holds (%s)', async (lang) => {
    const t = boot({ lang });
    await t.run(refusedRun());
    const row = t.row();
    expect(row['last_run_status']).toBe('failed');
    expect(row['last_run_result']).toContain(HOST);
    expect(storedRunCause({ last_run_status: 'failed', last_run_cause: row['last_run_cause'] as string })).toEqual({ kind: 'read_refused', hosts: [HOST] });
    // The schedule goes on.
    expect(row['next_run_at']).not.toBeNull();
    expect(row['next_run_at']).not.toBe(PAST);
    const chat = t.chat();
    const n = WORKER_NOTICES[lang];
    expect(chat).toContain(n.workflowReadRefused({ nextSilent: true, chatAsks: true }));
    expect(chat).toContain(n.workflowReadRefusedReply('').slice(0, 40));
    expect(chat).not.toContain(n.workflowReply('').slice(0, 25));
    expect(t.pushed).toHaveLength(1);
    // The reason stands first: a device shows the first 200 characters.
    expect(t.pushed[0]!.body.startsWith(lang === 'de'
      ? 'Ein Schritt hat eine Seite nicht gelesen. Dafür brauchte lynox dein Ja, und dieser Lauf konnte dich nicht fragen.'
      : 'A step did not read a page. lynox needed your yes for that, and this run could not ask you.')).toBe(true);
    // The reason is the error: no second line that offers to look it up.
    expect(chat).not.toContain(n.errorLabel);
    expect(chat).not.toContain(n.errorWhere);
    expect(`${chat}${JSON.stringify(t.pushed)}`).not.toContain('source.example');
  });

  it('fails when its workflow went on and completed (`on_failure: continue`)', async () => {
    const t = boot();
    await t.run(refusedRun({ status: 'completed', error: undefined }));
    expect(t.row()['last_run_status']).toBe('failed');
    expect(t.row()['last_run_result']).toMatch(/^Pipeline failed/);
    expect(t.pushed.map((m) => m.title)).toEqual(['✗ Research']);
  });

  it.each([['ended', refusedRun()], ['threw', { ok: false, error: 'Workflow execution failed: step two threw', originRefusals: [page(HOST)] }]])('a one-time run with retries that %s is not run again', async (_how, result) => {
    const t = boot({ cron: false, maxRetries: 3 });
    await t.run(result);
    expect(t.row()).toMatchObject({ last_run_status: 'failed', next_run_at: null });
    expect(JSON.stringify(t.pushed)).not.toContain('source.example');
    // No next run to be silent about.
    expect(t.chat()).not.toContain('If the next run fails');
  });

  it('CONTROL: a one-time run with retries that threw without a refused page is run again', async () => {
    const t = boot({ cron: false, maxRetries: 3 });
    await t.run({ ok: false, error: 'Workflow execution failed: step two threw', originRefusals: [mail] });
    expect(t.row()['next_run_at']).not.toBeNull();
  });

  it('CONTROL: a run that completed with a refused send alone stays a success', async () => {
    const t = boot();
    await t.run({ ok: true, status: 'completed', runId: 'r', stepErrors: [], originRefusals: [mail] });
    expect(t.row()).toMatchObject({ last_run_status: 'success', last_run_cause: null });
  });

  it('keeps the usual reply line and promises no silence when another step failed too', async () => {
    const t = boot();
    await t.run(refusedRun({ readsRefusedOnly: undefined, stepErrors: [] }));
    expect(t.chat()).toContain(WORKER_NOTICES.en.workflowReadRefused({ nextSilent: false, chatAsks: true }));
    expect(t.chat()).toContain(WORKER_NOTICES.en.workflowReply('').slice(0, 25));
  });
});

describe('what the report promises', () => {
  const SILENT = 'If the next run fails for the same reason';
  const IN_CHAT = 'If you start the workflow in the chat, lynox can ask you.';
  const many = page(...Array.from({ length: 11 }, (_, i) => `h${String(i).padStart(2, '0')}.example.net`));
  it.each([
    ['another failed step', { readsRefusedOnly: undefined, stepErrors: [] }],
    ['a refused send', { originRefusals: [page(HOST), mail] }],
    ['a write to report', { writeNotes: ['A write was refused.'] }],
    ['more hosts than the cause names', { originRefusals: [many] }],
  ])('no silence with %s', async (_what, over) => {
    const t = boot();
    await t.run(refusedRun(over));
    expect(t.chat()).toContain(IN_CHAT);
    expect(t.chat()).not.toContain(SILENT);
  });

  // The whole text, word for word: a run of this workflow asks the owner nowhere.
  const NOT_ASKED = {
    en: 'A step did not read a page. lynox left it out because the workflow, or the chat it was made in, has read content from outside. This also applies if the address is in the workflow. For this workflow lynox does not ask, not even in the chat. Which website the page is on is shown under Automation › Triggers. If the next run fails for the same reason, it is shown only there.\\n\\n',
    de: 'Ein Schritt hat eine Seite nicht gelesen. lynox hat sie ausgelassen, weil der Workflow oder der Chat, in dem er entstand, Inhalt von aussen gelesen hat. Das gilt auch, wenn die Adresse im Workflow steht. Bei diesem Workflow fragt lynox nicht nach, auch nicht im Chat. Von welcher Website die Seite ist, steht unter Automation → Trigger. Scheitert der nächste Lauf aus demselben Grund, steht es nur noch dort.\\n\\n',
  };
  it.each(['en', 'de'] as const)('no question for a workflow another person made: it runs for them in the chat too (%s)', async (lang) => {
    const t = boot({ byMandate: true, lang });
    await t.run(refusedRun());
    const body = (JSON.parse(t.chat()) as Array<{ content_json: string }>).map((m) => m.content_json).join('\n');
    expect(body).toContain(NOT_ASKED[lang]);
    expect(t.pushed[0]!.body.startsWith(NOT_ASKED[lang].slice(0, 130))).toBe(true);
    expect(`${body}${JSON.stringify(t.pushed)}`).not.toMatch(/needed your yes|dein Ja|source\.example/);
    // The owner can still change it.
    expect(body).toContain(WORKER_NOTICES[lang].workflowReadRefusedReply('').slice(0, 40));
  });

  it('CONTROL: a question in the chat for the owner\'s workflow on another person\'s schedule', async () => {
    const t = boot({ mandate: true });
    await t.run(refusedRun());
    expect(t.chat()).toContain(IN_CHAT);
  });
});

describe('the same refusal at the next run', () => {
  it('is recorded and told to nobody: no push, no chat turn', async () => {
    const t = boot({ mandate: true });
    await t.run(refusedRun());
    const [pushes, chat] = [t.pushed.length, t.chat()];
    // To the owner and to the person the plan runs for.
    expect(pushes).toBe(2);
    await t.run(refusedRun({ runId: 'run-2' }));
    await t.run(refusedRun({ runId: 'run-3' }));
    expect(t.pushed).toHaveLength(pushes);
    expect(t.chat()).toBe(chat);
    expect(t.row()).toMatchObject({ last_run_status: 'failed', last_run_id: 'run-3' });
    expect(t.row()['last_run_result']).toContain(HOST);
  });

  const second = async (t: ReturnType<typeof boot>, between: () => unknown, next = refusedRun()): Promise<number> => {
    await t.run(refusedRun());
    expect(t.owner()).toBe(1);
    await between();
    const before = t.owner();
    await t.run(next);
    return t.owner() - before;
  };

  it('CONTROL: silent with nothing in between', async () => { expect(await second(boot(), () => undefined)).toBe(0); });
  it('is told again with another host', async () => { expect(await second(boot(), () => undefined, refusedRun({ originRefusals: [page(HOST), page('new.example.org')] }))).toBe(1); });
  it('is told again when another step fails too', async () => {
    expect(await second(boot(), () => undefined, refusedRun({ readsRefusedOnly: undefined, stepErrors: [] }))).toBe(1);
  });
  it('is told again when the run ended on an error of its own', async () => { expect(await second(boot(), () => undefined, refusedRun({ readsRefusedOnly: undefined, error: 'Budget exceeded' }))).toBe(1); });
  it('is told again with a refused send', async () => { expect(await second(boot(), () => undefined, refusedRun({ originRefusals: [page(HOST), mail] }))).toBe(1); });
  it('is told each time while it has a write to report', async () => {
    const t = boot();
    const noted = refusedRun({ writeNotes: ['A write was refused.'] });
    await t.run(noted);
    await t.run(noted);
    expect(t.owner()).toBe(2);
  });
  it('is told each time where the workflow asks questions: each one writes the record of the last report', async () => {
    const t = boot();
    runner.planned = { ...runner.planned, mode: 'interactive', steps: [{ id: 'fetch', task: 'ask_user which source to read' }] };
    await t.run(refusedRun());
    await t.run(refusedRun());
    expect(t.owner()).toBe(2);
    expect(t.chat()).not.toContain('If the next run fails for the same reason');
  });
  it('is told once the record of erased plans reads again, when nobody was told while it did not', async () => {
    const t = boot();
    await t.run({ ok: true, status: 'failed', runId: 'r', error: 'boom', stepErrors: [] });
    expect(t.owner()).toBe(1);
    // Unreadable from the middle of the run on: the run started, and its report is held back.
    runner.during = () => { t.erased.unreadable = true; };
    await t.run(refusedRun());
    expect(t.row()['last_run_status']).toBe('failed');
    expect(t.owner()).toBe(1);
    runner.during = () => undefined;
    t.erased.unreadable = false;
    await t.run(refusedRun());
    expect(t.owner()).toBe(2);
  });
  it.each([1, 2, 3, 4, 5, 6])('no refusal goes untold when only read %i of the erasure record fails after the run', async (nth) => {
    const t = boot();
    await t.run({ ok: true, status: 'failed', runId: 'r', error: 'boom', stepErrors: [] });
    runner.during = () => { t.erased.failsAt = nth; };
    await t.run(refusedRun());
    runner.during = () => undefined;
    t.erased.failsAt = 0;
    await t.run(refusedRun());
    // Told at its own end, or at the next one where its report was held back.
    expect(t.owner()).toBe(2);
  });
  it('is told again after a run that succeeded', async () => {
    const t = boot();
    expect(await second(t, () => t.run({ ok: true, status: 'completed', runId: 'r', stepErrors: [] }))).toBe(1);
  });
  it('is told again after a run that failed for another reason', async () => {
    const t = boot();
    expect(await second(t, () => t.run({ ok: true, status: 'failed', runId: 'r', error: 'boom', stepErrors: [] }))).toBe(1);
  });
  it('is told again once the plan changed', async () => {
    const t = boot();
    expect(await second(t, () => t.db.prepare("UPDATE triggers SET condition_json = json_set(condition_json, '$.schedule_cron', '0 10 * * *') WHERE id = 'trg'").run())).toBe(1);
  });
  it('is told again once the plan was confirmed anew', async () => {
    const t = boot();
    expect(await second(t, () => t.db.prepare("UPDATE triggers SET confirmed_at = '2026-02-01T00:00:00.000Z' WHERE id = 'trg'").run())).toBe(1);
  });
  it('is told again once the workflow changed', async () => {
    const t = boot();
    expect(await second(t, () => { runner.planned = { ...runner.planned, steps: [{ id: 'fetch', task: 'Read another source' }] }; })).toBe(1);
  });
  it('is told again once it runs for another person', async () => {
    const t = boot();
    expect(await second(t, () => t.db.prepare("UPDATE workflows SET created_by = 'mandate:eva@example.com', created_mandate_id = 'M-1' WHERE id = 'wf'").run())).toBe(1);
  });
  it('is told when the owner starts it by hand', async () => {
    const t = boot();
    await t.run(refusedRun());
    await t.byHand(refusedRun());
    expect(t.owner()).toBe(2);
  });
  it('is told again when the first report reached no device and no chat holds it', async () => {
    const t = boot({ threads: false, push: 'failed' });
    expect(await second(t, () => undefined)).toBe(1);
  });
  it('is silent when the push failed and the chat holds the report', async () => {
    expect(await second(boot({ push: 'failed' }), () => undefined)).toBe(0);
  });
  it('is told each time with more hosts than the cause names', async () => {
    const t = boot();
    const many = refusedRun({ originRefusals: [page(...Array.from({ length: 12 }, (_, i) => `h${String(i).padStart(2, '0')}.example.net`))] });
    await t.run(many);
    await t.run(many);
    expect(t.owner()).toBe(2);
    const cause = storedRunCause({ last_run_status: 'failed', last_run_cause: t.row()['last_run_cause'] as string });
    expect(cause).toMatchObject({ kind: 'read_refused', more: 2 });
    expect((cause as { hosts: string[] }).hosts).toHaveLength(10);
  });
});

describe('the stored cause', () => {
  const read = (v: unknown, status = 'failed') => storedRunCause({ last_run_status: status, last_run_cause: JSON.stringify(v) });
  it('leaves without the digest runs are compared by', () => {
    expect(read({ kind: 'read_refused', hosts: [HOST], repeat: 'a'.repeat(64) })).toEqual({ kind: 'read_refused', hosts: [HOST] });
  });
  it.each([
    ['another key', { kind: 'read_refused', hosts: [HOST], note: 'x' }],
    ['a value that is no host', { kind: 'read_refused', hosts: ['a b'] }],
    ['an address with a path', { kind: 'read_refused', hosts: ['a.example/x'] }],
    ['upper case', { kind: 'read_refused', hosts: ['A.example'] }],
    ['hosts out of order', { kind: 'read_refused', hosts: ['b.example', 'a.example'] }],
    ['a host twice', { kind: 'read_refused', hosts: ['a.example', 'a.example'] }],
    ['no host', { kind: 'read_refused', hosts: [] }],
    ['a digest of another form', { kind: 'read_refused', hosts: [HOST], repeat: 'x' }],
    ['a count that is none', { kind: 'read_refused', hosts: [HOST], more: 0 }],
  ])('is none with %s', (_what, v) => { expect(read(v)).toBeNull(); });
  it('is none after a run that did not fail', () => { expect(read({ kind: 'read_refused', hosts: [HOST] }, 'success')).toBeNull(); });
});
