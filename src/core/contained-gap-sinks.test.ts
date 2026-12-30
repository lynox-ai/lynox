/**
 * What a store connection's erasure removes that its contained chats left outside the chats: the
 * mails their runs and the runs of the plans it erases queued for approval (waited on while one is
 * being sent), and the plans and workflows a contained chat made and only those chats wrote. A plan
 * another chat also wrote, or one the owner made, stays and is counted. A user's delete of one chat
 * runs neither. Real engine.db and history.db.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EngineDb } from './engine-db.js';
import { ApiStore, type ApiProfile } from './api-store.js';
import { ConnectionStore } from './connection-store.js';
import { Containment, type ScrubRunStopper } from './containment.js';
import { ContainmentMirror, HISTORY_MARKERS_DDL } from './history-markers.js';
import { RunHistory } from './run-history.js';
import { ThreadStore } from './thread-store.js';
import { PromptStore } from './prompt-store.js';
import { ContainedSinkRegistry } from './contained-sinks.js';
import { eraseThreads, registerThreadContentSinks } from './thread-erasure.js';
import { TriggerStore } from './trigger-store.js';
import { WorkflowStore } from './workflow-store.js';
import { recordContentChat, readContentChats } from './content-chats.js';
import { APPROVAL_CLAIM_STALE_MS } from './approval-store.js';
import { CONTAINED_GAP_SINKS, registerContainedGapSinks } from './contained-gap-sinks.js';
import { APPROVALS_WAIT, ContainmentErasure, setContainmentErasureForTests, type ErasurePlanRunStopper } from './containment-erasure.js';
import { ApprovalStore } from './approval-store.js';
import { ERASED_PLANS, erasedPlanIds, plansOfErasure, workflowIsErased, workflowsOfErasure } from './erased-plans.js';
import { runAsRunOfPlan } from './plan-run-context.js';
import { madeFromChatOf } from '../tools/builtin/private-thread.js';
import type { SecretStoreLike } from '../types/index.js';

const NO_LIVE_RUNS: ScrubRunStopper = { activeIn: () => [], abortThreads: () => [], isActive: () => false };

const X = 'shop-acme';
const Y = 'shop-other';
const MAIL = 'Bestellung 4711 an Musterladen';

function storeProfile(id: string, shop: string): ApiProfile {
  return {
    id, name: id, base_url: `https://${shop}.myshopify.com`, description: 'store',
    auth: { type: 'oauth2', oauth: { preset_id: 'shopify', preset_params: { shop }, client_id_key: 'S_CID', client_secret_key: 'S_CSECRET' } },
    custom_endpoint_ack: { accepted: true, hosts: [`${shop}.myshopify.com`], accepted_at: '2026-10-18T00:00:00.000Z' },
  } as ApiProfile;
}

let dir: string;
let engine: EngineDb;
let history: RunHistory;
let threads: ThreadStore;
let prompts: PromptStore;
let mirror: ContainmentMirror;
let containment: Containment;
let store: ApiStore;
let now: Date;
let restoreSwitch: () => void;
let stderr: ReturnType<typeof vi.spyOn>;

function registry(): ContainedSinkRegistry {
  const r = new ContainedSinkRegistry();
  registerThreadContentSinks(r, {
    knowledgeLayer: () => ({ markThreadDeleted: () => 1 }),
    durableStore: async () => null,
    threadStore: () => threads,
    promptStore: () => prompts,
    env: { LYNOX_DEBUG_WIRE_SINK: join(dir, 'none'), LYNOX_DEBUG_WIRE_RAW_SINK: join(dir, 'none-raw') },
  });
  registerContainedGapSinks(r, {
    triggers: () => new TriggerStore(engine),
    workflows: () => {
      const wf = new WorkflowStore(engine);
      const reads = history.workflowRunReads();
      return { removeExact: (id: string) => wf.removeExact(id, reads) };
    },
    now: () => now.getTime(),
  });
  return r;
}

function erasure(planRuns: ErasurePlanRunStopper | null = null, waitBoundMs = 30): ContainmentErasure {
  const secrets = { resolve: () => null, explainUnresolved: () => undefined, deleteSecret: () => true } as unknown as SecretStoreLike;
  return new ContainmentErasure({
    db: engine.getDb(), mirror, apiStore: () => store, containment: () => containment, secretStore: () => secrets,
    runs: () => null, planRuns: () => planRuns, waitBoundMs, historyDb: () => history.getDb(), sinks: () => registry(), now: () => now,
  });
}

/**
 * Runs of plans in flight, as the worker loop holds them: one run per plan at a time; a stop is
 * requested for a run only once it reads aborts (`readsAbortAfter` asks of that run) and only
 * once per run, and a stopped run has ended by the next look. `restartsAfterStop` new runs of
 * each plan start as a stopped one ends. Each stop records whether the trigger row was still
 * there, i.e. whether it came before the sinks deleted.
 */
function planRunsInFlight(ids: readonly string[], readsAbortAfter = 0, restartsAfterStop = 0): ErasurePlanRunStopper & { asked: string[]; stops: string[]; rowAtStop: Record<string, number> } {
  const runs = new Map(ids.map((p) => [p, { asks: 0, stopRequested: false }]));
  const restarts = new Map(ids.map((p) => [p, restartsAfterStop]));
  const asked: string[] = [];
  const stops: string[] = [];
  const rowAtStop: Record<string, number> = {};
  return {
    asked, stops, rowAtStop,
    stopPlanRuns(planIds) {
      const stopped: string[] = [];
      for (const p of planIds) {
        asked.push(p);
        const run = runs.get(p);
        if (run === undefined || run.stopRequested || ++run.asks <= readsAbortAfter) continue;
        run.stopRequested = true;
        rowAtStop[p] = count('SELECT COUNT(*) AS n FROM triggers WHERE id = ?', p);
        stops.push(p);
        stopped.push(p);
      }
      return stopped;
    },
    isPlanRunning(planId) {
      const run = runs.get(planId);
      if (run === undefined) return false;
      if (!run.stopRequested) return true;
      runs.delete(planId);
      const left = restarts.get(planId) ?? 0;
      if (left === 0) return false;
      restarts.set(planId, left - 1);
      runs.set(planId, { asks: 0, stopRequested: false });
      return true;
    },
  };
}

