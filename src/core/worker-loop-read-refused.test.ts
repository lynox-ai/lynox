import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Engine } from './engine.js';
import type { NotificationMessage } from './notification-router.js';
import type { EscalateOpts } from './escalation.js';
import type { OriginRefusal } from './origin-notices.js';
import type { PlannedPipeline } from '../types/index.js';

/**
 * A scheduled workflow whose step was refused a page (nobody was there to say yes): the run fails,
 * and is told, each time it does. A real TaskManager, RunHistory, engine.db, thread store, escalation and router; the workflow runner is a
 * double that ends as the real one does (`scheduled-step-read.test.ts` drives that one).
 */

const runner = vi.hoisted(() => ({ result: {} as Record<string, unknown>, planned: {} as Record<string, unknown>, during: null as (() => void) | null }));
vi.mock('./saved-workflow-runner.js', () => ({ runGuardedSavedWorkflow: async () => { runner.during?.(); return runner.result; } }));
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
const { STEP_READ_REFUSED_ERROR, REPLAY_CALL_MOVED_STEP_ERROR } = await import('../types/orchestration.js');
const { triggerForRoute } = await import('../server/http-api.js');
const { triggerDbRowToRecord } = await import('./trigger-store.js');
const { grantRunNotice, originRunNotice } = await import('./origin-notices.js');

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PAST = '2026-01-01T09:00:00.000Z';
const HOST = 'source.example.net';
const page = (...values: string[]): OriginRefusal => ({ targets: { values, unreadable: false }, noun: 'page', origin: { kind: 'readContent' } });
/** A page on a saved API connection the owner can release, as the agent marks it in the owner's run. */
const saved = (...values: string[]): OriginRefusal => ({ ...page(...values), releasable: true });
const mail: OriginRefusal = { targets: { values: ['x@other.example'], unreadable: false }, noun: 'mail', origin: { kind: 'readContent' } };
const refusedRun = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  ok: true, status: 'failed', runId: 'run-1', error: STEP_READ_REFUSED_ERROR,
  stepErrors: [{ stepId: 'fetch', error: STEP_READ_REFUSED_ERROR, costUsd: 0 }], readsRefusedOnly: true, originRefusals: [page(HOST)], ...over,
});

const closers: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const c of closers.splice(0).reverse()) c();
});

