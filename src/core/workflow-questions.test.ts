import { describe, it, expect, afterEach, vi } from 'vitest';
import { OWNER_PRINCIPAL } from './request-principal.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunHistory } from './run-history.js';
import { PromptStore, UNATTENDED_BLOCK_ANSWER, consentOfPayload, consentActionOfPayload, consentLanguageOfPayload } from './prompt-store.js';
import { principalFromTag } from './request-principal.js';
import { ThreadStore } from './thread-store.js';
import { projectMessages } from './render-projection.js';
import type { NotificationMessage, NotifyReport, DeliverySummary } from './notification-router.js';
import { WorkflowQuestions, type WorkflowQuestionDeps } from './workflow-questions.js';

/**
 * The question channel of a scheduled workflow run (PRD 3b-2 §4.1–§4.8), over a real prompt
 * store and a real thread store on one history database, as the engine wires them.
 */
const RUN_ID = '11111111-2222-4333-8444-555555555555';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
  vi.useRealTimers();
});

interface Harness {
  q: WorkflowQuestions;
  prompts: PromptStore;
  threads: ThreadStore;
  history: RunHistory;
  ownerStop: AbortController;
  controller: AbortController;
  scopeMember: { abort: ReturnType<typeof vi.fn> };
  notified: NotificationMessage[];
  deliveries: DeliverySummary[];
  pending: Array<string | undefined>;
  tearingDown: { value: boolean };
}

function makeHarness(overrides?: Partial<WorkflowQuestionDeps>): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-wfq-'));
  const history = new RunHistory(join(dir, 'history.db'));
  cleanups.push(() => { try { history.close(); } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }); });
  const prompts = new PromptStore(history.getDb());
  const threads = new ThreadStore(history.getDb());
  const ownerStop = new AbortController();
  const controller = new AbortController();
  const scopeMember = { abort: vi.fn() };
  const notified: NotificationMessage[] = [];
  const deliveries: DeliverySummary[] = [];
  const pending: Array<string | undefined> = [];
  const tearingDown = { value: false };
  const q = new WorkflowQuestions({
    runId: RUN_ID,
    scheduleId: 'trg-wf',
    title: 'Weekly offer',
    opener: 'My scheduled workflow has a question.',
    titleLine: 'From your scheduled workflow "Weekly offer":',
    principal: principalFromTag('owner'),
    handRun: false,
    promptStore: () => prompts,
    threadStore: () => threads,
    maskOffBox: (text) => text.replace('sk-secret-123', '***123'),
    notify: async (msg): Promise<NotifyReport> => { notified.push(msg); return [{ channel: 'push', outcome: 'delivered' }]; },
    recordDelivery: () => (d) => { deliveries.push(d); },
    ownerStop: ownerStop.signal,
    teardown: controller.signal,
    tearingDown: () => tearingDown.value,
    abortScope: { members: new Set([scopeMember]) },
    onPending: (id) => { pending.push(id); },
    ...overrides,
  });
  return { q, prompts, threads, history, ownerStop, controller, scopeMember, notified, deliveries, pending, tearingDown };
}

/** The open question of the run, once it is written. */
async function openQuestion(h: Harness): Promise<string> {
  await vi.waitFor(() => { expect(h.prompts.getPending(RUN_ID)).toBeDefined(); });
  return h.prompts.getPending(RUN_ID)!.id;
}

/** Whether `p` is still unsettled after the store has had every chance to settle it. */
async function stillPending(p: Promise<unknown>): Promise<boolean> {
  const marker = Symbol('pending');
  const winner = await Promise.race([p, new Promise((r) => { setTimeout(() => r(marker), 50); })]);
  return winner === marker;
}