/** A chat contained for `connectionId`, with one run. */
function containedChat(t: string, connectionId: string): string {
  threads.createThread(t, { title: t });
  containment.contain({ kind: 'thread', id: t }, { kind: 'api', connectionId }, 'acme.myshopify.com');
  return history.insertRun({ sessionId: t, taskText: `task ${t}`, modelTier: 'sonnet', modelId: 'm' });
}

/** A chat no store connection contains, with one run. */
function freeChat(t: string): string {
  threads.createThread(t, { title: t });
  return history.insertRun({ sessionId: t, taskText: `task ${t}`, modelTier: 'sonnet', modelId: 'm' });
}

let seq = 0;
/** A queued mail whose origin names `origin`, in `status`. */
function queuedMail(origin: { runId?: string; rootRunId?: string; threadId?: string; triggerId?: string }, status = 'pending', claimedAt: string | null = null): string {
  const id = `ap-${++seq}`;
  return rawMail(id, JSON.stringify({ source: 'run', triggerId: null, ...origin }), status, claimedAt);
}

/** When a queued mail lapses: far past any real clock, because the queue's own calls here
 *  read the real time, not the test's `now` (`store.decide` on a late mail does). */
const NEVER_LAPSES = '9999-12-31T00:00:00.000Z';

function rawMail(id: string, originJson: string, status = 'pending', claimedAt: string | null = null): string {
  engine.getDb().prepare(`INSERT INTO approval_entries (id, kind, payload_json, origin_json, dedup_key, checksum, binding, status, created_at, expires_at, claimed_at)
    VALUES (?, 'mail_send', ?, ?, ?, 'c', 'keyed', ?, '2026-12-15T08:00:00.000Z', ?, ?)`)
    .run(id, JSON.stringify({ to: ['kunde@example.invalid'], subject: MAIL, body: MAIL }), originJson, `dk-${id}`, status, NEVER_LAPSES, claimedAt);
  return id;
}

const count = (sql: string, ...args: unknown[]): number => (engine.getDb().prepare(sql).get(...args) as { n: number }).n;
const approvals = (): string[] => (engine.getDb().prepare('SELECT id FROM approval_entries ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id);

/** Who made the row: a chat (`created_from_chat` = 1), or the owner on their own page (none recorded). */
type Maker = 'chat' | 'owner';

function plan(id: string, chats: readonly string[], workflow?: string, maker: Maker = 'chat'): void {
  engine.getDb().prepare('INSERT INTO triggers (id, title, target_workflow_id, effect, created_from_chat) VALUES (?, ?, ?, ?, ?)')
    .run(id, `Plan ${MAIL}`, workflow ?? null, workflow === undefined ? 'notify' : 'run_workflow', maker === 'chat' ? 1 : null);
  recordContentChat(engine.getDb(), 'trigger', id, chats);
}

function workflow(id: string, chats: readonly string[], maker: Maker = 'chat'): void {
  engine.getDb().prepare("INSERT INTO workflows (id, name, definition_json, created_from_chat) VALUES (?, ?, '{}', ?)").run(id, `Workflow ${MAIL}`, maker === 'chat' ? 1 : null);
  recordContentChat(engine.getDb(), 'workflow', id, chats);
}

const triggersOf = (): TriggerStore => new TriggerStore(engine);
const madeFromChat = (table: 'triggers' | 'workflows', id: string): unknown =>
  (engine.getDb().prepare(`SELECT created_from_chat AS c FROM ${table} WHERE id = ?`).get(id) as { c: unknown }).c;

async function erase(e: ContainmentErasure): Promise<string> {
  const begun = e.begin(X);
  if (begun.kind !== 'started') throw new Error(`fixture: begin answered ${begun.kind}`);
  await e.runOnce(begun.id);
  return begun.id;
}

const state = (id: string): string => (engine.getDb().prepare('SELECT state FROM containment_erasures WHERE id = ?').get(id) as { state: string }).state;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lynox-gap-sinks-'));
  engine = new EngineDb(join(dir, 'engine.db'), '');
  history = new RunHistory(join(dir, 'history.db'));
  history.getDb().exec(HISTORY_MARKERS_DDL);
  threads = new ThreadStore(history.getDb());
  prompts = new PromptStore(history.getDb());
  mirror = new ContainmentMirror(history.getDb());
  // No chat run is live, so the erasure's host step closes the connection's hosts before the release.
  containment = new Containment(engine.getDb(), mirror, () => NO_LIVE_RUNS);
  store = new ApiStore();
  store.setConnectionStore(new ConnectionStore(engine));
  // The cleanup's directory, absent here: the erasure's files step finds it empty.
  store.configureFlatFilePass({ apisDir: join(dir, 'apis'), dataDir: dir, startState: 'done', engine: { path: engine.path, openedIno: engine.openedIno } });
  expect(store.save(storeProfile(X, 'acme'))).toMatchObject({ ok: true });
  expect(store.save(storeProfile(Y, 'other'))).toMatchObject({ ok: true });
  now = new Date('2026-12-15T09:00:00.000Z');
  restoreSwitch = setContainmentErasureForTests(true);
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});