interface Opts { cron?: boolean; maxRetries?: number; mandate?: boolean; byMandate?: boolean; lang?: 'de' | 'en' }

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
  router.register({ name: 'push', send: async (msg) => { pushed.push(msg); return 'delivered'; } });
  const ends = new MandateEnds(db);
  const nowS = Math.floor(Date.now() / 1000);
  ends.record({ kind: 'mandate', email: 'eva@example.com', mandateId: 'M-1', mandateExp: nowS + 86_400 }, nowS - 60);
  const audit = new AuditLog(db);
  const reported: Array<Promise<void>> = [];
  const engine = {
    getTaskManager: () => manager, getToolContext: () => ({ containment: null }), getPromptStore: () => null,
    getRunHistory: () => history, getSecretStore: () => null, getBulkLedger: () => null,
    config: { language: o.lang ?? 'en' }, getUserConfig: () => ({}), workerRunModelOverride: () => ({}),
    escalateToUser: (opts: EscalateOpts) => {
      let done!: () => void;
      reported.push(new Promise((r) => { done = r; }));
      return escalateToUser(threads, router, { ...opts, onReported: (d, detail) => { try { opts.onReported?.(d, detail); } finally { done(); } } });
    },
    getEngineDb: () => null, getAuditLog: () => audit, getMandateEnds: () => ends,
  } as unknown as Engine;
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  runner.during = null;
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
    row, pushed,
    /** One due run that ends as `result`. */
    run: async (result: Record<string, unknown>) => { runner.result = result; await ended(async () => { db.prepare("UPDATE triggers SET next_run_at = ? WHERE id = 'trg'").run(PAST); await loop.tick(); }); },
    byHand: async (result: Record<string, unknown>) => { runner.result = result; await ended(() => loop.runTriggerNow('trg')); },
    /** One run a person with access started by hand through "Run now". */
    byMember: async (result: Record<string, unknown>) => { runner.result = result; await ended(() => loop.runTriggerNow('trg', loop.claimHandRunMinter()('trg', { kind: 'mandate', email: 'eva@example.com', mandateId: 'M-1' }))); },
    pause: () => { db.prepare("UPDATE triggers SET enabled = 0 WHERE id = 'trg'").run(); },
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
    // The refused page alone kept it from its work, and the owner's workflow asks in the chat.
    expect(storedRunCause({ last_run_status: 'failed', last_run_cause: row['last_run_cause'] as string })).toEqual({ kind: 'read_refused', hosts: [HOST], only: true, asks: true });
    // The schedule goes on.
    expect(row['next_run_at']).not.toBeNull();
    expect(row['next_run_at']).not.toBe(PAST);
    const chat = t.chat();
    const n = WORKER_NOTICES[lang];
    for (const part of n.workflowReadRefused({ only: true, scheduled: true, chatAsks: true }).split('\n\n')) expect(chat).toContain(part);
    // A web page: no release of a saved connection, as none applies.
    expect(chat).not.toMatch(/Allow reading without asking|Lesen ohne Rückfrage erlauben|or lynox may read it|oder lynox sie lesen darf/);
    expect(chat).toContain(n.workflowReadRefusedReply('').slice(0, 40));
    expect(chat).not.toContain(n.workflowReply('').slice(0, 25));
    expect(t.pushed).toHaveLength(1);
    // The push is its own short text: a web push cuts at 240 characters, so it says where the way out is.
    expect(t.pushed[0]!.body).toBe(lang === 'de'
      ? 'Ein Schritt hat eine Seite nicht gelesen: Dafür brauchte lynox dein Ja, und dieser Lauf konnte dich nicht fragen. Was du tun kannst, steht in der Meldung in lynox.'
      : 'A step did not read a page: lynox needed your yes, and this run could not ask you. What you can do is in the notice in lynox.');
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
    // Only a run that ended on the refused page alone says so; one that threw failed for something else too.
    expect(storedRunCause({ last_run_status: 'failed', last_run_cause: t.row()['last_run_cause'] as string })).toEqual({ kind: 'read_refused', hosts: [HOST], asks: true, ...(_how === 'ended' ? { only: true } : {}) });
    expect(JSON.stringify(t.pushed)).not.toContain('source.example');
    // No next run to hear of.
    expect(t.chat()).not.toContain('after every such run');
  });

  // 2051: a run whose replaying step did not make its recorded call meets the same step again.
  it('a one-time run with retries whose replaying step did not make its recorded call is not run again', async () => {
    const t = boot({ cron: false, maxRetries: 3 });
    await t.run({ ok: true, status: 'failed', runId: 'run-1', error: REPLAY_CALL_MOVED_STEP_ERROR, stepErrors: [{ stepId: 'fetch', error: REPLAY_CALL_MOVED_STEP_ERROR, costUsd: 0 }], replayRefused: true });
    expect(t.row()).toMatchObject({ last_run_status: 'failed', next_run_at: null });
  });

  it('CONTROL: a one-time run with retries that failed on another step error is run again', async () => {
    const t = boot({ cron: false, maxRetries: 3 });
    await t.run({ ok: true, status: 'failed', runId: 'run-1', error: 'step two threw', stepErrors: [{ stepId: 'fetch', error: 'step two threw', costUsd: 0 }] });
    expect(t.row()['next_run_at']).not.toBeNull();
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

  it.each([
    ['en', 'The run also reported a failure, which can be about this page or about something else.', 'A step did not read a page: lynox needed your yes, and this run could not ask you. There was also an error. What you can do is in the notice in lynox.'],
    ['de', 'Der Lauf hat ausserdem einen Fehler gemeldet. Der Fehler kann an dieser Seite liegen oder an etwas anderem.', 'Ein Schritt hat eine Seite nicht gelesen: Dafür brauchte lynox dein Ja, und dieser Lauf konnte dich nicht fragen. Dazu kam ein Fehler. Was du tun kannst, steht in der Meldung in lynox.'],
  ] as const)('says so and keeps the usual reply line when the run reported another failure too (%s)', async (lang, sentence, push) => {
    const t = boot({ lang });
    await t.run(refusedRun({ readsRefusedOnly: undefined, stepErrors: [] }));
    expect(storedRunCause({ last_run_status: 'failed', last_run_cause: t.row()['last_run_cause'] as string })).toEqual({ kind: 'read_refused', hosts: [HOST], asks: true });
    expect(t.chat()).toContain(sentence);
    expect(t.chat()).toContain(WORKER_NOTICES[lang].workflowReply('').slice(0, 25));
    // The push names the other failure too, and arrives whole.
    expect(t.pushed[0]!.body).toBe(push);
  });
});