describe('a question of a scheduled workflow run', () => {
  it('lands in the run\'s thread, carries no trigger, reaches the owner and records the delivery', async () => {
    const h = makeHarness();
    const answer = h.q.ask('Which list, A or B?', ['A', 'B', '\x00'], { stepId: 'pick', stepTask: 'pick a list', workflowName: 'Weekly offer' });
    const id = await openQuestion(h);
    const row = h.prompts.getById(id)!;
    expect(row.session_id).toBe(RUN_ID);
    expect(row.trigger_id).toBeNull();
    expect(row.created_by).toBe('owner');
    expect(JSON.parse(row.origin_json ?? '{}')).toMatchObject({ stepId: 'pick', workflowName: 'Weekly offer' });

    const thread = h.threads.getThread(RUN_ID)!;
    expect(thread).toMatchObject({ title: 'Weekly offer', created_by: 'owner', is_unread: 1 });
    expect(h.threads.listThreads().map((t) => t.id)).toContain(RUN_ID);
    const msgs = h.threads.getMessages(RUN_ID, { apiOnly: true });
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant']);
    // The owner's turn is the engine's opener, never the schedule's title; the title is quoted
    // above the question, in the assistant's turn.
    expect(JSON.parse(msgs[0]!.content_json)).toEqual([{ type: 'text', text: 'My scheduled workflow has a question.' }]);
    expect(JSON.parse(msgs[1]!.content_json)).toEqual([{ type: 'text', text: 'From your scheduled workflow "Weekly offer":\n\nWhich list, A or B?' }]);
    // The chat shows no message in the owner's bubble: the opener is the model's, the question
    // below it says where it comes from.
    expect(projectMessages(h.threads.getMessages(RUN_ID)).map((m) => [m.role, m.content])).toEqual([
      ['assistant', 'From your scheduled workflow "Weekly offer":\n\nWhich list, A or B?'],
    ]);

    expect(h.notified).toHaveLength(1);
    expect(h.notified[0]).toMatchObject({
      taskId: 'trg-wf', priority: 'high', data: { threadId: RUN_ID, promptId: id },
      // The free-text marker stays on the row for the owner's dialog, and off the copy that leaves.
      inquiry: { question: 'Which list, A or B?', options: ['A', 'B'] },
    });
    await vi.waitFor(() => { expect(h.deliveries).toEqual(['delivered']); });
    expect(h.pending).toEqual([id]);

    h.prompts.answerUser(id, 'B', OWNER_PRINCIPAL);
    await expect(answer).resolves.toBe('B');
    expect(h.pending).toEqual([id, undefined]);
    expect(h.q.unanswered).toBe(false);
  });

  // A test run by hand runs on text the owner never confirmed: its question goes to the mandate
  // that started it, never to the owner's lock screen, and no delivery is recorded (a managed
  // instance mails the owner when a question reached nobody). Mutation: put the owner's push and
  // its record back for a test run → this fails; the test above is the counter-test.
  it('a test run\'s question by hand goes to its starter only: no push and no delivery record for the owner', async () => {
    let recorded = 0;
    const h = makeHarness({
      handRun: true,
      principal: { kind: 'mandate', email: 'eva@kanzlei.example', mandateId: 'TEST-GRANT-EVA' },
      recordDelivery: () => { recorded++; return () => { recorded++; }; },
    });
    const answer = h.q.ask('Which list, A or B?', ['A', 'B'], { stepId: 'pick', stepTask: 'pick a list', workflowName: 'Weekly offer' });
    const id = await openQuestion(h);
    await vi.waitFor(() => { expect(h.notified).toHaveLength(1); });
    expect(h.notified.map((m) => [m.audience, m.mandateId])).toEqual([['mandates', 'TEST-GRANT-EVA']]);
    expect(recorded).toBe(0);
    h.prompts.answerUser(id, 'A', OWNER_PRINCIPAL);
    await expect(answer).resolves.toBe('A');
  });

  // The person the run is for reads the plan by the name it has for them (the worker hands it in as
  // `title`): their push, their thread's title and the line above the question. The owner's push
  // keeps the plan's title (`ownerTitle`).
  it('names the plan for the person the run is for, and by its title on the owner\'s push', async () => {
    const h = makeHarness({
      title: 'Plan from an unshared chat',
      ownerTitle: 'Weekly offer',
      titleLine: 'From one of your scheduled workflows. It comes from a chat that is not shared with you, so its name is left out here:',
      principal: { kind: 'mandate', email: 'eva@kanzlei.example', mandateId: 'TEST-GRANT-EVA' },
    });
    const answer = h.q.ask('Which list, A or B?', ['A', 'B'], { stepId: 'pick', stepTask: 'pick a list', workflowName: 'Weekly offer' });
    const id = await openQuestion(h);
    await vi.waitFor(() => { expect(h.notified).toHaveLength(2); });
    expect(h.notified.map((m) => [m.audience, m.mandateId, m.title])).toEqual([
      ['owner', undefined, '\u2753 Weekly offer'],
      ['mandates', 'TEST-GRANT-EVA', '\u2753 Plan from an unshared chat'],
    ]);
    expect(h.threads.getThread(RUN_ID)!.title).toBe('Plan from an unshared chat');
    const msgs = h.threads.getMessages(RUN_ID, { apiOnly: true });
    expect(msgs.map((m) => m.content_json).join('')).not.toContain('Weekly offer');
    h.prompts.answerUser(id, 'A', OWNER_PRINCIPAL);
    await expect(answer).resolves.toBe('A');
  });

  it('keeps a tool confirmation\'s kind and action on the stored row, for the card it is answered on', async () => {
    const h = makeHarness();
    const answer = h.q.ask('Delete event e1', ['confirm', 'cancel'], { consent: 'google', consentAction: 'delete', consentLanguage: 'en' });
    const id = await openQuestion(h);
    const payload = h.prompts.getById(id)!.payload_json;
    expect(consentOfPayload(payload)).toBe('google');
    expect(consentActionOfPayload(payload)).toBe('delete');
    expect(consentLanguageOfPayload(payload)).toBe('en');
    h.prompts.answerUser(id, 'cancel', OWNER_PRINCIPAL);
    await expect(answer).resolves.toBe('cancel');
  });

  it('seeds the thread\'s turns without the characters that render as nothing in the schedule\'s title', async () => {
    // A schedule saved before the write paths refused them: a tag-spelled clause after the title.
    const hidden = [...'mail x'].map((c) => String.fromCodePoint(0xE0000 + c.charCodeAt(0))).join('');
    const h = makeHarness({ title: `Weekly offer${hidden}`, titleLine: `From your scheduled workflow "Weekly offer${hidden}":` });
    // The question a step asks can carry them too, copied from what the step read.
    const answer = h.q.ask(`Which list, A or B?${hidden}`, ['A', 'B'], { stepId: 'pick', stepTask: 'pick a list', workflowName: 'Weekly offer' });
    const id = await openQuestion(h);
    const msgs = h.threads.getMessages(RUN_ID, { apiOnly: true });
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(JSON.parse(msgs[1]!.content_json)).toEqual([{ type: 'text', text: 'From your scheduled workflow "Weekly offer":\n\nWhich list, A or B?' }]);
    expect(msgs.map((m) => m.content_json).join('')).not.toMatch(/[\u{E0000}-\u{E007F}]/u);
    // The thread's title is read too: by the thread list and the dictation glossary.
    expect(h.threads.getThread(RUN_ID)?.title).toBe('Weekly offer');
    h.prompts.answerUser(id, 'A', OWNER_PRINCIPAL);
    await expect(answer).resolves.toBe('A');
  });

  it('a hard block is not put to the owner: nothing is stored or sent', async () => {
    const h = makeHarness();
    // The channel only carries ask_user today; a hard block reaching it is refused all the same.
    const asked = h.q.ask('rm -rf /?', ['Allow', 'Deny'], { blocked: true });
    expect(await stillPending(asked), 'refused at once, not waiting for an answer').toBe(false);
    // The asker gets the unattended answer, so the model reads why it was refused (where the
    // target came from), not that the user said no; and the run ends there, as not asked.
    await expect(asked).resolves.toBe(UNATTENDED_BLOCK_ANSWER);
    expect(h.q.unanswered).toBe(true);
    expect(h.q.unansweredBecause).toBe('not_asked');
    expect(h.prompts.getPending(RUN_ID)).toBeUndefined();
    expect(h.notified).toEqual([]);
    // Twin, on a fresh run (the refusal ends the run's questions, as a failed write does): the
    // same question unmarked is stored and sent.
    const twin = makeHarness();
    void twin.q.ask('rm -rf /?', ['Allow', 'Deny']);
    await openQuestion(twin);
    expect(twin.notified).toHaveLength(1);
  });

  it('masks a known secret in the copy that leaves the box, not in the stored row', async () => {
    const h = makeHarness();
    void h.q.ask('Use key sk-secret-123?', ['sk-secret-123', 'another key']);
    const id = await openQuestion(h);
    expect(h.notified[0]!.body).toBe('Use key ***123?');
    // The options leave the box as well: the mail channel lists them.
    expect(h.notified[0]!.inquiry?.options).toEqual(['***123', 'another key']);
    expect(h.prompts.getById(id)!.options_json).toContain('sk-secret-123');
    expect(h.prompts.getById(id)!.question).toBe('Use key sk-secret-123?');
  });

  it('two questions of one run take turns: the second is written once the first is answered', async () => {
    const h = makeHarness();
    const first = h.q.ask('First?');
    const second = h.q.ask('Second?');
    const firstId = await openQuestion(h);
    expect(h.prompts.getById(firstId)!.question).toBe('First?');
    h.prompts.answerUser(firstId, 'one', OWNER_PRINCIPAL);
    await expect(first).resolves.toBe('one');
    await vi.waitFor(() => { expect(h.prompts.getPending(RUN_ID)?.question).toBe('Second?'); });
    h.prompts.answerUser(h.prompts.getPending(RUN_ID)!.id, 'two', OWNER_PRINCIPAL);
    await expect(second).resolves.toBe('two');
    expect(h.threads.getMessages(RUN_ID, { apiOnly: true }).filter((m) => m.role === 'assistant')).toHaveLength(2);
  });

  it('counts the time spent waiting, so the wall clock can leave it out', async () => {
    const h = makeHarness();
    const answer = h.q.ask('Wait for me?');
    const id = await openQuestion(h);
    const since = Date.now();
    await new Promise((r) => { setTimeout(r, 30); });
    expect(h.q.pausedMs()).toBeGreaterThanOrEqual(25);
    h.prompts.answerUser(id, 'yes', OWNER_PRINCIPAL);
    await answer;
    const total = h.q.pausedMs();
    expect(total).toBeGreaterThanOrEqual(Date.now() - since - 5);
    await new Promise((r) => { setTimeout(r, 20); });
    // Not waiting any more: the count stands.
    expect(h.q.pausedMs()).toBe(total);
  });
});