afterEach(() => {
  stderr.mockRestore();
  restoreSwitch();
  engine.close();
  history.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('the mails a contained chat\'s runs queued', () => {
  it('are gone after the erasure, by the run, the run it was spawned from, or the chat; the others stay', async () => {
    const runX = containedChat('t-x', X);
    const runY = containedChat('t-y', Y);
    const runFree = freeChat('t-free');
    const byRun = queuedMail({ runId: runX }, 'pending');
    const byRoot = queuedMail({ runId: 'child-of-x', rootRunId: runX }, 'approved');
    const byThread = queuedMail({ threadId: 't-x' }, 'done');
    const unknownX = queuedMail({ runId: runX }, 'unknown');
    const ofY = queuedMail({ runId: runY, threadId: 't-y' });
    const ofFree = queuedMail({ runId: runFree, threadId: 't-free' });
    const e = erasure();
    const id = await erase(e);
    expect(state(id)).toBe('done');
    expect(approvals()).toEqual([ofY, ofFree].sort());
    for (const gone of [byRun, byRoot, byThread, unknownX]) expect(approvals()).not.toContain(gone);
    expect(e.view(id)!.steps['approvals']).toEqual({ state: 'done', count: 4 });
    expect(e.view(id)!.approvalsRemovedAfterSending).toBe(0);
    // No plan to record: no step for it either.
    expect(e.view(id)!.steps[ERASED_PLANS]).toBeUndefined();
  });

  it('waits while one of them is being sent, then removes it and counts it', async () => {
    containedChat('t-x', X);
    const sending = queuedMail({ threadId: 't-x' }, 'executing', '2026-12-15T08:59:00.000Z');
    const e = erasure();
    const id = await erase(e);
    expect(state(id)).toBe('running');
    expect(approvals()).toEqual([sending]);
    expect(e.view(id)!.approvalsRemovedAfterSending).toBe(0);
    // The send is recorded: the executor finishes the entry.
    engine.getDb().prepare("UPDATE approval_entries SET status = 'done', executed_at = '2026-12-15T09:00:30.000Z' WHERE id = ?").run(sending);
    await e.runOnce(id);
    expect(state(id)).toBe('done');
    expect(approvals()).toEqual([]);
    expect(e.view(id)!.approvalsRemovedAfterSending).toBe(1);
  });

  it('stops waiting once the claim is older than the stale time, and removes the entry', async () => {
    containedChat('t-x', X);
    queuedMail({ threadId: 't-x' }, 'executing', '2026-12-15T08:59:00.000Z');
    const e = erasure();
    const id = await erase(e);
    expect(state(id)).toBe('running');
    now = new Date(Date.parse('2026-12-15T08:59:00.000Z') + APPROVAL_CLAIM_STALE_MS + 1000);
    await e.runOnce(id);
    expect(state(id)).toBe('done');
    expect(approvals()).toEqual([]);
    expect(e.view(id)!.approvalsRemovedAfterSending).toBe(1);
  });

  it('are gone when a plan the erasure deletes queued them from its own run, or a plan that runs a workflow it deletes', async () => {
    containedChat('t-x', X);
    freeChat('t-free');
    plan('plan-x', ['t-x']);
    workflow('wf-x', ['t-x']);
    plan('plan-free-runs-wf', ['t-free'], 'wf-x');
    plan('plan-free', ['t-free']);
    // A plan's run files under a thread of its own, which no store connection contains, or none at all.
    const ofPlan = queuedMail({ runId: 'run-of-plan', threadId: 'plan-run-thread', triggerId: 'plan-x' });
    const ofWorkflowPlan = queuedMail({ runId: 'run-of-wf-plan', triggerId: 'plan-free-runs-wf' });
    const ofFreePlan = queuedMail({ runId: 'run-of-free-plan', triggerId: 'plan-free' });
    const e = erasure();
    const id = await erase(e);
    expect(state(id)).toBe('done');
    expect(approvals()).toEqual([ofFreePlan]);
    for (const gone of [ofPlan, ofWorkflowPlan]) expect(approvals()).not.toContain(gone);
    expect(e.view(id)!.steps['approvals']).toEqual({ state: 'done', count: 2 });
  });

  it('waits for a send of a plan the erasure deletes, too', async () => {
    containedChat('t-x', X);
    plan('plan-x', ['t-x']);
    const sending = queuedMail({ runId: 'run-of-plan', threadId: 'plan-run-thread', triggerId: 'plan-x' }, 'executing', '2026-12-15T08:59:00.000Z');
    const e = erasure();
    const id = await erase(e);
    expect(state(id)).toBe('running');
    expect(approvals()).toEqual([sending]);
    expect(count("SELECT COUNT(*) AS n FROM triggers WHERE id = 'plan-x'")).toBe(1);
  });

  it('a plan it deletes is recorded first; the queue then refuses a mail its run files or one it approves, after the plan is gone', async () => {
    containedChat('t-x', X);
    plan('plan-x', ['t-x']);
    const store = new ApprovalStore(engine);
    const fileFor = (triggerId: string, runId: string) => store.file({
      filing: { kind: 'mail_send', payload: { accountId: 'acc-1', fromAddress: 'owner@example.invalid', to: [{ address: 'kunde@example.invalid' }], cc: [], bcc: [], subject: MAIL, bodyText: MAIL, trackFollowup: null } },
      origin: { source: 'task', triggerId, runId, rootRunId: runId, threadId: 'plan-run-thread' }, createdBy: 'owner', mandateId: null,
    });
    const before = fileFor('plan-x', 'run-before');
    if (!before.ok) throw new Error('fixture: filing refused');
    const e = erasure();
    const id = await erase(e);
    expect(state(id)).toBe('done');
    expect(plansOfErasure(engine.getDb(), id)).toEqual(['plan-x']);
    expect(e.readSinks(id)[ERASED_PLANS]).toEqual({ state: 'done', count: 1, held: ['plan-x'] });
    expect(count("SELECT COUNT(*) AS n FROM triggers WHERE id = 'plan-x'")).toBe(0);
    expect(approvals()).toEqual([]);
    // The plan's run is still going: what it files now names the erased plan.
    expect(fileFor('plan-x', 'run-after')).toEqual({ ok: false, reason: 'plan_erased' });
    expect(fileFor('plan-other', 'run-other').ok).toBe(true);
    // One that got in some other way cannot be approved.
    const late = rawMail('ap-late', JSON.stringify({ source: 'task', triggerId: 'plan-x', runId: 'run-late', rootRunId: 'run-late', threadId: 'plan-run-thread' }));
    const shown = store.get(late);
    expect(shown).not.toBeNull();
    expect(store.decide(late, { action: 'approve', checksum: shown!.checksum }, 'owner')).toEqual({ ok: false, reason: 'plan_erased' });
  });

  it('an earlier erasure whose plans are unknown holds up no later one: it deletes the plans and mails, while the queue still refuses another plan\'s mail', async () => {
    // An earlier, finished erasure whose record did not read when the plans moved to their table,
    // and whose progress record does not read either.
    engine.getDb().prepare(`INSERT INTO containment_erasures (id, kind, connection_id, cause, phase, phase_no, state, marked_at, deadline, sinks_json)
      VALUES ('er-old', 'api', ?, 'owner_remove', 'own_done', 5, 'done', '2026-11-01T08:00:00.000Z', '2026-12-01T08:00:00.000Z', '{"erased-plans":')`).run(Y);
    engine.getDb().prepare("INSERT INTO erased_plans_unknown (erasure_id) VALUES ('er-old')").run();
    const run = containedChat('t-x', X);
    plan('plan-x', ['t-x']);
    const ofPlan = queuedMail({ runId: 'run-of-plan', threadId: 'plan-run-thread', triggerId: 'plan-x' });
    const ofChat = queuedMail({ runId: run });
    const e = erasure();
    const id = await erase(e);
    expect(state(id)).toBe('done');
    expect(count("SELECT COUNT(*) AS n FROM triggers WHERE id = 'plan-x'")).toBe(0);
    for (const gone of [ofPlan, ofChat]) expect(approvals()).not.toContain(gone);
    expect(plansOfErasure(engine.getDb(), id)).toEqual(['plan-x']);
    expect([...erasedPlanIds(engine.getDb())]).toEqual(['plan-x']);
    // The gates hold every plan back that is not recorded: the earlier erasure's plans are unknown.
    const queue = new ApprovalStore(engine);
    expect(() => queue.file({
      filing: { kind: 'mail_send', payload: { accountId: 'acc-1', fromAddress: 'owner@example.invalid', to: [{ address: 'kunde@example.invalid' }], cc: [], bcc: [], subject: MAIL, bodyText: MAIL, trackFollowup: null } },
      origin: { source: 'task', triggerId: 'plan-other', runId: 'run-other', rootRunId: 'run-other', threadId: 'plan-run-thread' }, createdBy: 'owner', mandateId: null,
    })).toThrow('does not read');
  });

  it('its own progress record that does not read from the start costs no plan: it records the plans, stops their runs, deletes, and the plans stay refused', async () => {
    containedChat('t-x', X);
    plan('plan-x', ['t-x']);
    const queued = queuedMail({ runId: 'run-of-plan', threadId: 'plan-run-thread', triggerId: 'plan-x' });
    const runs = planRunsInFlight(['plan-x']);
    const e = erasure(runs);
    const begun = e.begin(X);
    if (begun.kind !== 'started') throw new Error(`fixture: begin answered ${begun.kind}`);
    engine.getDb().prepare('UPDATE containment_erasures SET sinks_json = ? WHERE id = ?').run('{"bulk-stop":null,"erased-plans":', begun.id);
    await e.runOnce(begun.id);
    expect(state(begun.id)).toBe('done');
    expect(plansOfErasure(engine.getDb(), begun.id)).toEqual(['plan-x']);
    expect(runs.stops).toEqual(['plan-x']);
    expect(runs.rowAtStop).toEqual({ 'plan-x': 1 });
    expect(count("SELECT COUNT(*) AS n FROM triggers WHERE id = 'plan-x'")).toBe(0);
    expect(approvals()).not.toContain(queued);
    const queue = new ApprovalStore(engine);
    expect(queue.file({
      filing: { kind: 'mail_send', payload: { accountId: 'acc-1', fromAddress: 'owner@example.invalid', to: [{ address: 'kunde@example.invalid' }], cc: [], bcc: [], subject: MAIL, bodyText: MAIL, trackFollowup: null } },
      origin: { source: 'task', triggerId: 'plan-x', runId: 'run-after', rootRunId: 'run-after', threadId: 'plan-run-thread' }, createdBy: 'owner', mandateId: null,
    })).toEqual({ ok: false, reason: 'plan_erased' });
  });

  it('its own progress record that stops reading after it recorded a plan loses no plan: the next attempt deletes, writes the progress anew, and the plan stays refused', async () => {
    containedChat('t-x', X);
    plan('plan-x', ['t-x']);
    // A send of the plan's mail keeps the first attempt waiting after it recorded the plan.
    const sending = queuedMail({ runId: 'run-of-plan', threadId: 'plan-run-thread', triggerId: 'plan-x' }, 'executing', '2026-12-15T08:59:00.000Z');
    const queued = queuedMail({ runId: 'run-of-plan-2', threadId: 'plan-run-thread', triggerId: 'plan-x' });
    const e = erasure();
    const id = await erase(e);
    expect(state(id)).toBe('running');
    expect(plansOfErasure(engine.getDb(), id)).toEqual(['plan-x']);
    // Damage that leaves the plans' step parseable but the steps before it not.
    engine.getDb().prepare('UPDATE containment_erasures SET sinks_json = ? WHERE id = ?')
      .run(JSON.stringify({ 'approvals-wait': null, [ERASED_PLANS]: { state: 'done', count: 1, held: ['plan-x'] } }), id);
    // The send ends; the next attempt goes on to delete.
    engine.getDb().prepare("UPDATE approval_entries SET status = 'done' WHERE id = ?").run(sending);
    await e.runOnce(id);
    expect(state(id)).toBe('done');
    expect(count("SELECT COUNT(*) AS n FROM triggers WHERE id = 'plan-x'")).toBe(0);
    expect(approvals()).not.toContain(queued);
    expect(plansOfErasure(engine.getDb(), id)).toEqual(['plan-x']);
    expect(e.readSinks(id)[ERASED_PLANS]).toEqual({ state: 'done', count: 1, held: ['plan-x'] });
    const queue = new ApprovalStore(engine);
    expect(queue.file({
      filing: { kind: 'mail_send', payload: { accountId: 'acc-1', fromAddress: 'owner@example.invalid', to: [{ address: 'kunde@example.invalid' }], cc: [], bcc: [], subject: MAIL, bodyText: MAIL, trackFollowup: null } },
      origin: { source: 'task', triggerId: 'plan-x', runId: 'run-after', rootRunId: 'run-after', threadId: 'plan-run-thread' }, createdBy: 'owner', mandateId: null,
    })).toEqual({ ok: false, reason: 'plan_erased' });
  });

  it('a plan an older image put back recorded in the step alone is taken into the table on the next attempt: its approved mail is not claimed, and the list only grows', async () => {
    containedChat('t-x', X);
    plan('plan-x', ['t-x']);
    const store = new ApprovalStore(engine);
    const filed = store.file({
      filing: { kind: 'mail_send', payload: { accountId: 'acc-1', fromAddress: 'owner@example.invalid', to: [{ address: 'kunde@example.invalid' }], cc: [], bcc: [], subject: MAIL, bodyText: MAIL, trackFollowup: null } },
      origin: { source: 'task', triggerId: 'plan-old', runId: 'run-old', rootRunId: 'run-old', threadId: 'plan-run-thread' }, createdBy: 'owner', mandateId: null,
    });
    if (!filed.ok) throw new Error('fixture: filing refused');
    expect(store.decide(filed.id, { action: 'approve', checksum: store.get(filed.id)!.checksum }, 'owner')).toEqual({ ok: true });
    // A send of plan-x's mail keeps every attempt waiting after it recorded the plans.
    queuedMail({ runId: 'run-of-plan', threadId: 'plan-run-thread', triggerId: 'plan-x' }, 'executing', '2026-12-15T08:59:00.000Z');
    const e = erasure();
    const id = await erase(e);
    expect(state(id)).toBe('running');
    expect(plansOfErasure(engine.getDb(), id)).toEqual(['plan-x']);
    // An image from before the table, put back in between, recorded plan-old in the step alone and
    // deleted its row; the image put forward again finds it nowhere else.
    engine.getDb().prepare('UPDATE containment_erasures SET sinks_json = ? WHERE id = ?')
      .run(JSON.stringify({ ...e.readSinks(id), [ERASED_PLANS]: { state: 'done', count: 2, held: ['plan-old', 'plan-x'] } }), id);
    await e.runOnce(id);
    expect(state(id)).toBe('running');
    expect(plansOfErasure(engine.getDb(), id)).toEqual(['plan-old', 'plan-x']);
    expect(e.readSinks(id)[ERASED_PLANS]).toEqual({ state: 'done', count: 2, held: ['plan-old', 'plan-x'] });
    expect(store.claim(filed.id)).toEqual({ ok: false, reason: 'not_claimable' });
    expect(store.get(filed.id)!.status).toBe('approved');
  });

  it('stops the running runs of the plans it records before the sinks delete, and no run of another plan', async () => {
    containedChat('t-x', X);
    freeChat('t-free');
    plan('plan-x', ['t-x']);
    workflow('wf-x', ['t-x']);
    plan('plan-free-runs-wf', ['t-free'], 'wf-x');
    plan('plan-free', ['t-free']);
    const runs = planRunsInFlight(['plan-x', 'plan-free-runs-wf', 'plan-free']);
    const id = await erase(erasure(runs));
    expect(state(id)).toBe('done');
    expect([...new Set(runs.asked)].sort()).toEqual(['plan-free-runs-wf', 'plan-x']);
    // Asked while the plan's row was still there: the stop came before the sinks deleted it.
    expect(runs.rowAtStop).toEqual({ 'plan-free-runs-wf': 1, 'plan-x': 1 });
    expect(runs.isPlanRunning('plan-x')).toBe(false);
    expect(runs.isPlanRunning('plan-free-runs-wf')).toBe(false);
    expect(runs.isPlanRunning('plan-free')).toBe(true);
    expect(count("SELECT COUNT(*) AS n FROM triggers WHERE id = 'plan-x'")).toBe(0);
  });

  it('asks a run that reads no abort yet again on the next poll, until it stops', async () => {
    containedChat('t-x', X);
    plan('plan-x', ['t-x']);
    const runs = planRunsInFlight(['plan-x'], 2);
    const id = await erase(erasure(runs, 5_000));
    expect(state(id)).toBe('done');
    expect(runs.asked).toEqual(['plan-x', 'plan-x', 'plan-x']);
    expect(runs.stops).toEqual(['plan-x']);
    expect(runs.rowAtStop).toEqual({ 'plan-x': 1 });
    expect(runs.isPlanRunning('plan-x')).toBe(false);
  });

  it('stops a run of the plan that started after its first run stopped, too', async () => {
    containedChat('t-x', X);
    plan('plan-x', ['t-x']);
    const runs = planRunsInFlight(['plan-x'], 0, 1);
    const id = await erase(erasure(runs, 5_000));
    expect(state(id)).toBe('done');
    expect(runs.stops).toEqual(['plan-x', 'plan-x']);
    expect(runs.rowAtStop).toEqual({ 'plan-x': 1 });
    expect(runs.isPlanRunning('plan-x')).toBe(false);
    expect(stderr.mock.calls.map((c) => String(c[0])).join('')).not.toContain('still going after the wait');
  });

  it('a run still going when the wait runs out is said on stderr, and the sinks delete all the same', async () => {
    containedChat('t-x', X);
    plan('plan-x', ['t-x']);
    const runs = planRunsInFlight(['plan-x'], Number.MAX_SAFE_INTEGER);
    const id = await erase(erasure(runs));
    expect(state(id)).toBe('done');
    expect(runs.isPlanRunning('plan-x')).toBe(true);
    expect(runs.rowAtStop).toEqual({});
    expect(count("SELECT COUNT(*) AS n FROM triggers WHERE id = 'plan-x'")).toBe(0);
    expect(stderr.mock.calls.map((c) => String(c[0])).join('')).toContain('1 run(s) of a recorded plan still going after the wait');
  });

  it('a mail of a recorded plan the owner approved before is not claimed while the erasure waits', async () => {
    containedChat('t-x', X);
    plan('plan-x', ['t-x']);
    const store = new ApprovalStore(engine);
    const filed = store.file({
      filing: { kind: 'mail_send', payload: { accountId: 'acc-1', fromAddress: 'owner@example.invalid', to: [{ address: 'kunde@example.invalid' }], cc: [], bcc: [], subject: MAIL, bodyText: MAIL, trackFollowup: null } },
      origin: { source: 'task', triggerId: 'plan-x', runId: 'run-a', rootRunId: 'run-a', threadId: 'plan-run-thread' }, createdBy: 'owner', mandateId: null,
    });
    if (!filed.ok) throw new Error('fixture: filing refused');
    expect(store.decide(filed.id, { action: 'approve', checksum: store.get(filed.id)!.checksum }, 'owner')).toEqual({ ok: true });
    // Another of its mails is being sent: the erasure records the plan and waits.
    queuedMail({ runId: 'run-b', threadId: 'plan-run-thread', triggerId: 'plan-x' }, 'executing', '2026-12-15T08:59:00.000Z');
    const id = await erase(erasure());
    expect(state(id)).toBe('running');
    expect(store.claim(filed.id)).toEqual({ ok: false, reason: 'not_claimable' });
    expect(store.get(filed.id)!.status).toBe('approved');
  });

  it('the plans it records are the only ones whose mails it matches: a plan gone before is matched by the record', async () => {
    containedChat('t-x', X);
    plan('plan-x', ['t-x']);
    const e = erasure();
    const id = await erase(e);
    expect(state(id)).toBe('done');
    expect([...erasedPlanIds(engine.getDb())]).toEqual(['plan-x']);
    // A second erasure of another connection removes a mail of the first one's plan, by the record alone.
    containedChat('t-y', Y);
    const ofGone = queuedMail({ runId: 'run-of-gone', threadId: 'plan-run-thread', triggerId: 'plan-x' });
    const begun = e.begin(Y);
    if (begun.kind !== 'started') throw new Error(`fixture: begin answered ${begun.kind}`);
    await e.runOnce(begun.id);
    expect(state(begun.id)).toBe('done');
    expect(approvals()).not.toContain(ofGone);
  });

  it('a plan the step would delete that no attempt recorded fails the step, and it stays', async () => {
    const run = containedChat('t-x', X);
    plan('plan-x', ['t-x']);
    const result = await eraseThreads(registry(), { history: history.getDb(), engine: engine.getDb() }, {
      kind: 'api', connectionId: X, containerIds: { threads: ['t-x'], bulkRuns: [], runs: [run], pipelines: [], workflows: [] },
    });
    expect(result.ok).toBe(false);
    expect(count("SELECT COUNT(*) AS n FROM triggers WHERE id = 'plan-x'")).toBe(1);
  });

  it('one claimed after the erasure checked fails the step and stays; the next attempt waits for it', async () => {
    const run = containedChat('t-x', X);
    const claimed = queuedMail({ runId: run }, 'executing', '2026-12-15T08:59:30.000Z');
    const other = queuedMail({ runId: run }, 'pending');
    // The sink run straight, as the erasure's engine transaction runs it after its own check.
    const result = await eraseThreads(registry(), { history: history.getDb(), engine: engine.getDb() }, {
      kind: 'api', connectionId: X, containerIds: { threads: ['t-x'], bulkRuns: [], runs: [run], pipelines: [], workflows: [] },
    });
    expect(result.ok).toBe(false);
    expect(approvals()).toEqual([claimed, other].sort());
    // The erasure's next attempt finds it being sent and waits, recording it.
    const e = erasure();
    const id = await erase(e);
    expect(state(id)).toBe('running');
    expect(e.readSinks(id)[APPROVALS_WAIT]).toMatchObject({ state: 'pending', held: [claimed] });
    expect(approvals()).toEqual([claimed, other].sort());
  });

  it('an entry whose origin does not parse names no chat: it stays, and the erasure ends', async () => {
    const run = containedChat('t-x', X);
    const broken = rawMail('ap-broken', '{not json');
    const ofX = queuedMail({ runId: run });
    const e = erasure();
    const id = await erase(e);
    expect(state(id)).toBe('done');
    expect(approvals()).toEqual([broken]);
    expect(approvals()).not.toContain(ofX);
  });

  it('stay when a user deletes one chat', async () => {
    const run = containedChat('t-x', X);
    const mail = queuedMail({ runId: run, threadId: 't-x' });
    const result = await eraseThreads(registry(), { history: history.getDb(), engine: engine.getDb() }, {
      kind: 'chat', connectionId: null, containerIds: { threads: ['t-x'], bulkRuns: [], runs: [run], pipelines: [], workflows: [] },
    });
    expect(result.ok).toBe(true);
    for (const name of CONTAINED_GAP_SINKS) expect(result.sinks.some((o) => o.name === name), name).toBe(false);
    expect(approvals()).toEqual([mail]);
  });
});

describe('the plans and workflows a contained chat wrote', () => {
  it('are gone after the erasure when only contained chats wrote them; one another chat also wrote stays, counted', async () => {
    containedChat('t-x', X);
    containedChat('t-x2', X);
    freeChat('t-free');
    containedChat('t-y', Y);
    workflow('wf-x', ['t-x']);
    plan('plan-x', ['t-x', 't-x2']);
    plan('plan-shared', ['t-x', 't-free']);
    plan('plan-free', ['t-free']);
    plan('plan-y', ['t-y']);
    const e = erasure();
    const id = await erase(e);
    expect(state(id)).toBe('done');
    expect(count("SELECT COUNT(*) AS n FROM workflows WHERE id = 'wf-x'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM triggers WHERE id = 'plan-x'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM content_chats WHERE row_id IN ('wf-x', 'plan-x')")).toBe(0);
    for (const kept of ['plan-shared', 'plan-free', 'plan-y']) expect(count('SELECT COUNT(*) AS n FROM triggers WHERE id = ?', kept), kept).toBe(1);
    // The shared plan keeps the contained chat among its writers: its words stay hidden from readers.
    expect(readContentChats(engine.getDb(), 'trigger', 'plan-shared')).toEqual(['t-free', 't-x']);
    const view = e.view(id)!;
    expect(view.steps['contained-plans']).toEqual({ state: 'done', count: 2 });
    expect(view.plansKept).toBe(1);
  });

  it('a workflow it deletes is recorded before anything is deleted, while its row is still there; one another chat also wrote is not', async () => {
    containedChat('t-x', X);
    freeChat('t-free');
    workflow('wf-x', ['t-x']);
    workflow('wf-shared', ['t-x', 't-free']);
    // A plan that runs the erased workflow: the erasure asks its run to stop after it recorded
    // and before the sinks delete, which is when this looks.
    plan('plan-runs-wf', ['t-free'], 'wf-x');
    const seen: Array<{ erased: boolean; shared: boolean; row: number }> = [];
    const stopper: ErasurePlanRunStopper = {
      stopPlanRuns: () => [],
      isPlanRunning: () => {
        seen.push({ erased: workflowIsErased(engine.getDb(), 'wf-x'), shared: workflowIsErased(engine.getDb(), 'wf-shared'), row: count("SELECT COUNT(*) AS n FROM workflows WHERE id = 'wf-x'") });
        return false;
      },
    };
    const e = erasure(stopper);
    const id = await erase(e);
    expect(state(id)).toBe('done');
    expect(seen[0]).toEqual({ erased: true, shared: false, row: 1 });
    expect(workflowsOfErasure(engine.getDb(), id)).toEqual(['wf-x']);
    expect(count("SELECT COUNT(*) AS n FROM workflows WHERE id = 'wf-x'")).toBe(0);
    // The record outlives the row, as the plans' does.
    expect(workflowIsErased(engine.getDb(), 'wf-x')).toBe(true);
  });

  it('a workflow that comes to be deleted only after the record fails the step and stays; the next attempt records it first, then deletes it', async () => {
    containedChat('t-x', X);
    plan('plan-x', ['t-x']);
    // After the record and before the sinks: a contained chat writes a new workflow, which the
    // sink would delete although nothing refused its runs.
    let wrote = false;
    const stopper: ErasurePlanRunStopper = {
      stopPlanRuns: () => [],
      isPlanRunning: () => {
        if (!wrote) { wrote = true; workflow('wf-late', ['t-x']); }
        return false;
      },
    };
    const e = erasure(stopper);
    const id = await erase(e);
    expect(state(id)).not.toBe('done');
    expect(count("SELECT COUNT(*) AS n FROM workflows WHERE id = 'wf-late'")).toBe(1);
    expect(workflowIsErased(engine.getDb(), 'wf-late')).toBe(false);
    await e.runOnce(id);
    expect(state(id)).toBe('done');
    expect(workflowsOfErasure(engine.getDb(), id)).toEqual(['wf-late']);
    expect(count("SELECT COUNT(*) AS n FROM workflows WHERE id = 'wf-late'")).toBe(0);
  });

  it('an erasure that deletes no workflow records none', async () => {
    containedChat('t-x', X);
    plan('plan-x', ['t-x']);
    const id = await erase(erasure());
    expect(state(id)).toBe('done');
    expect(workflowsOfErasure(engine.getDb(), id)).toEqual([]);
  });

  it('a workflow erased hands its chats to a plan that runs it and stays', async () => {
    containedChat('t-x', X);
    freeChat('t-free');
    workflow('wf-x', ['t-x']);
    plan('plan-free-runs-wf', ['t-free'], 'wf-x');
    const e = erasure();
    const id = await erase(e);
    expect(state(id)).toBe('done');
    expect(count("SELECT COUNT(*) AS n FROM workflows WHERE id = 'wf-x'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM triggers WHERE id = 'plan-free-runs-wf'")).toBe(1);
    expect(readContentChats(engine.getDb(), 'trigger', 'plan-free-runs-wf')).toEqual(['t-free', 't-x']);
    expect(e.view(id)!.plansKept).toBe(1);
  });

  it('one the owner made on their own page stays though only a contained chat edited it, counted, its words hidden', async () => {
    containedChat('t-x', X);
    plan('plan-owner', ['t-x'], undefined, 'owner');
    workflow('wf-owner', ['t-x'], 'owner');
    const e = erasure();
    const id = await erase(e);
    expect(state(id)).toBe('done');
    expect(count("SELECT COUNT(*) AS n FROM triggers WHERE id = 'plan-owner'")).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM workflows WHERE id = 'wf-owner'")).toBe(1);
    expect(readContentChats(engine.getDb(), 'trigger', 'plan-owner')).toEqual(['t-x']);
    expect(readContentChats(engine.getDb(), 'workflow', 'wf-owner')).toEqual(['t-x']);
    const view = e.view(id)!;
    expect(view.steps['contained-plans']).toEqual({ state: 'done', count: 0 });
    expect(view.plansKept).toBe(2);
  });

  it('stay when a user deletes one chat', async () => {
    const run = containedChat('t-x', X);
    workflow('wf-x', ['t-x']);
    plan('plan-x', ['t-x']);
    const result = await eraseThreads(registry(), { history: history.getDb(), engine: engine.getDb() }, {
      kind: 'chat', connectionId: null, containerIds: { threads: ['t-x'], bulkRuns: [], runs: [run], pipelines: [], workflows: [] },
    });
    expect(result.ok).toBe(true);
    expect(count("SELECT COUNT(*) AS n FROM workflows WHERE id = 'wf-x'")).toBe(1);
    expect(count("SELECT COUNT(*) AS n FROM triggers WHERE id = 'plan-x'")).toBe(1);
  });
});

describe('whether a chat made a plan or a workflow', () => {
  const at = { nextRunAt: '2026-12-16T09:00:00.000Z', scheduleCron: '0 9 * * *' };

  it('is recorded when a chat creates it, and not when the owner does', () => {
    const triggers = new TriggerStore(engine);
    triggers.insert({ id: 'p-chat', title: 'Plan', ...at, contentChat: 't-x', madeFromChat: true });
    triggers.insert({ id: 'p-owner', title: 'Plan', ...at });
    triggers.insert({ id: 'p-empty', title: 'Plan', ...at, contentChat: [], madeFromChat: false });
    // A plan's run carries its plan's chats along, but makes the row in none.
    triggers.insert({ id: 'p-carried', title: 'Plan', ...at, contentChat: ['t-x'] });
    expect(madeFromChat('triggers', 'p-chat')).toBe(1);
    expect(madeFromChat('triggers', 'p-owner')).toBeNull();
    expect(madeFromChat('triggers', 'p-empty')).toBeNull();
    expect(madeFromChat('triggers', 'p-carried')).toBeNull();
    expect(readContentChats(engine.getDb(), 'trigger', 'p-carried')).toEqual(['t-x']);
    const workflows = new WorkflowStore(engine);
    workflows.upsert({ id: 'w-chat', name: 'W', definitionJson: '{}', isTemplate: false }, null, undefined, 't-x', undefined, true);
    workflows.upsert({ id: 'w-owner', name: 'W', definitionJson: '{}', isTemplate: false }, null);
    workflows.upsert({ id: 'w-carried', name: 'W', definitionJson: '{}', isTemplate: false }, null, undefined, ['t-x']);
    expect(madeFromChat('workflows', 'w-chat')).toBe(1);
    expect(madeFromChat('workflows', 'w-owner')).toBeNull();
    expect(madeFromChat('workflows', 'w-carried')).toBeNull();
  });

  it('is whether the writer has its own chat, and within a plan\'s run the plan\'s own mark', () => {
    const none = { toolContext: {} } as never;
    expect(madeFromChatOf({ ...(none as object), currentThreadId: 't-x' } as never)).toBe(true);
    expect(madeFromChatOf({ ...(none as object), originThreadId: 't-origin' } as never)).toBe(true);
    expect(madeFromChatOf(none)).toBe(false);
    expect(madeFromChatOf({ ...(none as object), currentThreadId: '' } as never)).toBe(false);
    // Within a plan's run: the running plan's own mark, whatever chat the run has.
    triggersOf().insert({ id: 'plan-chat', title: 'Plan', nextRunAt: '2026-12-16T09:00:00.000Z', scheduleCron: '0 9 * * *', contentChat: 't-x', madeFromChat: true });
    triggersOf().insert({ id: 'plan-owner', title: 'Plan', nextRunAt: '2026-12-16T09:00:00.000Z', scheduleCron: '0 9 * * *', contentChat: 't-x' });
    history.setVerbGraph(engine);
    const inRun = { currentThreadId: 'plan-run-thread', toolContext: { runHistory: history } } as never;
    expect(runAsRunOfPlan('plan-owner', () => madeFromChatOf(inRun))).toBe(false);
    expect(runAsRunOfPlan('plan-chat', () => madeFromChatOf(inRun))).toBe(true);
    expect(() => runAsRunOfPlan('plan-gone', () => madeFromChatOf(inRun))).toThrow(/cannot be read/);
  });

  it('is not recorded when a chat later edits one the owner made', () => {
    const triggers = new TriggerStore(engine);
    triggers.insert({ id: 'p-owner', title: 'Plan', ...at });
    expect(triggers.updateFields('p-owner', { title: 'Edited', contentChat: 't-x' })).toBe(true);
    triggers.insert({ id: 'p-owner', title: 'Again', ...at, contentChat: 't-x', madeFromChat: true });
    expect(madeFromChat('triggers', 'p-owner')).toBeNull();
    expect(readContentChats(engine.getDb(), 'trigger', 'p-owner')).toEqual(['t-x']);
    const workflows = new WorkflowStore(engine);
    workflows.upsert({ id: 'w-owner', name: 'W', definitionJson: '{}', isTemplate: false }, null);
    workflows.upsert({ id: 'w-owner', name: 'Edited', definitionJson: '{}', isTemplate: false }, null, undefined, 't-x', undefined, true);
    expect(madeFromChat('workflows', 'w-owner')).toBeNull();
    expect(readContentChats(engine.getDb(), 'workflow', 'w-owner')).toEqual(['t-x']);
  });
});