describe('what the report promises', () => {
  const IN_CHAT = 'If you start the workflow in the chat, lynox can ask you.';

  // The whole text, word for word: a run of this workflow asks the owner nowhere.
  const NOT_ASKED = {
    en: 'A step did not read a page. lynox left it out because the workflow, or the chat it was made in, has read content from outside. This also applies if the address is in the workflow. For this workflow lynox does not ask, not even in the chat.\\n\\nWhich website the page is on is shown under Automation › Triggers. There you can also pause the schedule. Until the workflow leaves the page out, you get this message after every such run.\\n\\n',
    de: 'Ein Schritt hat eine Seite nicht gelesen. lynox hat sie ausgelassen, weil der Workflow oder der Chat, in dem er entstand, Inhalt von aussen gelesen hat. Das gilt auch, wenn die Adresse im Workflow steht. Bei diesem Workflow fragt lynox nicht nach, auch nicht im Chat.\\n\\nVon welcher Website die Seite ist, steht unter Automation → Trigger. Dort kannst du den Zeitplan auch pausieren. Bis der Workflow die Seite auslässt, kommt diese Meldung nach jedem solchen Lauf.\\n\\n',
  };
  it.each(['en', 'de'] as const)('no question for a workflow another person made: it runs for them in the chat too (%s)', async (lang) => {
    const t = boot({ byMandate: true, lang });
    await t.run(refusedRun({ originRefusals: [saved(HOST)] }));
    const body = (JSON.parse(t.chat()) as Array<{ content_json: string }>).map((m) => m.content_json).join('\n');
    expect(body).toContain(NOT_ASKED[lang]);
    expect(t.pushed[0]!.body).toBe(lang === 'de'
      ? 'Ein Schritt hat eine Seite nicht gelesen. lynox hat sie ausgelassen. Was du tun kannst, steht in der Meldung in lynox.'
      : 'A step did not read a page. lynox left it out. What you can do is in the notice in lynox.');
    expect(`${body}${JSON.stringify(t.pushed)}`).not.toMatch(/needed your yes|dein Ja|source\.example/);
    // No release of a saved connection: it would let this member's workflow read without asking too.
    expect(body).not.toMatch(/Allow reading without asking|Lesen ohne Rückfrage erlauben/);
    // Its cause promises no question either.
    expect(storedRunCause({ last_run_status: 'failed', last_run_cause: t.row()['last_run_cause'] as string })).toEqual({ kind: 'read_refused', hosts: [HOST], only: true });
    // The owner can still change it.
    expect(body).toContain(WORKER_NOTICES[lang].workflowReadRefusedReply('').slice(0, 40));
  });

  // The owner's workflow on the owner's trigger, started by a person with access: the run is theirs,
  // and a release would let their runs read without asking too.
  it('names no release of a saved connection in a run a person with access started by hand', async () => {
    const t = boot();
    await t.byMember(refusedRun({ originRefusals: [saved(HOST)] }));
    expect(t.row()['last_run_status']).toBe('failed');
    expect(t.chat()).toContain('A step did not read a page.');
    expect(t.chat()).not.toMatch(/Allow reading without asking|or lynox may read it/);
  });

  it('CONTROL: names it when the owner starts the same run by hand', async () => {
    const t = boot();
    await t.byHand(refusedRun({ originRefusals: [saved(HOST)] }));
    expect(t.chat()).toContain('“Allow reading without asking”. Later runs');
  });

  // Only where every refused page is a saved connection the owner can release does the notice name it.
  it.each(['en', 'de'] as const)('names the release of one saved connection where the page was on it (%s)', async (lang) => {
    const t = boot({ lang });
    await t.run(refusedRun({ originRefusals: [saved(HOST)] }));
    for (const part of WORKER_NOTICES[lang].workflowReadRefused({ only: true, scheduled: true, chatAsks: true, release: 'one' }).split('\n\n')) expect(t.chat()).toContain(part);
    expect(t.chat()).toContain(lang === 'de' ? 'Der Schritt liest über eine gespeicherte API-Verbindung' : 'The step reads through a saved API connection you set up.');
  });

  it('names the release in the plural where the pages were on two saved connections', async () => {
    const t = boot();
    await t.run(refusedRun({ originRefusals: [saved(HOST), saved('api.other.example')] }));
    expect(t.chat()).toContain('The workflow reads through saved API connections you set up. You can release them');
  });

  it('names no release where one refused page is on a saved connection and another is a web page', async () => {
    const t = boot();
    await t.run(refusedRun({ originRefusals: [saved(HOST), page('news.other.example')] }));
    expect(t.chat()).toContain('A step did not read a page.');
    expect(t.chat()).not.toMatch(/Allow reading without asking|or lynox may read it/);
  });

  it('CONTROL: a question in the chat for the owner\'s workflow on another person\'s schedule', async () => {
    const t = boot({ mandate: true });
    await t.run(refusedRun({ originRefusals: [saved(HOST)] }));
    expect(t.chat()).toContain(IN_CHAT);
    // But no release of a saved connection: it would let that person's scheduled runs read without asking.
    expect(t.chat()).not.toMatch(/Allow reading without asking|or lynox may read it/);
  });
});

