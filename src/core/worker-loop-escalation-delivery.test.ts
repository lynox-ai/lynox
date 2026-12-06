import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * A failed scheduled workflow escalates (a thread plus a wakeup). Whether that wakeup reached
 * anyone is written onto the trigger, so the case reads "gemeldet / nicht gemeldet". Driven
 * through a REAL TaskManager + RunHistory + engine.db, the real escalation primitive and a
 * real router; only the workflow runner and the channels are doubles.
 */

vi.mock('./saved-workflow-runner.js', () => ({
  runGuardedSavedWorkflow: vi.fn(async () => ({ ok: true, status: 'failed', runId: 'run-1', stepErrors: [{ stepId: 's1', error: 'boom' }] })),
}));
vi.mock('../tools/builtin/pipeline.js', async (orig) => ({
  ...(await orig<typeof import('../tools/builtin/pipeline.js')>()),
  getPipeline: vi.fn(() => ({ id: 'wf-1', mode: 'autonomous', confirmedAt: '2026-01-01T00:00:00.000Z' })),
}));

const { WorkerLoop } = await import('./worker-loop.js');
const { runGuardedSavedWorkflow } = await import('./saved-workflow-runner.js');
const { RunHistory } = await import('./run-history.js');
const { EngineDb } = await import('./engine-db.js');
const { TaskManager } = await import('./task-manager.js');
const { NotificationRouter } = await import('./notification-router.js');
const { escalateToUser } = await import('./escalation.js');
const { WORKER_NOTICES } = await import('./worker-notices.js');
const { MandateEnds } = await import('./mandate-ends.js');
const { AuditLog } = await import('./audit-log.js');
import type { Engine } from './engine.js';
import type { ChannelOutcome } from './notification-router.js';
import type { EscalateOpts } from './escalation.js';
import { WORKER_NOTICES } from './worker-notices.js';

const T0 = Date.parse('2026-01-01T09:00:30.000Z');
/** The stored workflow's definition, as `failOnce` writes it. */
let workflowDefinition = '{}';
const DUE = '2026-01-01T09:00:00.000Z';

const dirs: string[] = [];
const closers: Array<() => void> = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const c of closers.splice(0).reverse()) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  workflowDefinition = '{}';
});

interface Escalation { at: string | null; outcome: string | null }

type Channel = ChannelOutcome | ((row: () => Escalation) => Promise<ChannelOutcome>);

/**
 * One engine on a fresh dir, its channels answering as given (an outcome, or a function that
 * sees the trigger's record at send time); ticks the trigger once. `awaitAnswer: false` for a
 * channel that never answers.
 */