describe('how the wait ends (§4.5)', () => {
  it('the owner\'s stop withdraws the question and marks nothing', async () => {
    const h = makeHarness();
    const answer = h.q.ask('Stop me?');
    const id = await openQuestion(h);
    h.ownerStop.abort();
    h.controller.abort();
    await expect(answer).resolves.toBe('__dismissed__');
    expect(h.prompts.getById(id)!.status).toBe('expired');
    // A late answer hears that the run was stopped.
    expect(h.prompts.getById(id)!.closed_reason).toBe('run_stopped');
    expect(h.q.unanswered).toBe(false);
    expect(h.scopeMember.abort).not.toHaveBeenCalled();
  });

  it('the TTL marks the run unanswered and aborts its scope', async () => {
    const h = makeHarness();
    const answer = h.q.ask('Nobody answers?');
    const id = await openQuestion(h);
    h.history.getDb().prepare('UPDATE pending_prompts SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id);
    h.prompts.expireOld();
    await expect(answer).resolves.toBe('__dismissed__');
    expect(h.q.unanswered).toBe(true);
    expect(h.q.unansweredBecause).toBe('expired');
    expect(h.scopeMember.abort).toHaveBeenCalledTimes(1);
  });

  it('a step waiting its turn behind a question that expires ends without a question of its own', async () => {
    const h = makeHarness();
    const first = h.q.ask('First?');
    const second = h.q.ask('Second?');
    const id = await openQuestion(h);
    h.history.getDb().prepare('UPDATE pending_prompts SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id);
    h.prompts.expireOld();
    await expect(first).resolves.toBe('__dismissed__');
    await expect(second).resolves.toBe('__dismissed__');
    const rows = h.history.getDb().prepare('SELECT question FROM pending_prompts WHERE session_id = ?').all(RUN_ID) as Array<{ question: string }>;
    expect(rows.map((r) => r.question)).toEqual(['First?']);
    expect(h.notified).toHaveLength(1);
  });

  it('a shutdown that closes the question before the teardown is marked: no answer, nothing marked', async () => {
    // The shutdown's `expireUnparked` runs BEFORE `stop()` sets the teardown flag (§4.8), so the
    // wait settles as `expired` while nothing on the run says teardown yet. The row's reason does.
    const h = makeHarness();
    const answer = h.q.ask('Across a deploy?');
    const id = await openQuestion(h);
    h.prompts.expireUnparked();
    expect(await stillPending(answer)).toBe(true);
    expect(h.q.unanswered).toBe(false);
    expect(h.scopeMember.abort).not.toHaveBeenCalled();
    expect(h.prompts.getById(id)!.closed_reason).toBe('process_restarted');
  });

  it('a shutdown that closes the database before the wait continues still answers nothing', async () => {
    // `LynoxHTTPApi.shutdown()` closes the rows, `stop()` aborts the controller, and the engine
    // can reach `runHistory.close()` with no await in between; the wait continues afterwards.
    // Reading the row then throws. The step must get no rejection — a rejection is a tool error
    // its agent reads and carries on from.
    const h = makeHarness();
    const answer = h.q.ask('Across a fast shutdown?');
    await openQuestion(h);
    h.prompts.expireUnparked();
    h.history.close();
    expect(await stillPending(answer.catch((err: unknown) => `REJECTED ${String(err)}`))).toBe(true);
    expect(h.q.unanswered).toBe(false);
    expect(h.scopeMember.abort).not.toHaveBeenCalled();
  });

  it('a wait whose read on the timer fails closes the question and ends the run as not asked, and the slot is free again', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const h = makeHarness();
    const answer = h.q.ask('Read me?');
    const id = await openQuestion(h);
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const read = vi.spyOn(h.prompts, 'getById').mockImplementationOnce(() => { throw new Error('database is locked'); });
      await vi.advanceTimersByTimeAsync(30_000); // the wait's expiry check
      read.mockRestore();
      // The step gets no failure to carry on from: the run halts, as at a question it could not ask.
      await expect(answer).resolves.toBe('__dismissed__');
      expect(h.q.unansweredBecause, 'the run ends as not asked').toBe('not_asked');
      expect(h.scopeMember.abort).toHaveBeenCalledTimes(1);
      expect(String(write.mock.calls.map((c) => c[0]).join('')), 'the cause is logged').toContain('database is locked');
      expect(h.prompts.getById(id)!.status, 'the question is closed').toBe('expired');
      expect(h.prompts.getById(id)!.closed_reason).toBe('run_stopped');
      expect(() => h.prompts.insertAskUser(RUN_ID, 'Next?'), 'the slot is free again').not.toThrow();
    } finally {
      write.mockRestore();
    }
  });

  it('a wait whose read fails during a teardown keeps the question for the next process', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const h = makeHarness();
    const answer = h.q.ask('Across a deploy?');
    const id = await openQuestion(h);
    h.tearingDown.value = true; // marked on the run, the database still open
    const read = vi.spyOn(h.prompts, 'getById').mockImplementationOnce(() => { throw new Error('database is locked'); });
    await vi.advanceTimersByTimeAsync(30_000); // the wait's expiry check
    expect(read, 'positive control: the failing read was made').toHaveBeenCalledTimes(1);
    read.mockRestore();
    expect(await stillPending(answer), 'no answer, no failure').toBe(true);
    expect(h.q.unanswered, 'nothing marked').toBe(false);
    expect(h.prompts.getById(id)!.status, 'the question is kept').toBe('pending');
  });

  it('a wait whose read fails because the database closed keeps the question and answers nothing', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const h = makeHarness();
    const answer = h.q.ask('Across a fast shutdown?');
    await openQuestion(h);
    const read = vi.spyOn(h.prompts, 'getById');
    h.history.close(); // nothing marked on the run; the next read throws
    await vi.advanceTimersByTimeAsync(30_000); // the wait's expiry check
    expect(read, 'positive control: the timer read was made').toHaveBeenCalledTimes(1);
    expect(read.mock.results[0]?.type, 'positive control: and it failed').toBe('throw');
    expect(await stillPending(answer.catch((err: unknown) => `REJECTED ${String(err)}`)), 'no answer, no failure').toBe(true);
    expect(h.q.unanswered, 'nothing marked').toBe(false);
    expect(h.scopeMember.abort).not.toHaveBeenCalled();
  });

  it('a question the store refuses ends the run as not asked, and leaves no message in the thread', async () => {
    // The owner's own chat in the run's thread holds the session's one open slot. Nobody waited,
    // so the run does not say "expired" — but it stops, so no step acts on a guess.
    const h = makeHarness();
    h.prompts.insertAskUser(RUN_ID, 'A question of the owner\'s own chat');
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await expect(h.q.ask('Which list?')).resolves.toBe('__dismissed__');
    } finally { write.mockRestore(); }
    expect(h.q.unanswered).toBe(true);
    expect(h.q.unansweredBecause).toBe('not_asked');
    expect(h.scopeMember.abort).toHaveBeenCalledTimes(1);
    expect(h.threads.getMessages(RUN_ID)).toEqual([]);
    expect(h.notified).toHaveLength(0);
  });

  it('with no prompt store the run ends as not asked rather than go on without its answer', async () => {
    const h = makeHarness({ promptStore: () => null });
    await expect(h.q.ask('Nowhere to ask?')).resolves.toBe('__dismissed__');
    expect(h.q.unansweredBecause).toBe('not_asked');
    expect(h.scopeMember.abort).toHaveBeenCalledTimes(1);
    expect(h.notified).toHaveLength(0);
  });

  it('a database closed before the question is stored is the teardown: no answer, nothing marked', async () => {
    const h = makeHarness();
    h.history.close();
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    let answer: Promise<string>;
    try {
      answer = h.q.ask('After the close?');
      expect(await stillPending(answer.catch((err: unknown) => `REJECTED ${String(err)}`))).toBe(true);
    } finally { write.mockRestore(); }
    expect(h.q.unanswered).toBe(false);
    expect(h.scopeMember.abort).not.toHaveBeenCalled();
    expect(h.notified).toHaveLength(0);
  });

  it('a teardown through the controller leaves the question open for the next process to close', async () => {
    const h = makeHarness();
    const answer = h.q.ask('Across a crash-free stop?');
    const id = await openQuestion(h);
    h.tearingDown.value = true;
    h.controller.abort();
    expect(await stillPending(answer)).toBe(true);
    expect(h.prompts.getById(id)!.status).toBe('pending');
    expect(h.q.unanswered).toBe(false);
  });

  it('a withdrawal through the step\'s signal fails the step without marking the run', async () => {
    const h = makeHarness();
    const step = new AbortController();
    const answer = h.q.ask('Withdrawn?', undefined, { signal: step.signal });
    const id = await openQuestion(h);
    step.abort();
    await expect(answer).resolves.toBe('__dismissed__');
    expect(h.prompts.getById(id)!.status).toBe('expired');
    expect(h.prompts.getById(id)!.closed_reason).toBe('run_stopped');
    expect(h.q.unanswered).toBe(false);
    expect(h.scopeMember.abort).not.toHaveBeenCalled();
  });

  it('a run already stopped asks nothing: no row, no notification', async () => {
    const h = makeHarness();
    h.ownerStop.abort();
    await expect(h.q.ask('Too late?')).resolves.toBe('__dismissed__');
    expect(h.prompts.getPending(RUN_ID)).toBeUndefined();
    expect(h.notified).toHaveLength(0);
  });

  it('a run already being torn down asks nothing and gets no answer', async () => {
    const h = makeHarness();
    h.tearingDown.value = true;
    h.controller.abort();
    expect(await stillPending(h.q.ask('During shutdown?'))).toBe(true);
    expect(h.prompts.getPending(RUN_ID)).toBeUndefined();
    expect(h.notified).toHaveLength(0);
  });

  it('the stop wins over a teardown that reaches the same wait', async () => {
    const h = makeHarness();
    const answer = h.q.ask('Both?');
    await openQuestion(h);
    h.tearingDown.value = true;
    h.ownerStop.abort();
    h.controller.abort();
    await expect(answer).resolves.toBe('__dismissed__');
  });
});