describe('the same refusal at the next runs', () => {
  it('is told each time, to the owner and to the person the plan runs for', async () => {
    const t = boot({ mandate: true });
    for (const runId of ['run-1', 'run-2', 'run-3']) await t.run(refusedRun({ runId }));
    expect(t.owner()).toBe(3);
    expect(t.pushed).toHaveLength(6);
    for (const runId of ['run-1', 'run-2', 'run-3']) expect(t.chat()).toContain(runId);
    expect(t.row()).toMatchObject({ last_run_status: 'failed', last_run_id: 'run-3' });
  });
  it('is told when the owner starts it by hand while its schedule is paused, with no word of pausing or of further messages', async () => {
    const t = boot();
    t.pause();
    await t.byHand(refusedRun());
    expect(t.owner()).toBe(1);
    expect(t.chat()).toContain('Which website the page is on');
    expect(t.chat()).not.toMatch(/pause the schedule|after every such run/);
  });
  it('has no word of pausing when the owner paused the schedule while it ran', async () => {
    const t = boot();
    runner.during = t.pause;
    await t.run(refusedRun());
    expect(t.owner()).toBe(1);
    expect(t.chat()).toContain('Which website the page is on');
    expect(t.chat()).not.toMatch(/pause the schedule|after every such run/);
  });
  it('is told when the owner starts it by hand', async () => {
    const t = boot();
    await t.byHand(refusedRun());
    expect(t.owner()).toBe(1);
  });
});

describe('the stored cause', () => {
  const read = (v: unknown, status = 'failed') => storedRunCause({ last_run_status: status, last_run_cause: JSON.stringify(v) });
  // Chosen behaviour, not an open defect: a workflow refused pages by a check that asks no one
  // stores no way, though it runs for the owner in the chat. Should the card follow the chat
  // notice's rule instead, that change turns this test on purpose.
  it('holds no way for the owner\'s workflow refused a page by a check that asks no one', async () => {
    const t = boot();
    await t.run(refusedRun({ originRefusals: [{ ...page(HOST), asksNoOne: true }] }));
    expect(storedRunCause({ last_run_status: 'failed', last_run_cause: t.row()['last_run_cause'] as string })).toEqual({ kind: 'read_refused', hosts: [HOST], only: true });
  });
  it('names ten hosts and counts the rest', async () => {
    const t = boot();
    await t.run(refusedRun({ originRefusals: [page(...Array.from({ length: 12 }, (_, i) => `h${String(i).padStart(2, '0')}.example.net`))] }));
    const cause = storedRunCause({ last_run_status: 'failed', last_run_cause: t.row()['last_run_cause'] as string });
    expect(cause).toMatchObject({ kind: 'read_refused', more: 2 });
    expect((cause as { hosts: string[] }).hosts).toHaveLength(10);
  });
  it.each([
    ['another key', { kind: 'read_refused', hosts: [HOST], note: 'x' }],
    ['a value that is no host', { kind: 'read_refused', hosts: ['a b'] }],
    ['an address with a path', { kind: 'read_refused', hosts: ['a.example/x'] }],
    ['upper case', { kind: 'read_refused', hosts: ['A.example'] }],
    ['hosts out of order', { kind: 'read_refused', hosts: ['b.example', 'a.example'] }],
    ['a host twice', { kind: 'read_refused', hosts: ['a.example', 'a.example'] }],
    ['no host', { kind: 'read_refused', hosts: [] }],
    ['a count that is none', { kind: 'read_refused', hosts: [HOST], more: 0 }],
    ['an only that is not true', { kind: 'read_refused', hosts: [HOST], only: false }],
    ['an asks that is not true', { kind: 'read_refused', hosts: [HOST], asks: 'yes' }],
  ])('is none with %s', (_what, v) => { expect(read(v)).toBeNull(); });
  it('reads back only and asks as stored', () => {
    expect(read({ kind: 'read_refused', hosts: [HOST], only: true, asks: true })).toEqual({ kind: 'read_refused', hosts: [HOST], only: true, asks: true });
    expect(read({ kind: 'read_refused', hosts: [HOST] })).toEqual({ kind: 'read_refused', hosts: [HOST] });
  });
  it('is none after a run that did not fail', () => { expect(read({ kind: 'read_refused', hosts: [HOST] }, 'success')).toBeNull(); });
});