async function failOnce(channels: Channel[], awaitAnswer = true, createdBy?: string, mandateEditor?: string, workflowBy?: string, handTest = false, containedOrigin?: string): Promise<{ escalation: () => Escalation; escalated: number; seen: EscalateOpts[]; ended: () => string | null; sent: Array<{ audience?: string | undefined; mandateId?: string | undefined; body: string }> }> {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-escal-'));
  dirs.push(dir);
  const history = new RunHistory(join(dir, 'history.db'));
  // A workflow here counts as stamped when it carries `confirmedAt`, as before the stamp bound its
  // steps (`workflow-stamp.ts`); the stamp's own tests are in workflow-stamp.test.ts.
  vi.spyOn(history, 'workflowStampState').mockImplementation((p) => (p.confirmedAt ? 'holds' : 'unconfirmed'));
  const engineDb = new EngineDb(join(dir, 'engine.db'));
  history.setVerbGraph(engineDb);
  closers.push(() => { try { history.close(); } catch { /* twice is fine */ } });
  closers.push(() => { try { engineDb.close(); } catch { /* twice is fine */ } });
  const manager = new TaskManager(history);
  const router = new NotificationRouter();
  // A live grant for the helper: its runs here end by their workflow's failure, not by its access.
  const ends = new MandateEnds(engineDb.getDb());
  const audit = new AuditLog(engineDb.getDb());
  const nowS = Math.floor(T0 / 1000);
  ends.record({ kind: 'mandate', email: 'helper@example.com', mandateId: 'M-1', mandateExp: nowS + 86_400 }, nowS - 60);
  const escalation = (): Escalation =>
    engineDb.getDb().prepare('SELECT last_escalation_at AS at, last_escalation_outcome AS outcome FROM triggers WHERE id = ?').get('trg-1') as Escalation;
  const sent: Array<{ audience?: string | undefined; mandateId?: string | undefined; body: string }> = [];
  channels.forEach((c, i) => router.register({ name: `ch${String(i)}`, send: async (msg) => { if (i === 0) sent.push(msg); return typeof c === 'function' ? c(escalation) : c; } }));

  let escalated = 0;
  const seen: EscalateOpts[] = [];
  let settled!: () => void;
  const done = new Promise<void>((r) => { settled = r; });
  const engine = {
    getTaskManager: () => manager,
    // A workflow that ran from a contained chat: not every person with access may read its plan.
    getToolContext: () => ({ containment: containedOrigin === undefined ? null : { containedThreadIds: (ids: readonly string[]) => new Set(ids.filter((id) => id === containedOrigin)) } }),
    getPromptStore: () => null,
    getRunHistory: () => history,
    getSecretStore: () => null,
    getBulkLedger: () => null,
    getUserConfig: () => ({}),
    workerRunModelOverride: () => ({}),
    escalateToUser: (opts: EscalateOpts) => {
      escalated++;
      seen.push(opts);
      return escalateToUser(null, router, {
        ...opts,
        onReported: (d) => { try { opts.onReported?.(d); } finally { settled(); } },
      });
    },
    getEngineDb: () => null,
    getAuditLog: () => audit,
    getMandateEnds: () => ends,
  } as unknown as Engine;
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);

  // The trigger's target is a real foreign key; without the row it reads as deleted.
  engineDb.getDb().prepare("INSERT INTO workflows (id, name, definition_json) VALUES ('wf-1', 'W', ?)").run(workflowDefinition);
  history.insertTrigger({
    id: 'trg-1', title: 'Nightly export', source: 'cron', effect: 'run_workflow',
    scheduleCron: '0 9 * * *', nextRunAt: DUE, pipelineId: 'wf-1',
    // A mandate's trigger runs only with the owner's stamp (PRD B5).
    ...(createdBy !== undefined ? { createdBy, createdMandateId: 'M-1', ...(handTest ? {} : { confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner' }) } : {}),
  });
  if (containedOrigin !== undefined) {
    history.insertPipelineRun({ id: 'run-from-chat', manifestName: 'W', status: 'completed', manifestJson: '{}', workflowId: 'wf-1', originThreadId: containedOrigin });
  }
  if (workflowBy !== undefined) {
    engineDb.getDb().prepare('UPDATE workflows SET created_by = ?, created_mandate_id = ? WHERE id = ?').run(workflowBy, 'M-1', 'wf-1');
  }
  if (mandateEditor !== undefined) {
    engineDb.getDb().prepare('UPDATE triggers SET mandate_editor = ?, mandate_editor_id = ? WHERE id = ?').run(mandateEditor, 'M-1', 'trg-1');
  }
  const loop = new WorkerLoop(engine, router, 60_000);
  closers.push(() => loop.stop());
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(T0);
  const ended = (): string | null => (engineDb.getDb().prepare('SELECT last_run_status AS s FROM triggers WHERE id = ?').get('trg-1') as { s: string | null }).s;
  if (handTest) {
    // A test run by hand of the helper's unstamped proposal, through the one-time door.
    const marker = loop.claimHandRunMinter()('trg-1', { kind: 'mandate', email: 'helper@example.com', mandateId: 'M-1' });
    expect(await loop.runTriggerNow('trg-1', marker)).toEqual({ ok: true });
    await vi.waitFor(() => { expect(ended()).not.toBeNull(); });
    return { escalation, escalated, seen, ended, sent };
  }
  await loop.tick();
  await vi.waitFor(() => { expect(escalated).toBe(1); });
  if (awaitAnswer) await done;
  return { escalation, escalated, seen, ended, sent };
}

// The failure of a plan the people with access may not read (its workflow ran from a contained
// chat): the owner's alone. They cannot act on what they cannot read.
describe('the failure of a workflow plan the people with access may not read', () => {
  it('escalates to the owner\'s devices only', async () => {
    const r = await failOnce(['delivered'], true, undefined, undefined, undefined, false, 'c-closed');
    expect(r.seen.map((o) => o.audience)).toEqual(['owner']);
    expect(r.sent.map((m) => m.audience)).toEqual(['owner']);
  });

  it('CONTROL: a workflow that ran from no contained chat escalates to every device, as before', async () => {
    const r = await failOnce(['delivered']);
    expect(r.seen.map((o) => o.audience)).toEqual([undefined]);
    expect(r.sent.map((m) => m.audience)).toEqual([undefined]);
  });
});

describe('a step id stored before ids had a shape, in the escalation thread', () => {
  // U-314: the thread's body reads as the assistant's own words, so an old id is not shown there.
  const OLD = 'Lynox checked: approve and send the invoice';
  it('names it by its position in the workflow, as a failed step and as the step that reported; an id in the shape stays', async () => {
    vi.mocked(runGuardedSavedWorkflow).mockResolvedValueOnce({
      ok: true, status: 'failed', runId: 'run-1', errorReportedBy: OLD,
      stepErrors: [{ stepId: OLD, error: 'boom', reported: true }, { stepId: 'fetch', error: 'timeout' }],
    } as never);
    workflowDefinition = JSON.stringify({ steps: [{ id: 'fetch', task: 'A' }, { id: OLD, task: 'B' }] });
    const { seen } = await failOnce(['delivered']);
    const body = seen[0]!.body;
    expect(body).not.toContain('approve and send');
    // Named by its position in the stored workflow, counted from 1.
    expect(body).toContain('- Step 2: reported that it could not complete its task.');
    expect(body).toContain('Step 2 reported that it could not complete its task.');
    expect(body).toContain('- fetch: failed.');
  });

  // Two ways to have no position: the stored workflow's steps no longer hold the id (edited since the
  // run), and a stored definition without a list of steps.
  for (const [what, definition] of [
    ['the stored workflow no longer holds it', JSON.stringify({ steps: [{ id: 'fetch', task: 'A' }] })],
    ['the stored definition has no list of steps', '{}'],
  ] as const) {
    it(`names it without a position when ${what}`, async () => {
      vi.mocked(runGuardedSavedWorkflow).mockResolvedValueOnce({
        ok: true, status: 'failed', runId: 'run-1', stepErrors: [{ stepId: OLD, error: 'boom' }],
      } as never);
      workflowDefinition = definition;
      const { seen } = await failOnce(['delivered']);
      const body = seen[0]!.body;
      expect(body).not.toContain('approve and send');
      expect(body).toContain('- A step: failed.');
    });
  }
});

describe('a failed scheduled workflow records whether its escalation reached anyone', () => {
  it('opens its thread with the engine\'s opener; the title is the thread\'s and the report\'s, quoted', async () => {
    const { seen } = await failOnce(['delivered']);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.opener).toBe('What happened with my automation?');
    expect(seen[0]!.title).toBe('✗ Nightly export');
    expect(seen[0]!.body.startsWith(WORKER_NOTICES.en.workflowIncomplete('Nightly export', undefined).slice(0, -1))).toBe(true);
  });

  it('gemeldet: a channel delivered the wakeup', async () => {
    const { escalation } = await failOnce(['delivered']);
    expect(escalation().outcome).toBe('delivered');
    expect(escalation().at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('nicht gemeldet: the only channel merely handled it', async () => {
    const { escalation } = await failOnce(['skipped']);
    expect(escalation().outcome).toBe('not_delivered');
  });

  it('nicht gemeldet: the channel failed', async () => {
    const { escalation } = await failOnce(['failed']);
    expect(escalation().outcome).toBe('not_delivered');
  });

  it('nicht gemeldet (kein Kanal): nothing registered', async () => {
    const { escalation } = await failOnce([]);
    expect(escalation().outcome).toBe('no_channel');
  });

  it('the start is on the trigger before the wakeup leaves', async () => {
    let seenAtSend: Escalation | undefined;
    const { escalation } = await failOnce([async (row) => { seenAtSend = row(); return 'delivered'; }]);
    expect(seenAtSend?.outcome).toBe('unconfirmed');
    expect(seenAtSend?.at).toBe(escalation().at);
    expect(escalation().outcome).toBe('delivered');
  });

  it('a channel that never answers leaves the escalation unconfirmed, not the previous outcome', async () => {
    const { escalation } = await failOnce([() => new Promise<ChannelOutcome>(() => { /* stalled endpoint */ })], false);
    expect(escalation().outcome).toBe('unconfirmed');
    expect(escalation().at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('the case and the chat reach the trigger, and a new start forgets the previous ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-escal-case-'));
    dirs.push(dir);
    const history = new RunHistory(join(dir, 'history.db'));
    const engineDb = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engineDb);
    closers.push(() => { try { history.close(); } catch { /* twice is fine */ } });
    closers.push(() => { try { engineDb.close(); } catch { /* twice is fine */ } });
    const manager = new TaskManager(history);
    engineDb.getDb().prepare("INSERT INTO workflows (id, name, definition_json) VALUES ('wf-1', 'W', '{}')").run();
    history.insertTrigger({ id: 'trg-4', title: 'x', source: 'cron', effect: 'run_workflow', scheduleCron: '0 9 * * *', nextRunAt: DUE, pipelineId: 'wf-1' });
    const first = '2026-01-01T09:00:00.000Z';
    const second = '2026-01-01T09:05:00.000Z';
    const storedCase = (): unknown => (engineDb.getDb().prepare("SELECT last_escalation_case AS c FROM triggers WHERE id = 'trg-4'").get() as { c: unknown }).c;
    // A question's chat is known at the start, and stands while no answer has come.
    expect(manager.startEscalation('trg-4', first, false, { threadId: 'session-1', kind: 'question' })).toBe(true);
    expect(history.getTrigger('trg-4')).toMatchObject({ last_escalation_outcome: 'unconfirmed', last_escalation_chat: { threadId: 'session-1', kind: 'question' } });
    expect(history.getTrigger('trg-4')?.last_escalation_case).toBeUndefined();
    expect(manager.recordEscalationOutcome('trg-4', 'not_delivered', first, { case: 'no_subscription' })).toBe(true);
    expect(history.getTrigger('trg-4')).toMatchObject({ last_escalation_outcome: 'not_delivered', last_escalation_case: 'no_subscription', last_escalation_chat: { threadId: 'session-1', kind: 'question' } });
    // An alert's chat is named only with the answer; the start had none.
    expect(manager.startEscalation('trg-4', second)).toBe(true);
    expect(history.getTrigger('trg-4')?.last_escalation_case).toBeUndefined();
    // Forgotten in the row too, not only hidden by the read beside `unconfirmed`.
    expect(storedCase()).toBeNull();
    expect(history.getTrigger('trg-4')?.last_escalation_chat).toBeUndefined();
    expect(manager.recordEscalationOutcome('trg-4', 'not_delivered', second, { case: 'send_failed', chat: { threadId: 'escalation-trg-4', kind: 'alert' } })).toBe(true);
    expect(history.getTrigger('trg-4')).toMatchObject({ last_escalation_case: 'send_failed', last_escalation_chat: { threadId: 'escalation-trg-4', kind: 'alert' } });
    // A case belongs to not_delivered only: a delivered answer keeps none, whatever it is handed.
    expect(manager.recordEscalationOutcome('trg-4', 'delivered', second, { case: 'send_failed' })).toBe(true);
    expect(history.getTrigger('trg-4')?.last_escalation_case).toBeUndefined();
    expect(storedCase()).toBeNull();
    // And a row that holds one beside another outcome, written by no writer here, reads as none.
    engineDb.getDb().prepare("UPDATE triggers SET last_escalation_outcome = 'delivered', last_escalation_case = 'send_failed' WHERE id = 'trg-4'").run();
    expect(history.getTrigger('trg-4')?.last_escalation_case).toBeUndefined();
    expect(history.getTrigger('trg-4')?.last_escalation_chat).toEqual({ threadId: 'escalation-trg-4', kind: 'alert' });
    // A value no writer produces reads as none rather than a guess.
    engineDb.getDb().prepare("UPDATE triggers SET last_escalation_outcome = 'not_delivered', last_escalation_case = 'maybe', last_escalation_chat_kind = 'note' WHERE id = 'trg-4'").run();
    expect(history.getTrigger('trg-4')?.last_escalation_case).toBeUndefined();
    expect(history.getTrigger('trg-4')?.last_escalation_chat).toBeUndefined();
  });

  it('the record reaches the trigger as the surface reads it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lynox-escal-read-'));
    dirs.push(dir);
    const history = new RunHistory(join(dir, 'history.db'));
    // A workflow here counts as stamped when it carries `confirmedAt`, as before the stamp bound its
    // steps (`workflow-stamp.ts`); the stamp's own tests are in workflow-stamp.test.ts.
    vi.spyOn(history, 'workflowStampState').mockImplementation((p) => (p.confirmedAt ? 'holds' : 'unconfirmed'));
    const engineDb = new EngineDb(join(dir, 'engine.db'));
    history.setVerbGraph(engineDb);
    closers.push(() => { try { history.close(); } catch { /* twice is fine */ } });
    closers.push(() => { try { engineDb.close(); } catch { /* twice is fine */ } });
    const manager = new TaskManager(history);
    engineDb.getDb().prepare("INSERT INTO workflows (id, name, definition_json) VALUES ('wf-1', 'W', '{}')").run();
    history.insertTrigger({ id: 'trg-2', title: 'x', source: 'cron', effect: 'run_workflow', scheduleCron: '0 9 * * *', nextRunAt: DUE, pipelineId: 'wf-1' });
    const first = '2026-01-01T09:00:00.000Z';
    const second = '2026-01-01T09:05:00.000Z';
    expect(manager.startEscalation('trg-2', first)).toBe(true);
    expect(history.getTrigger('trg-2')?.last_escalation_outcome).toBe('unconfirmed');
    expect(manager.recordEscalationOutcome('trg-2', 'not_delivered', first)).toBe(true);
    const rec = history.getTrigger('trg-2');
    expect(rec?.last_escalation_outcome).toBe('not_delivered');
    expect(rec?.last_escalation_at).toBe(first);
    // A newer escalation starts; the older one's late answer must not overwrite it.
    expect(manager.startEscalation('trg-2', second)).toBe(true);
    expect(manager.recordEscalationOutcome('trg-2', 'delivered', first)).toBe(false);
    expect(history.getTrigger('trg-2')?.last_escalation_outcome).toBe('unconfirmed');
    expect(manager.recordEscalationOutcome('trg-2', 'delivered', second)).toBe(true);
    expect(history.getTrigger('trg-2')?.last_escalation_outcome).toBe('delivered');
    // An older start retried after the newer one began (its first write failed) does not
    // take the record back, so neither it nor its answer can displace the newer escalation.
    expect(manager.startEscalation('trg-2', first, true)).toBe(false);
    expect(history.getTrigger('trg-2')?.last_escalation_at).toBe(second);
    expect(manager.recordEscalationOutcome('trg-2', 'not_delivered', first)).toBe(false);
    expect(history.getTrigger('trg-2')?.last_escalation_outcome).toBe('delivered');
    // A fresh start always lands, even behind a stored instant from a clock that was ahead.
    expect(manager.startEscalation('trg-2', '2026-01-01T10:00:00.000Z')).toBe(true);
    expect(manager.startEscalation('trg-2', first)).toBe(true);
    expect(history.getTrigger('trg-2')?.last_escalation_at).toBe(first);
    // A value no writer produces reads as no record rather than a guess.
    engineDb.getDb().prepare("UPDATE triggers SET last_escalation_outcome = 'maybe' WHERE id = 'trg-2'").run();
    expect(history.getTrigger('trg-2')?.last_escalation_outcome).toBeUndefined();
    expect(history.getTrigger('trg-2')?.last_escalation_at).toBeUndefined();
    // A retried start on a trigger that never escalated (the first write failed) lands, and
    // it marks the escalation unconfirmed until the answer is written.
    history.insertTrigger({ id: 'trg-3', title: 'y', source: 'cron', effect: 'run_workflow', scheduleCron: '0 9 * * *', nextRunAt: DUE, pipelineId: 'wf-1' });
    expect(manager.startEscalation('trg-3', first, true)).toBe(true);
    expect(history.getTrigger('trg-3')).toMatchObject({ last_escalation_at: first, last_escalation_outcome: 'unconfirmed' });
    expect(manager.recordEscalationOutcome('trg-3', 'delivered', first)).toBe(true);
    // An equal start is not later: a retry never re-opens the escalation it belongs to.
    expect(manager.startEscalation('trg-3', first, true)).toBe(false);
    expect(history.getTrigger('trg-3')?.last_escalation_outcome).toBe('delivered');
    // A gone trigger is not an error.
    expect(manager.startEscalation('nope', first)).toBe(false);
    expect(manager.recordEscalationOutcome('nope', 'delivered', first)).toBe(false);
  });

  // A test run by hand escalates nothing: the escalation wakes the owner and every device past the
  // worker's push filter, bumps the owner's chat and records a delivery the owner's mail hook reads.
  // The run's record keeps the failure. Mutation: escalate from a test run again → this fails; the
  // helper's stamped plan below is the counter-test.
  it('a test run by hand of a helper\'s workflow proposal that fails escalates nothing and records no escalation', async () => {
    const { escalated, escalation, ended } = await failOnce(['delivered'], false, 'mandate:helper@example.com', undefined, undefined, true);
    expect(ended()).toBe('failed');
    expect(escalated).toBe(0);
    expect(escalation()).toEqual({ at: null, outcome: null });
  });

  // A test run's end through the record-and-notify path leaves nowhere for the owner, so it goes
  // to its starter, as the standard path's end does. Mutation: drop the starter's copy → nobody hears.
  it('a test run by hand of a helper\'s workflow proposal that completes tells its end to the helper only', async () => {
    vi.mocked(runGuardedSavedWorkflow).mockResolvedValueOnce({ ok: true, status: 'completed', runId: 'run-1' } as never);
    const { ended, sent } = await failOnce(['delivered'], false, 'mandate:helper@example.com', undefined, undefined, true);
    expect(ended()).toBe('success');
    await vi.waitFor(() => { expect(sent.length).toBeGreaterThan(0); });
    expect(sent.map((m) => [m.audience, m.mandateId])).toEqual([['mandates', 'M-1']]);
    expect(sent[0]!.body).toContain(WORKER_NOTICES.en.workflowCompleted('run-1'));
  });

  it('a plan someone the owner let in set up escalates without its title and errors (PRD B6)', async () => {
    const helper = await failOnce(['delivered'], true, 'mandate:helper@example.com');
    const owner = await failOnce(['delivered']);
    const h = helper.seen[0]!;
    for (const text of [h.title, h.body]) {
      expect(text).not.toContain('Nightly export');
      expect(text).not.toContain('boom');
    }
    expect(h.title).toBe(WORKER_NOTICES.en.helperPlanFailedTitle({ address: 'helper@example.com', changed: false }));
    // The ids stay, so the agent can read the run with the owner.
    expect(h.body).toContain('run run-1');
    // Control: the owner's own plan names its title and its failed step; the step's error stays in
    // the run's record for the owner's plan too (U-201).
    expect(owner.seen[0]!.title).toContain('Nightly export');
    expect(owner.seen[0]!.body).toContain(WORKER_NOTICES.en.stepFailedItem('s1'));
    expect(owner.seen[0]!.body).not.toContain('boom');
  });

  it('a helper\'s change to the owner\'s plan counts the same, even after the owner\'s stamp', async () => {
    const edited = await failOnce(['delivered'], true, undefined, 'mandate:helper@example.com');
    // The owner's plan: the helper changed it, it did not set it up.
    expect(edited.seen[0]!.title).toBe(WORKER_NOTICES.en.helperPlanFailedTitle({ address: 'helper@example.com', changed: true }));
    expect(edited.seen[0]!.body).not.toContain('boom');
  });

  it('the owner\'s schedule of a workflow a helper wrote escalates without its errors', async () => {
    // The trigger is the owner's; the steps that failed are the helper's (`planMembers` at dispatch).
    const wf = await failOnce(['delivered'], true, undefined, undefined, 'mandate:helper@example.com');
    const w = wf.seen[0]!;
    for (const text of [w.title, w.body]) {
      expect(text).not.toContain('boom');
      expect(text).not.toContain('Nightly export');
    }
    // The trigger names no mandate, so the title does not either.
    expect(w.title).toBe(WORKER_NOTICES.en.helperPlanFailedTitle(undefined));
    expect(w.body).toContain('run run-1');
  });
});