describe("a workflow's refused send, as each reader of the trigger reads it", () => {
  const MANDATE = { kind: 'mandate', email: 'eva@example.com', mandateId: 'M-1' } as const;
  const read = (row: Record<string, unknown>, principal: Parameters<typeof triggerForRoute>[1]): unknown =>
    (triggerForRoute(triggerDbRowToRecord(row as unknown as Parameters<typeof triggerDbRowToRecord>[0]), principal) as Record<string, unknown>)['last_run_result'];

  it('completed: the owner reads the report as stored, a person with access the nameless line in place of the owner\'s, also the person it runs for', async () => {
    const t = boot({ mandate: true });
    await t.run({ ok: true, status: 'completed', runId: 'r', stepErrors: [], originRefusals: [mail] });
    const row = t.row();
    const owner = `\u2022 ${originRunNotice('Research', mail, 'en')}`;
    const hidden = `\u2022 ${grantRunNotice(null, mail, 'en')}`;
    expect(JSON.parse(String(row['last_run_member_notes']))).toEqual({ lines: [], owner, named: hidden, hidden, runOf: 'owner' });
    const stored = String(row['last_run_result']);
    expect(stored).toContain(owner);
    expect(read(row, { kind: 'owner' })).toBe(stored);
    const forThem = read(row, MANDATE);
    expect(forThem).toBe(stored.replace(owner, hidden));
    expect(String(forThem)).not.toContain('x@other.example');
    expect(String(forThem)).not.toContain('you did not name');
  });

  it('threw: the refusal before the error is stored with the lines a person with access reads in its place', async () => {
    const t = boot({ mandate: true });
    await t.run({ ok: false, error: 'Workflow execution failed: step two threw', originRefusals: [mail] });
    const row = t.row();
    const owner = originRunNotice('Research', mail, 'en');
    const hidden = grantRunNotice(null, mail, 'en');
    expect(JSON.parse(String(row['last_run_member_notes']))).toEqual({ lines: [], owner, named: hidden, hidden, runOf: 'owner' });
    const stored = String(row['last_run_result']);
    expect(stored.startsWith(`${owner}\n\n`)).toBe(true);
    expect(read(row, { kind: 'owner' })).toBe(stored);
    expect(read(row, MANDATE)).toBe(`${hidden}\n\n${stored.slice(owner.length + 2)}`);
  });

  it('refused a page: a person with access reads the failed report without the host', async () => {
    const t = boot({ mandate: true });
    await t.run(refusedRun({ status: 'completed', error: undefined }));
    const row = t.row();
    expect(String(row['last_run_result'])).toContain(HOST);
    expect(read(row, { kind: 'owner' })).toBe(row['last_run_result']);
    expect(String(read(row, MANDATE))).not.toContain(HOST);
    expect(String(read(row, MANDATE))).toMatch(/^Pipeline failed/);
  });
});
