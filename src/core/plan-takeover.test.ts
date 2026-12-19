import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { RunHistory } from './run-history.js';
import { EngineDb } from './engine-db.js';
import { MandateEnds } from './mandate-ends.js';
import { AuditLog } from './audit-log.js';
import { TriggerStore } from './trigger-store.js';
import { WorkflowStore } from './workflow-store.js';
import {
  ACCESS_ENDED_PAUSED_RESULT, PLAN_ENDED_RESULT, pauseEndedPlans, setPlanPauseForTests, writePause, type PausedFor,
} from './plan-pause.js';
import { TAKEOVER_DIGEST_PREFIX, takeOver, takeoverPreview, workflowsCoveredByTakeover, type TakeoverDeps, type TakeoverPrompts } from './plan-takeover.js';
import { stampExpect } from './plan-stamp.js';
import { COVER_FROM_MARKS } from './takeover-core.js';
import { takeOverWorkflow, workflowTakeoverPreview, type WorkflowTakeoverDeps } from './workflow-takeover.js';
import { creatorCovered, editorCovered, erasedMandateEmail, isErasedMandateEmail, planAuthorshipOf, planAuthorshipOfWorkflow, planMandate } from './request-principal.js';
import { erasePlanMarks, grantsNaming, holdsWholeAddress, planMarksNaming } from './plan-mark-erasure.js';
import { advanceWarning, pauseNotice } from './plan-pause.js';
import { savedWorkflowSource } from '../orchestrator/run-source.js';
import { planActsFor, planAsks, planOfTrigger } from './plan-stamp.js';
import { _resetPipelineStore } from '../tools/builtin/pipeline.js';
import { TaskManager } from './task-manager.js';

/**
 * The owner's takeover of a paused plan (`plan-takeover.ts`) on a real engine.db: which marks it
 * covers, what it releases, what it is held to, and what it writes. The worker's side — that the
 * plan then runs for the owner — is in `plan-takeover-worker.test.ts`.
 */

const H = 3600;
const nowS = (): number => Math.floor(Date.now() / 1000);
const PAST = '2026-01-05T09:00:00.000Z';

const dirs: string[] = [];
const closers: Array<() => void> = [];
let restore: () => void = () => undefined;

beforeEach(() => { restore = setPlanPauseForTests(true); _resetPipelineStore(); });
afterEach(() => {
  restore();
  vi.restoreAllMocks();
  for (const c of closers.splice(0).reverse()) c();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Box {
  history: RunHistory;
  engineDb: EngineDb;
  db: ReturnType<EngineDb['getDb']>;
  triggers: TriggerStore;
  workflows: WorkflowStore;
  ends: MandateEnds;
  audit: AuditLog;
  prompts: TakeoverPrompts & { calls: string[]; reasons: string[]; answered: Map<string, string[]> };
}

function box(): Box {
  const dir = mkdtempSync(join(tmpdir(), 'lynox-takeover-'));
  dirs.push(dir);
  const history = new RunHistory(join(dir, 'history.db'));
  const engineDb = new EngineDb(join(dir, 'engine.db'));
  history.setVerbGraph(engineDb);
  closers.push(() => { try { history.close(); } catch { /* twice is fine */ } });
  closers.push(() => { try { engineDb.close(); } catch { /* twice is fine */ } });
  const answered = new Map<string, string[]>();
  const calls: string[] = [];
  const reasons: string[] = [];
  const prompts = {
    calls, reasons, answered,
    expirePendingForTrigger: (id: string, reason: string): number => { calls.push(`expire ${id}`); reasons.push(reason); return 0; },
    getAnsweredForTrigger: (id: string): { id: string } | undefined => {
      const list = answered.get(id) ?? [];
      return list.length > 0 ? { id: list[0]! } : undefined;
    },
    releaseTrigger: (promptId: string): boolean => {
      calls.push(`release ${promptId}`);
      for (const [k, list] of answered) answered.set(k, list.filter((p) => p !== promptId));
      return true;
    },
  };
  return {
    history, engineDb, db: engineDb.getDb(), triggers: new TriggerStore(engineDb), workflows: new WorkflowStore(engineDb),
    ends: new MandateEnds(engineDb.getDb()), audit: new AuditLog(engineDb.getDb()), prompts,
  };
}

const deps = (b: Box, over: Partial<TakeoverDeps> = {}): TakeoverDeps => ({
  db: b.db, triggers: b.triggers, isLive: (id) => b.ends.isLive(id), audit: b.audit, prompts: b.prompts, ...over,
});

const tag = (email: string): string => `mandate:${email}`;

/** Ends a mandate's access (an end an hour ago), or extends it (an end an hour ahead, signed later). */
function ended(b: Box, email: string, grant = `g-${email}`): void {
  b.ends.record({ kind: 'mandate', email, mandateId: grant, mandateExp: nowS() - H }, nowS() - 2 * H);
}
function renewed(b: Box, email: string, grant = `g-${email}`): void {
  b.ends.record({ kind: 'mandate', email, mandateId: grant, mandateExp: nowS() + H }, nowS() - 10);
}

/** A stamped weekly plan, by a mandate when `by` is given, else the owner's. */
function plan(b: Box, id: string, over: {
  by?: string; grant?: string | null; effect?: 'run_agent' | 'run_workflow' | 'notify' | 'bulk_apply';
  workflow?: string; once?: boolean; nextRunAt?: string; source?: 'cron' | 'watch';
} = {}): string {
  b.history.insertTrigger({
    id, title: `Plan ${id}`, source: over.source ?? 'cron', effect: over.effect ?? 'run_agent',
    ...(over.once === true || over.source === 'watch' ? {} : { scheduleCron: '0 9 * * 1' }), nextRunAt: over.nextRunAt ?? PAST,
    ...(over.source === 'watch' ? { watchConfig: JSON.stringify({ url: 'https://example.invalid' }) } : {}),
    confirmedAt: '2026-01-01T00:00:00.000Z', confirmedBy: 'owner',
    ...(over.by !== undefined ? { createdBy: tag(over.by), ...(over.grant !== null ? { createdMandateId: over.grant ?? `g-${over.by}` } : {}) } : {}),
    ...(over.workflow !== undefined ? { pipelineId: over.workflow } : {}),
  });
  return id;
}

function editor(b: Box, table: 'triggers' | 'workflows', id: string, email: string, grant: string | null = `g-${email}`, at: string | null = '2026-02-01 10:00:00'): void {
  b.db.prepare(`UPDATE ${table} SET mandate_editor = ?, mandate_editor_id = ?, mandate_edited_at = ? WHERE id = ?`).run(tag(email), grant, at, id);
}

function workflow(b: Box, id: string, by?: { email: string; grant?: string | null }): string {
  // Created well before any pause in these cases: a mark in the pause's second counts as after it.
  b.db.prepare("INSERT INTO workflows (id, name, definition_json, created_by, created_mandate_id, created_at) VALUES (?, 'W', ?, ?, ?, '2026-01-01 00:00:00')")
    .run(id, JSON.stringify({ id, name: 'W', steps: [] }), by ? tag(by.email) : null, by === undefined ? null : (by.grant === undefined ? `g-${by.email}` : by.grant));
  return id;
}

/** Pauses a plan for these mandates, as the sweep writes it. */
function pause(b: Box, id: string, ...emails: string[]): void {
  const entries: PausedFor[] = emails.map((e) => ({ mandateId: `g-${e}`, email: e, reason: 'expired', endsAt: nowS() - H, roles: ['created'], closedPrompt: false }));
  writePause(b.db, id, entries);
}

function row(b: Box, id: string): Record<string, unknown> {
  return b.db.prepare('SELECT * FROM triggers WHERE id = ?').get(id) as Record<string, unknown>;
}

/** Takes the plan over from a fresh preview. */
function take(b: Box, id: string, d: TakeoverDeps = deps(b)): ReturnType<typeof takeOver> {
  const p = takeoverPreview(d, id);
  if (p.kind !== 'preview') throw new Error(`no preview: ${JSON.stringify(p)}`);
  return takeOver(d, id, p.preview.expect);
}

const memberOf = (b: Box, id: string): string | undefined => {
  const t = b.triggers.getById(id)!;
  return planMandate(planAuthorshipOf(t))?.principal.email;
};

describe('the preview says whose a stamped connection is', () => {
  it('by the address of the grant the plan was paused for; a grant it does not know, as nobody', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    const { confirmed_at: at, paused_for: pf } = row(b, 'p') as { confirmed_at: string; paused_for: string };
    const grant = (JSON.parse(pf) as Array<{ mandateId: string }>)[0]!.mandateId;
    b.db.prepare('UPDATE triggers SET stamp_connections = ? WHERE id = ?').run(JSON.stringify({
      at, wf: null, entries: [{ profile: 'pr-1', grant, binding: 'b' }, { profile: 'pr-2', grant: 'g-unknown', binding: 'b' }],
    }), 'p');
    const p = takeoverPreview(deps(b), 'p');
    expect(p.kind === 'preview' && [p.preview.connections.map((c) => c.profile), p.preview.connectionBy]).toEqual([['pr-1', 'pr-2'], ['h@x.ch', null]]);
  });
});

describe('a paused plan taken over has no mandate member and is the owner’s', () => {
  it('covers the trigger’s marks, clears the pause, stamps it for the owner and records it', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    editor(b, 'triggers', 'p', 'h@x.ch');
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    b.db.prepare("UPDATE triggers SET stamp_connections = 'mandate-list' WHERE id = 'p'").run();
    const out = take(b, 'p');
    expect(out.kind).toBe('taken_over');
    expect(memberOf(b, 'p')).toBeUndefined();
    const r = row(b, 'p');
    expect([r['paused_at'], r['paused_for'], r['confirmed_by'], r['edited_by'], r['stamp_connections']]).toEqual([null, null, 'owner', 'owner', null]);
    // The marks stay: they are where the plan came from.
    expect([r['created_by'], r['mandate_editor']]).toEqual([tag('h@x.ch'), tag('h@x.ch')]);
    expect(b.db.prepare("SELECT actor_kind, target FROM audit_log WHERE action = 'plan.takeover'").all())
      .toEqual([{ actor_kind: 'owner', target: 'trigger=p mandates=g-h@x.ch' }]);
  });

  it('keeps who wrote the plan\'s text: the takeover covers the marks and stamps, it writes no text', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    b.db.prepare("UPDATE triggers SET text_by = ? WHERE id = 'p'").run(tag('h@x.ch'));
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    expect(take(b, 'p').kind, 'positive control: taken over').toBe('taken_over');
    const r = row(b, 'p');
    expect([r['confirmed_by'], r['covered_created_by'], r['text_by']]).toEqual(['owner', tag('h@x.ch'), tag('h@x.ch')]);
  });

  it('a mark with no time (from before the column) is covered whole, the null compared as a value', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    editor(b, 'triggers', 'p', 'h@x.ch', 'g-h@x.ch', null);
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    take(b, 'p');
    const a = planAuthorshipOf(b.triggers.getById('p')!);
    expect([editorCovered(a), creatorCovered(a), planMandate(a)]).toEqual([true, true, undefined]);
  });

  it('covers both marks of a side: an editor that ended and a creator that is live are both taken over', () => {
    const b = box();
    plan(b, 'p', { by: 'a@x.ch' });
    editor(b, 'triggers', 'p', 'e@x.ch');
    renewed(b, 'a@x.ch');
    ended(b, 'e@x.ch');
    pause(b, 'p', 'e@x.ch');
    take(b, 'p');
    // Covering only the editor would hand the plan to its creator, who was no member before.
    expect(memberOf(b, 'p')).toBeUndefined();
  });

  it('a later change by a mandate is a new mark, not covered, even in the same second, and the plan depends on it again', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    b.db.prepare("UPDATE triggers SET mandate_editor = ?, mandate_editor_id = 'g-h@x.ch', mandate_edited_at = datetime('now') WHERE id = 'p'").run(tag('h@x.ch'));
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    take(b, 'p');
    b.triggers.markEditedBy('p', { kind: 'mandate', email: 'h@x.ch', mandateId: 'g-h@x.ch' }, true);
    const r = row(b, 'p');
    expect([r['covered_edited_by'], r['covered_edited_id'], r['covered_edited_at']]).toEqual([null, null, null]);
    expect(memberOf(b, 'p')).toBe('h@x.ch');
  });

  it('the pause sweep reads the cover as the gate does: a plan taken over is not paused again', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    take(b, 'p');
    expect(pauseEndedPlans({ db: b.db, endOf: (id) => b.ends.endRow(id) }).paused).toEqual([]);
    expect(row(b, 'p')['paused_at']).toBeNull();
  });
});

describe('the workflow’s side', () => {
  const setup = (b: Box): void => {
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
  };

  it('a member whose end is proven is covered: the plan then runs for the owner', () => {
    const b = box();
    setup(b);
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    const p = takeoverPreview(deps(b), 'p');
    expect(p.kind === 'preview' && [p.preview.runsAs, p.preview.workflow]).toEqual(['owner', { id: 'w', name: 'W', takenOver: true, from: { name: 'h@x.ch', role: 'workflow-created' } }]);
    take(b, 'p');
    expect(planMandate(planAuthorshipOfWorkflow(b.workflows.authorship('w')!))).toBeUndefined();
  });

  // Two plans on one workflow: taking the first over covers the workflow's mark, so nothing on it is
  // left to take over with the second. The preview then shows no workflow, and no member is said to
  // have created or changed one: a role line would name a workflow the preview does not carry.
  it('a workflow whose marks are all covered is not in the preview, and no member keeps a workflow role', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p1', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    plan(b, 'p2', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    pause(b, 'p1', 'h@x.ch');
    pause(b, 'p2', 'h@x.ch');
    take(b, 'p1');
    expect(planMandate(planAuthorshipOfWorkflow(b.workflows.authorship('w')!))).toBeUndefined();
    const p = takeoverPreview(deps(b), 'p2');
    expect(p.kind === 'preview' && [p.preview.workflow, p.preview.members.map((m) => [m.name, m.roles])])
      .toEqual([null, [['h@x.ch', ['created']]]]);
    // The workflow is there, only its marks are covered: not gone (beside the deleted case below).
    expect(p.kind === 'preview' && p.preview.workflowGone).toBe(false);
  });

  it('control: a plan without a workflow has none in the preview, and none gone', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    const p = takeoverPreview(deps(b), 'p');
    expect(p.kind === 'preview' && [p.preview.workflow, p.preview.workflowGone]).toEqual([null, false]);
  });

  // Deleting a workflow clears the plan's reference (`ON DELETE SET NULL`) and leaves it a workflow
  // plan: the preview says the workflow is gone, so the owner does not take over a plan that runs nothing unawares.
  // A reference that matches more than one workflow is stored empty when the plan is written: the
  // plan never had its workflow, and the preview says the same as after a deletion.
  it('a workflow plan bound to no workflow (an ambiguous short id) is said to miss its workflow', () => {
    const b = box();
    workflow(b, 'wf-a1', { email: 'h@x.ch' });
    workflow(b, 'wf-a2', { email: 'h@x.ch' });
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'wf-a' });
    expect(row(b, 'p')['target_workflow_id']).toBeNull();
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    const p = takeoverPreview(deps(b), 'p');
    expect(p.kind === 'preview' && [p.preview.workflow, p.preview.workflowGone]).toEqual([null, true]);
  });

  it('a workflow plan whose workflow was deleted is said to use one that is gone', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    const before = takeoverPreview(deps(b), 'p');
    expect(before.kind === 'preview' && [before.preview.workflow?.id, before.preview.workflowGone]).toEqual(['w', false]);
    b.db.prepare("DELETE FROM workflows WHERE id = 'w'").run();
    expect(row(b, 'p')['target_workflow_id']).toBeNull();
    const p = takeoverPreview(deps(b), 'p');
    expect(p.kind === 'preview' && [p.preview.workflow, p.preview.workflowGone]).toEqual([null, true]);
  });

  it('a pause from a login whose workflow read failed knows no roles: the preview reads them, so the owner is told the workflow moves', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p', { effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    // As `pauseEndedPlans` writes it in the login when the workflow cannot be read: no roles.
    writePause(b.db, 'p', [{ mandateId: 'g-h@x.ch', email: 'h@x.ch', reason: 'expired', endsAt: nowS() - H, roles: [], closedPrompt: false }]);
    const p = takeoverPreview(deps(b), 'p');
    expect(p.kind === 'preview' && [p.preview.workflow?.takenOver, p.preview.members.map((m) => [m.name, m.roles])])
      .toEqual([true, [['h@x.ch', ['workflow-created']]]]);
  });

  it('a login pause that knew only the plan’s own role gains the workflow role, when the takeover moves the workflow', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    // The login read the trigger's marks only: the creator's role on the plan, none on the workflow.
    writePause(b.db, 'p', [{ mandateId: 'g-h@x.ch', email: 'h@x.ch', reason: 'expired', endsAt: nowS() - H, roles: ['created'], closedPrompt: false }]);
    const p = takeoverPreview(deps(b), 'p');
    expect(p.kind === 'preview' && [p.preview.workflow?.takenOver, p.preview.members.map((m) => [m.name, m.roles])])
      .toEqual([true, [['h@x.ch', ['created', 'workflow-created']]]]);
  });

  it('a login pause whose member renewed and changed the workflow after it: the member stays, and is said to have changed it', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p', { effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    writePause(b.db, 'p', [{ mandateId: 'g-h@x.ch', email: 'h@x.ch', reason: 'expired', endsAt: nowS() - H, roles: [], closedPrompt: false }]);
    renewed(b, 'h@x.ch');
    editor(b, 'workflows', 'w', 'h@x.ch', 'g-h@x.ch', null);
    b.db.prepare("UPDATE workflows SET mandate_edited_at = datetime('now', '+1 minute') WHERE id = 'w'").run();
    const p = takeoverPreview(deps(b), 'p');
    expect(p.kind === 'preview' && [p.preview.workflow?.takenOver, p.preview.runsAs, p.preview.members.map((m) => [m.name, m.roles])])
      .toEqual([false, tag('h@x.ch'), [['h@x.ch', ['workflow-created', 'workflow-edited']]]]);
  });

  it('the workflow roles read are the pause’s grant’s only: another person’s change adds none', () => {
    const b = box();
    workflow(b, 'w');
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    writePause(b.db, 'p', [{ mandateId: 'g-h@x.ch', email: 'h@x.ch', reason: 'expired', endsAt: nowS() - H, roles: ['created'], closedPrompt: false }]);
    editor(b, 'workflows', 'w', 'm2@x.ch');
    ended(b, 'm2@x.ch');
    const p = takeoverPreview(deps(b), 'p');
    expect(p.kind === 'preview' && p.preview.members.find((m) => m.name === 'h@x.ch')?.roles).toEqual(['created']);
  });

  it('a pause that knew its roles keeps them, also when the workflow reads otherwise now', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p', { effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    writePause(b.db, 'p', [{ mandateId: 'g-h@x.ch', email: 'h@x.ch', reason: 'expired', endsAt: nowS() - H, roles: ['workflow-edited'], closedPrompt: false }]);
    // The workflow now names h's grant as its creator only: the pause's change stays, the creation is added.
    const p = takeoverPreview(deps(b), 'p');
    expect(p.kind === 'preview' && p.preview.members.map((m) => [m.name, m.roles])).toEqual([['h@x.ch', ['workflow-edited', 'workflow-created']]]);
  });

  it('only workflow roles are read for a pause: its roles on the plan stay as the pause knew them', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p', { effect: 'run_workflow', workflow: 'w' });
    editor(b, 'triggers', 'p', 'h@x.ch');
    ended(b, 'h@x.ch');
    writePause(b.db, 'p', [{ mandateId: 'g-h@x.ch', email: 'h@x.ch', reason: 'expired', endsAt: nowS() - H, roles: ['workflow-created'], closedPrompt: false }]);
    const p = takeoverPreview(deps(b), 'p');
    expect(p.kind === 'preview' && p.preview.members.map((m) => [m.name, m.roles])).toEqual([['h@x.ch', ['workflow-created']]]);
  });

  it('says whose mark on the workflow the takeover reads: the editor’s before the creator’s', () => {
    const b = box();
    workflow(b, 'w', { email: 'c@x.ch' });
    plan(b, 'p', { effect: 'run_workflow', workflow: 'w' });
    editor(b, 'workflows', 'w', 'h@x.ch');
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    const p = takeoverPreview(deps(b), 'p');
    expect(p.kind === 'preview' && p.preview.workflow?.from).toEqual({ name: 'h@x.ch', role: 'workflow-edited' });
  });

  it('says the creator’s mark where the editor’s is covered, as `planMandate` reads it (cover set in the table)', () => {
    const b = box();
    workflow(b, 'w', { email: 'c@x.ch' });
    plan(b, 'p', { effect: 'run_workflow', workflow: 'w' });
    editor(b, 'workflows', 'w', 'h@x.ch');
    // A takeover covers both marks at once; the editor's alone is set here to read the order.
    b.db.prepare('UPDATE workflows SET covered_edited_by = mandate_editor, covered_edited_id = mandate_editor_id, covered_edited_at = mandate_edited_at WHERE id = ?').run('w');
    ended(b, 'c@x.ch');
    pause(b, 'p', 'c@x.ch');
    const p = takeoverPreview(deps(b), 'p');
    expect(p.kind === 'preview' && p.preview.workflow?.from).toEqual({ name: 'c@x.ch', role: 'workflow-created' });
  });

  it('a pause that knew the workflow’s creation gains the change the same grant made to it, renewed', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p', { effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    writePause(b.db, 'p', [{ mandateId: 'g-h@x.ch', email: 'h@x.ch', reason: 'expired', endsAt: nowS() - H, roles: ['workflow-created'], closedPrompt: false }]);
    renewed(b, 'h@x.ch');
    editor(b, 'workflows', 'w', 'h@x.ch', 'g-h@x.ch', null);
    b.db.prepare("UPDATE workflows SET mandate_edited_at = datetime('now', '+1 minute') WHERE id = 'w'").run();
    const p = takeoverPreview(deps(b), 'p');
    expect(p.kind === 'preview' && p.preview.members.map((m) => [m.name, m.roles])).toEqual([['h@x.ch', ['workflow-created', 'workflow-edited']]]);
  });

  it('a renewal: the member the plan was paused for is live again and is still covered', () => {
    const b = box();
    setup(b);
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    renewed(b, 'h@x.ch');
    expect(b.ends.isLive('g-h@x.ch')).toBe(true);
    const out = take(b, 'p');
    expect(out.kind === 'taken_over' && out.runsAs).toBe('owner');
    expect(planMandate(planAuthorshipOfWorkflow(b.workflows.authorship('w')!))).toBeUndefined();
  });

  it('a live member that changed the workflow after the pause stays, and the plan runs as that member', () => {
    const b = box();
    setup(b);
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    editor(b, 'workflows', 'w', 'm2@x.ch');
    renewed(b, 'm2@x.ch');
    const out = take(b, 'p');
    expect(out.kind === 'taken_over' && out.runsAs).toBe(tag('m2@x.ch'));
    // The workflow's creator is the one the plan was paused for; only the current member decides.
    expect(planMandate(planAuthorshipOfWorkflow(b.workflows.authorship('w')!))?.principal.email).toBe('m2@x.ch');
  });

  it('a renewed member that changed the workflow after the pause is not covered: the plan runs as that member', () => {
    const b = box();
    setup(b);
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    renewed(b, 'h@x.ch');
    b.db.prepare("UPDATE workflows SET mandate_editor = ?, mandate_editor_id = 'g-h@x.ch', mandate_edited_at = datetime('now', '+1 minute') WHERE id = 'w'").run(tag('h@x.ch'));
    const p = takeoverPreview(deps(b), 'p');
    if (p.kind !== 'preview') throw new Error('no preview');
    expect([p.preview.runsAs, p.preview.workflow?.takenOver]).toEqual([tag('h@x.ch'), false]);
    // Its grant is live again: the preview says so. The pause knew no workflow role (the helper here
    // writes 'created' only); the workflow's own marks of this grant are read, so the member that
    // stays is said to have changed it.
    expect(p.preview.members).toEqual([{ name: 'h@x.ch', roles: ['created', 'workflow-created', 'workflow-edited'], ended: false, reason: null }]);
    takeOver(deps(b), 'p', p.preview.expect);
    expect(planMandate(planAuthorshipOfWorkflow(b.workflows.authorship('w')!))?.principal.email).toBe('h@x.ch');
  });

  it('the pause is compared in the database’s clock: a process clock far off does not change the decision', () => {
    for (const shift of [-10 * 365 * 86_400, 10 * 365 * 86_400]) {
      const b = box();
      setup(b);
      ended(b, 'h@x.ch');
      writePause(b.db, 'p', [{ mandateId: 'g-h@x.ch', email: 'h@x.ch', reason: 'expired', endsAt: nowS() - H, roles: ['created'], closedPrompt: false }], nowS() + shift);
      renewed(b, 'h@x.ch');
      const before = takeoverPreview(deps(b), 'p');
      b.db.prepare("UPDATE workflows SET mandate_editor = ?, mandate_editor_id = 'g-h@x.ch', mandate_edited_at = datetime('now', '+1 minute') WHERE id = 'w'").run(tag('h@x.ch'));
      const after = takeoverPreview(deps(b), 'p');
      expect([shift, before.kind === 'preview' && before.preview.runsAs, after.kind === 'preview' && after.preview.runsAs])
        .toEqual([shift, 'owner', tag('h@x.ch')]);
    }
  });

  it('a member whose end is proven is covered whatever its mark’s age: a change in the pause’s second, and a renewal that changed and ended again', () => {
    for (const shape of ['same second', 'ended again'] as const) {
      const b = box();
      setup(b);
      ended(b, 'h@x.ch');
      pause(b, 'p', 'h@x.ch');
      if (shape === 'ended again') renewed(b, 'h@x.ch');
      const at = (b.db.prepare('SELECT paused_db_at AS s FROM triggers WHERE id = ?').get('p') as { s: number }).s;
      b.db.prepare("UPDATE workflows SET mandate_editor = ?, mandate_editor_id = 'g-h@x.ch', mandate_edited_at = datetime(?, 'unixepoch', ?) WHERE id = 'w'")
        .run(tag('h@x.ch'), at, shape === 'same second' ? '+0 seconds' : '+1 minute');
      if (shape === 'ended again') b.ends.record({ kind: 'mandate', email: 'h@x.ch', mandateId: 'g-h@x.ch', mandateExp: nowS() - 1 }, nowS());
      expect(b.ends.isLive('g-h@x.ch')).toBe(false);
      const out = take(b, 'p');
      expect([shape, out.kind === 'taken_over' && out.runsAs]).toEqual([shape, 'owner']);
    }
  });

  it('every mandate whose mark it covers is named, also one that cannot be told live', () => {
    const b = box();
    workflow(b, 'w', { email: 'z@x.ch', grant: null });
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    const p = takeoverPreview(deps(b), 'p');
    expect(p.kind === 'preview' && p.preview.members).toEqual([
      { name: 'h@x.ch', roles: ['created'], ended: true, reason: 'expired' },
      { name: 'z@x.ch', roles: ['workflow-created'], ended: true, reason: null },
    ]);
  });

  it('a renewed member’s change in the pause’s own second counts as after it: not covered', () => {
    const b = box();
    setup(b);
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    renewed(b, 'h@x.ch');
    const at = (b.db.prepare('SELECT paused_db_at AS s FROM triggers WHERE id = ?').get('p') as { s: number }).s;
    b.db.prepare("UPDATE workflows SET mandate_editor = ?, mandate_editor_id = 'g-h@x.ch', mandate_edited_at = datetime(?, 'unixepoch') WHERE id = 'w'").run(tag('h@x.ch'), at);
    const out = take(b, 'p');
    expect(out.kind === 'taken_over' && out.runsAs).toBe(tag('h@x.ch'));
  });

  it('a pause without the database’s time covers no live member: the plan runs as the renewed one', () => {
    const b = box();
    setup(b);
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    renewed(b, 'h@x.ch');
    b.db.prepare("UPDATE triggers SET paused_db_at = NULL WHERE id = 'p'").run();
    const out = take(b, 'p');
    expect(out.kind === 'taken_over' && out.runsAs).toBe(tag('h@x.ch'));
  });

  it('one person under two grants is two members, each with its own roles: the ended one and the live one that stays', () => {
    const b = box();
    // The workflow was made under a later, live grant of the same person the plan was paused for.
    workflow(b, 'w', { email: 'h@x.ch', grant: 'g2-h@x.ch' });
    renewed(b, 'h@x.ch', 'g2-h@x.ch');
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    const p = takeoverPreview(deps(b), 'p');
    if (p.kind !== 'preview') throw new Error('no preview');
    expect(p.preview.runsAs).toBe(tag('h@x.ch'));
    expect(p.preview.members).toEqual([
      { name: 'h@x.ch', roles: ['created'], ended: true, reason: 'expired' },
      { name: 'h@x.ch', roles: ['workflow-created'], ended: false, reason: null },
    ]);
  });

  it('a mark without a grant id adds nobody the list already has under that address, and its role goes to that member', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch', grant: null });
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    const p = takeoverPreview(deps(b), 'p');
    if (p.kind !== 'preview') throw new Error('no preview');
    // Its role is not lost: the id-less workflow mark's role goes to the member already listed.
    expect(p.preview.members.map((m) => [m.name, m.roles])).toEqual([['h@x.ch', ['created', 'workflow-created']]]);
  });

  it('a mark without a grant id listed before one with an id for the same address still adds nobody, and keeps its role', () => {
    const b = box();
    // Created before marks carried a grant id; edited later under a live grant of the same person.
    plan(b, 'p', { by: 'h@x.ch', grant: null });
    editor(b, 'triggers', 'p', 'h@x.ch', 'g2-h@x.ch');
    renewed(b, 'h@x.ch', 'g2-h@x.ch');
    ended(b, 'z@x.ch');
    pause(b, 'p', 'z@x.ch');
    const p = takeoverPreview(deps(b), 'p');
    if (p.kind !== 'preview') throw new Error(`no preview: ${p.kind}`);
    // Its role is kept: the id-less creation goes to the member under the live grant.
    expect(p.preview.members.map((m) => [m.name, m.ended, m.roles])).toEqual([['z@x.ch', true, ['created']], ['h@x.ch', false, ['edited', 'created']]]);
  });

  it('the role of a mark without a grant id goes to the live member under that address, not to an ended one listed first', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch', grant: 'g2-h@x.ch' });
    renewed(b, 'h@x.ch', 'g2-h@x.ch');
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    // An edit of the plan from before marks carried a grant id.
    editor(b, 'triggers', 'p', 'h@x.ch', null);
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    const p = takeoverPreview(deps(b), 'p');
    if (p.kind !== 'preview') throw new Error(`no preview: ${p.kind}`);
    expect(p.preview.members.map((m) => [m.ended, m.roles])).toEqual([[true, ['created']], [false, ['workflow-created', 'edited']]]);
  });

  it('the member that stays is named, as live', () => {
    const b = box();
    workflow(b, 'w', { email: 'z@x.ch' });
    renewed(b, 'z@x.ch');
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    const p = takeoverPreview(deps(b), 'p');
    if (p.kind !== 'preview') throw new Error('no preview');
    expect(p.preview.runsAs).toBe(tag('z@x.ch'));
    expect(p.preview.members).toEqual([
      { name: 'h@x.ch', roles: ['created'], ended: true, reason: 'expired' },
      { name: 'z@x.ch', roles: ['workflow-created'], ended: false, reason: null },
    ]);
  });

  it('the stamp list’s reader sees the cover too (`planOfTrigger`)', async () => {
    const b = box();
    setup(b);
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    take(b, 'p');
    const plan0 = await planOfTrigger(b.triggers.getById('p')!, b.history);
    expect([plan0.members, plan0.unreadable]).toEqual([[], false]);
  });

  it('a member that cannot be told live — no grant id, or no recorded end — is covered', () => {
    for (const shape of ['no grant', 'no end'] as const) {
      const b = box();
      workflow(b, 'w', { email: 'z@x.ch', grant: shape === 'no grant' ? null : 'g-z@x.ch' });
      plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
      ended(b, 'h@x.ch');
      pause(b, 'p', 'h@x.ch');
      const out = take(b, 'p');
      expect([shape, out.kind === 'taken_over' && out.runsAs]).toEqual([shape, 'owner']);
    }
  });

  it('the chat’s run of the saved workflow reads the cover too (`run-source.ts`)', () => {
    const b = box();
    setup(b);
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    take(b, 'p');
    const src = savedWorkflowSource('w', (id) => b.workflows.authorship(id), b.ends, null);
    expect(src.kind === 'saved' && src.authors).toEqual([]);
  });

  it('a copy of a workflow taken over carries the cover with the mark it copies, from the editor or else the creator', () => {
    for (const from of ['editor', 'creator'] as const) {
      const b = box();
      setup(b);
      if (from === 'editor') editor(b, 'workflows', 'w', 'h@x.ch');
      ended(b, 'h@x.ch');
      pause(b, 'p', 'h@x.ch');
      take(b, 'p');
      b.workflows.upsertCopy({ id: 'w-copy', name: 'W copy', definitionJson: '{"steps":[]}', isTemplate: false }, { kind: 'mandate', email: 'm2@x.ch', mandateId: 'g-m2@x.ch' }, 'w');
      expect([from, planMandate(planAuthorshipOfWorkflow(b.workflows.authorship('w-copy')!))?.principal.email]).toEqual([from, 'm2@x.ch']);
    }
  });
});

describe('after the workflow was taken over on its own, a plan takeover names no role on it', () => {
  // The trigger's creator also created the workflow; the plan was paused for its editor only.
  const setup = (b: Box): void => {
    workflow(b, 'w', { email: 'c@x.ch' });
    plan(b, 'p', { by: 'c@x.ch', effect: 'run_workflow', workflow: 'w' });
    editor(b, 'triggers', 'p', 'e@x.ch');
    renewed(b, 'c@x.ch');
    ended(b, 'e@x.ch');
    writePause(b.db, 'p', [{ mandateId: 'g-e@x.ch', email: 'e@x.ch', reason: 'expired', endsAt: nowS() - H, roles: ['edited', 'workflow-created'], closedPrompt: false }]);
  };
  const rolesShown = (b: Box): unknown => {
    const p = takeoverPreview(deps(b), 'p');
    return p.kind === 'preview' && [p.preview.workflow, p.preview.members.map((m) => [m.name, m.roles])];
  };

  it('CONTROL: before the workflow cover, the creator outside the pause and the pause’s stored role both name the workflow', () => {
    const b = box();
    setup(b);
    expect(rolesShown(b)).toEqual([
      { id: 'w', name: 'W', takenOver: false, from: { name: 'c@x.ch', role: 'workflow-created' } },
      [['e@x.ch', ['edited', 'workflow-created']], ['c@x.ch', ['created', 'workflow-created']]],
    ]);
  });

  it('with the workflow covered, neither the stored role of the pause nor the creator read through its mark names the workflow', () => {
    const b = box();
    setup(b);
    b.db.prepare(`UPDATE workflows SET ${COVER_FROM_MARKS} WHERE id = 'w'`).run(nowS());
    expect(rolesShown(b)).toEqual([null, [['e@x.ch', ['edited']], ['c@x.ch', ['created']]]]);
  });
});

// A pause records the roles as the marks stood then (`paused_for`). Once the owner has taken the
// workflow over, those roles are the owner's: the plan's takeover names them no more, also when
// another member changed the workflow since, so the workflow is in the preview again. Only the
// product's writers set the marks, the pause, the cover and the times here.
describe('a role the pause recorded is not named once the owner took it over', () => {
  const as = (email: string): Extract<Parameters<WorkflowStore['upsert']>[1], { kind: 'mandate' }> =>
    ({ kind: 'mandate', email, mandateId: `g-${email}` });
  const save = (b: Box, by: string, n: number): void =>
    b.workflows.upsert({ id: 'w', name: 'W', definitionJson: JSON.stringify({ id: 'w', name: 'W', steps: [], n }) }, as(by));
  const sweep = (b: Box, atS: number): string[] => pauseEndedPlans({ db: b.db, endOf: (id) => b.ends.endRow(id), nowS: atS }).paused;
  /** The owner takes the workflow over on its own, with the takeover's clock at `atS`. */
  const takeWorkflow = (b: Box, atS: number): void => {
    const d: WorkflowTakeoverDeps = {
      db: b.db, triggers: b.triggers, isLive: (id) => b.ends.isLive(id), audit: b.audit, prompts: b.prompts,
      workflows: b.workflows, hasher: b.engineDb, profiles: null, now: () => new Date(atS * 1000),
    };
    const p = workflowTakeoverPreview(d, 'w');
    if (p.kind !== 'preview') throw new Error(`no workflow preview: ${JSON.stringify(p)}`);
    expect(takeOverWorkflow(d, 'w', p.preview.expect).kind).toBe('taken_over');
  };
  const shown = (b: Box): unknown => {
    const p = takeoverPreview(deps(b), 'p');
    return p.kind === 'preview' && p.preview.members.map((m) => [m.name, m.roles]);
  };
  /** c creates the workflow; m sets up the plan on it and changes the workflow; m's access ends and the sweep pauses the plan at `atS`. */
  const changedByTheEnded = (b: Box, atS: number): void => {
    renewed(b, 'c@x.ch');
    renewed(b, 'x@x.ch');
    save(b, 'c@x.ch', 1);
    plan(b, 'p', { by: 'm@x.ch', effect: 'run_workflow', workflow: 'w' });
    save(b, 'm@x.ch', 2);
    ended(b, 'm@x.ch');
    expect(sweep(b, atS)).toEqual(['p']);
  };

  it('a change the pause recorded is not named once the workflow was taken over after it; without that takeover, it is', () => {
    const at = nowS();
    const b = box();
    changedByTheEnded(b, at);
    takeWorkflow(b, at + 1);
    save(b, 'x@x.ch', 3);
    expect(shown(b)).toEqual([['m@x.ch', ['created']], ['x@x.ch', ['workflow-edited']]]);

    const control = box();
    changedByTheEnded(control, at);
    save(control, 'x@x.ch', 3);
    expect(shown(control)).toEqual([['m@x.ch', ['created', 'workflow-edited']], ['x@x.ch', ['workflow-edited']]]);
  });

  it('a takeover in the same second as the pause leaves the recorded change named', () => {
    const at = nowS();
    const b = box();
    changedByTheEnded(b, at);
    takeWorkflow(b, at);
    save(b, 'x@x.ch', 3);
    expect(shown(b)).toEqual([['m@x.ch', ['created', 'workflow-edited']], ['x@x.ch', ['workflow-edited']]]);
  });

  it('a change recorded by a second pause after the workflow takeover is named: the entry keeps its own time, not the first pause’s', () => {
    const at = nowS();
    const b = box();
    // c has no recorded end: no sweep pauses for it, and it cannot be told live, so the workflow
    // takeover is not refused for a live member.
    renewed(b, 'x@x.ch');
    save(b, 'c@x.ch', 1);
    plan(b, 'p', { by: 'm@x.ch', effect: 'run_workflow', workflow: 'w' });
    ended(b, 'm@x.ch');
    expect(sweep(b, at)).toEqual(['p']);
    takeWorkflow(b, at + 10);
    // After the takeover, e changes the workflow, and e's access ends: the plan, still paused for
    // m, is paused for e too. Then x changes it, so e's mark is no longer the workflow's.
    save(b, 'e@x.ch', 2);
    ended(b, 'e@x.ch');
    expect(sweep(b, at + 20)).toEqual(['p']);
    save(b, 'x@x.ch', 3);
    expect(row(b, 'p')['paused_at']).toBe(at);
    expect(shown(b)).toEqual([['m@x.ch', ['created']], ['e@x.ch', ['workflow-edited']], ['x@x.ch', ['workflow-edited']]]);
  });

  it('the creation the pause recorded is not named once the creator’s mark is covered; without the takeover, it is', () => {
    const setup = (b: Box): void => {
      renewed(b, 'x@x.ch');
      save(b, 'c@x.ch', 1);
      plan(b, 'p', { by: 'c@x.ch', effect: 'run_workflow', workflow: 'w' });
      ended(b, 'c@x.ch');
      expect(sweep(b, nowS())).toEqual(['p']);
    };
    const b = box();
    setup(b);
    takeWorkflow(b, nowS() + 1);
    save(b, 'x@x.ch', 2);
    expect(shown(b)).toEqual([['c@x.ch', ['created']], ['x@x.ch', ['workflow-edited']]]);

    const control = box();
    setup(control);
    save(control, 'x@x.ch', 2);
    expect(shown(control)).toEqual([['c@x.ch', ['created', 'workflow-created']], ['x@x.ch', ['workflow-edited']]]);
  });

  it('a mark on the plan the owner took over before names nobody when the plan is paused again', () => {
    const b = box();
    plan(b, 'p', { by: 'c@x.ch' });
    ended(b, 'c@x.ch');
    pause(b, 'p', 'c@x.ch');
    take(b, 'p');
    // e changes the plan, the owner stamps it again, and e's access ends.
    expect(b.triggers.markEditedBy('p', as('e@x.ch'), true)).toBe(true);
    b.triggers.setConfirmedAt('p', new Date().toISOString(), 'owner');
    ended(b, 'e@x.ch');
    expect(sweep(b, nowS())).toEqual(['p']);
    expect(shown(b)).toEqual([['e@x.ch', ['edited']]]);
  });

  it('a change to the plan the owner took over is not recorded when the same member is paused for a later change to the workflow', () => {
    const b = box();
    b.workflows.upsert({ id: 'w', name: 'W', definitionJson: JSON.stringify({ id: 'w', name: 'W', steps: [] }) }, { kind: 'owner' });
    plan(b, 'p', { by: 'c@x.ch', effect: 'run_workflow', workflow: 'w' });
    expect(b.triggers.markEditedBy('p', as('e@x.ch'), true)).toBe(true);
    b.triggers.setConfirmedAt('p', new Date().toISOString(), 'owner');
    ended(b, 'e@x.ch');
    expect(sweep(b, nowS())).toEqual(['p']);
    take(b, 'p');
    save(b, 'e@x.ch', 2);
    expect(sweep(b, nowS())).toEqual(['p']);
    expect(shown(b)).toEqual([['e@x.ch', ['workflow-edited']]]);
  });
});

// The library card's sentence about taking a plan over (UX-053, ux U-079 (b), U-119) counts these.
describe('which workflows a takeover would move to the owner, and through how many paused plans', () => {
  it('counts each paused plan whose takeover covers the workflow, and only those', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p1', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    plan(b, 'p2', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    plan(b, 'live', { effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    pause(b, 'p1', 'h@x.ch');
    expect([...workflowsCoveredByTakeover(deps(b))]).toEqual([['w', 1]]);
    pause(b, 'p2', 'h@x.ch');
    // A plan that is not paused offers nothing to take over, and is not counted.
    expect([...workflowsCoveredByTakeover(deps(b))]).toEqual([['w', 2]]);
    // The same decision the takeover shows: each counted plan's preview says the workflow is taken over.
    for (const id of ['p1', 'p2']) {
      const pv = takeoverPreview(deps(b), id);
      expect(pv.kind === 'preview' && pv.preview.workflow?.takenOver).toBe(true);
    }
  });

  it('opens only the paused plans, not every plan that runs a workflow', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    // Plans of another workflow: the paused plan's own read does not reach them, only the scan could.
    workflow(b, 'w2', { email: 'h@x.ch' });
    for (const id of ['live-1', 'live-2', 'live-3']) plan(b, id, { effect: 'run_workflow', workflow: 'w2' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    const opened: string[] = [];
    const t = b.triggers;
    const triggers: TakeoverDeps['triggers'] = {
      getById: (id, opts) => { opened.push(id); return t.getById(id, opts); },
      endWait: t.endWait.bind(t), setConfirmedAt: t.setConfirmedAt.bind(t), getStampConnections: t.getStampConnections.bind(t),
    };
    expect(workflowsCoveredByTakeover(deps(b, { triggers })).get('w')).toBe(1);
    // A list read for every ended workflow on the page must not open each live plan as well.
    expect(opened).toEqual(['p']);
  });

  it('a paused plan whose takeover leaves the workflow with a live member is not counted', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    expect(workflowsCoveredByTakeover(deps(b)).get('w')).toBe(1);
    // Twin: a live member changes the workflow after the pause; the takeover then leaves it to that member.
    editor(b, 'workflows', 'w', 'm2@x.ch');
    renewed(b, 'm2@x.ch');
    const pv = takeoverPreview(deps(b), 'p');
    expect(pv.kind === 'preview' && pv.preview.workflow?.takenOver).toBe(false);
    expect(workflowsCoveredByTakeover(deps(b)).has('w')).toBe(false);
  });

  it('a paused plan the takeover refuses (its run holds the lease) is not counted', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    expect(workflowsCoveredByTakeover(deps(b)).get('w')).toBe(1);
    b.db.prepare("UPDATE triggers SET lease_holder = 'other', lease_until = ? WHERE id = 'p'").run(new Date(Date.now() + 60_000).toISOString());
    expect(takeoverPreview(deps(b), 'p')).toEqual({ kind: 'refused', refusal: 'running' });
    expect(workflowsCoveredByTakeover(deps(b)).size).toBe(0);
  });

  it('with plan pausing off there is nothing to take over, so nothing is counted', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    expect(workflowsCoveredByTakeover(deps(b)).get('w')).toBe(1);
    const back = setPlanPauseForTests(false);
    try {
      expect(takeoverPreview(deps(b), 'p')).toEqual({ kind: 'refused', refusal: 'not_available' });
      expect(workflowsCoveredByTakeover(deps(b)).size).toBe(0);
    } finally { back(); }
  });
});

describe('the other plans on the workflow', () => {
  it('lists every plan whose members change, releases a paused one no member holds, and leaves the mandate’s own paused', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    plan(b, 'owners-paused', { effect: 'run_workflow', workflow: 'w' });
    plan(b, 'owners-live', { effect: 'run_workflow', workflow: 'w' });
    plan(b, 'mandates-own', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    plan(b, 'owners-stopped', { effect: 'run_workflow', workflow: 'w', once: true });
    ended(b, 'h@x.ch');
    for (const id of ['p', 'owners-paused', 'mandates-own']) pause(b, id, 'h@x.ch');
    b.db.prepare("UPDATE triggers SET status = 'stopped', last_run_status = 'stopped', last_run_result = ? WHERE id = 'owners-paused'").run(PLAN_ENDED_RESULT);
    b.db.prepare("UPDATE triggers SET status = 'stopped', next_run_at = NULL WHERE id = 'owners-stopped'").run();
    const p = takeoverPreview(deps(b), 'p');
    if (p.kind !== 'preview') throw new Error('no preview');
    expect(p.preview.memberChanges.map((c) => [c.id, c.before, c.after, c.runsNoMore])).toEqual([
      ['owners-live', tag('h@x.ch'), null, false],
      ['owners-paused', tag('h@x.ch'), null, false],
      ['owners-stopped', tag('h@x.ch'), null, true],
    ]);
    expect(p.preview.alsoReleased).toEqual([{ id: 'owners-paused', title: 'Plan owners-paused' }]);
    takeOver(deps(b), 'p', p.preview.expect);
    const released = row(b, 'owners-paused');
    // Released with the same steps as the plan taken over: a stopped plan would never run again.
    expect([released['paused_at'], released['status'], (released['next_run_at'] as string) > new Date().toISOString()]).toEqual([null, 'open', true]);
    // Released, not taken over: no stamp of its own is written.
    expect(released['confirmed_by']).toBe('owner');
    expect(released['covered_created_by']).toBeNull();
    expect(row(b, 'mandates-own')['paused_at']).not.toBeNull();
  });

  it('after a renewal, a plan the renewed member still holds stays paused', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p1', { effect: 'run_workflow', workflow: 'w' });
    // p2's own schedule is m3's, set up before the pause; m3 ended with h, and both were renewed.
    plan(b, 'p2', { by: 'm3@x.ch', effect: 'run_workflow', workflow: 'w' });
    b.db.prepare("UPDATE triggers SET created_at = '2026-01-01 00:00:00' WHERE id = 'p2'").run();
    ended(b, 'h@x.ch');
    ended(b, 'm3@x.ch');
    pause(b, 'p1', 'h@x.ch');
    pause(b, 'p2', 'h@x.ch', 'm3@x.ch');
    renewed(b, 'h@x.ch');
    renewed(b, 'm3@x.ch');
    const p = takeoverPreview(deps(b), 'p1');
    expect(p.kind === 'preview' && p.preview.alsoReleased).toEqual([]);
    take(b, 'p1');
    // The member is live, but it is one p2 was paused for: p2 waits for its own takeover.
    expect(row(b, 'p2')['paused_at']).not.toBeNull();
  });

  it('a plan it would release whose run still holds its lease refuses the takeover as running', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    plan(b, 'o', { effect: 'run_workflow', workflow: 'w', once: true });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    pause(b, 'o', 'h@x.ch');
    b.db.prepare("UPDATE triggers SET lease_holder = 'other', lease_until = ? WHERE id = 'o'").run(new Date(Date.now() + 60_000).toISOString());
    expect(takeoverPreview(deps(b), 'p')).toEqual({ kind: 'refused', refusal: 'running' });
    expect(row(b, 'o')['paused_at']).not.toBeNull();
  });

  it('a plan whose workflow member stays changes nothing for the others', () => {
    const b = box();
    workflow(b, 'w', { email: 'm2@x.ch' });
    renewed(b, 'm2@x.ch');
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    plan(b, 'other', { effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    const p = takeoverPreview(deps(b), 'p');
    expect(p.kind === 'preview' && [p.preview.memberChanges, p.preview.alsoReleased, p.preview.runsAs]).toEqual([[], [], tag('m2@x.ch')]);
  });
});

describe('what the takeover is held to', () => {
  const ready = (b: Box): string => {
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    plan(b, 'other', { effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    const p = takeoverPreview(deps(b), 'p');
    if (p.kind !== 'preview') throw new Error('no preview');
    return p.preview.expect;
  };

  it('a change to the workflow’s steps after the preview refuses it, and nothing is written', () => {
    const b = box();
    const expect0 = ready(b);
    b.db.prepare("UPDATE workflows SET definition_json = '{\"steps\":[1]}' WHERE id = 'w'").run();
    expect(takeOver(deps(b), 'p', expect0)).toEqual({ kind: 'refused', refusal: 'changed' });
    expect(row(b, 'p')['paused_at']).not.toBeNull();
    expect(b.prompts.calls).toEqual([]);
  });

  it('a change that lands while the questions are closed is caught inside the transaction', () => {
    const b = box();
    const expect0 = ready(b);
    const racing = { ...b.prompts, expirePendingForTrigger: (id: string, reason: 'plan_taken_over'): number => {
      b.db.prepare("UPDATE workflows SET definition_json = '{\"steps\":[9]}' WHERE id = 'w'").run();
      return b.prompts.expirePendingForTrigger(id, reason);
    } };
    expect(takeOver(deps(b, { prompts: racing }), 'p', expect0)).toEqual({ kind: 'refused', refusal: 'changed' });
    expect(row(b, 'p')['paused_at']).not.toBeNull();
  });

  it('a change to another plan it lists refuses it', () => {
    const b = box();
    const expect0 = ready(b);
    b.db.prepare("UPDATE triggers SET title = 'Renamed' WHERE id = 'other'").run();
    expect(takeOver(deps(b), 'p', expect0)).toEqual({ kind: 'refused', refusal: 'changed' });
  });

  it('its digest is its own: the stamp digest of the same plan does not pass', () => {
    const b = box();
    const expect0 = ready(b);
    const stamp = stampExpect(b.triggers.getById('p')!, null, []);
    expect(stamp).not.toBe(expect0);
    expect(takeOver(deps(b), 'p', stamp)).toEqual({ kind: 'refused', refusal: 'changed' });
    expect(TAKEOVER_DIGEST_PREFIX).toBe('lynox:plan-takeover:v1');
  });
});

describe('what it refuses', () => {
  it('with the pause off, everything is not_available', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    pause(b, 'p', 'h@x.ch');
    restore();
    restore = setPlanPauseForTests(false);
    expect([takeoverPreview(deps(b), 'p'), takeOver(deps(b), 'p', 'x')]).toEqual([
      { kind: 'refused', refusal: 'not_available' }, { kind: 'refused', refusal: 'not_available' },
    ]);
  });

  it('a plan that is not paused — stamped or not — has nothing to take over, and gets no stamp', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    b.db.prepare("UPDATE triggers SET confirmed_at = NULL, confirmed_by = NULL WHERE id = 'p'").run();
    expect(takeoverPreview(deps(b), 'p')).toEqual({ kind: 'refused', refusal: 'nothing_to_take_over' });
    expect(row(b, 'p')['confirmed_at']).toBeNull();
    expect(b.prompts.calls).toEqual([]);
  });

  it('a paused plan that was completed has nothing to take over', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    pause(b, 'p', 'h@x.ch');
    b.db.prepare("UPDATE triggers SET status = 'completed' WHERE id = 'p'").run();
    expect(takeoverPreview(deps(b), 'p')).toEqual({ kind: 'refused', refusal: 'nothing_to_take_over' });
  });

  it('a bulk run is refused as bulk, before its pause is read', () => {
    const b = box();
    plan(b, 'p', { effect: 'bulk_apply' });
    expect(takeoverPreview(deps(b), 'p')).toEqual({ kind: 'refused', refusal: 'bulk' });
  });

  it('a workflow whose authorship cannot be read is unreadable, and the plan stays paused', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    pause(b, 'p', 'h@x.ch');
    b.db.exec('ALTER TABLE workflows RENAME COLUMN mandate_edited_at TO gone');
    expect(takeoverPreview(deps(b), 'p')).toEqual({ kind: 'refused', refusal: 'unreadable' });
    expect(takeOver(deps(b), 'p', 'x')).toEqual({ kind: 'refused', refusal: 'unreadable' });
    b.db.exec('ALTER TABLE workflows RENAME COLUMN gone TO mandate_edited_at');
    expect(row(b, 'p')['paused_at']).not.toBeNull();
  });

  it('a run that holds its lease is running; a lapsed lease is cleared, so the next claim is not an interruption', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    const later = new Date(Date.now() + 60_000).toISOString();
    b.db.prepare("UPDATE triggers SET lease_holder = 'other', lease_until = ?, lease_since = ? WHERE id = 'p'").run(later, PAST);
    expect(takeoverPreview(deps(b), 'p')).toEqual({ kind: 'refused', refusal: 'running' });
    b.db.prepare("UPDATE triggers SET lease_until = ? WHERE id = 'p'").run(PAST);
    expect(take(b, 'p').kind).toBe('taken_over');
    expect([row(b, 'p')['lease_holder'], row(b, 'p')['lease_until']]).toEqual([null, null]);
    expect(b.triggers.claimLease('p', 'me', later, new Date().toISOString())).toBe('claimed');
  });

  it('an audit row that cannot be written rolls everything back', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    vi.spyOn(b.audit, 'record').mockImplementation(() => { throw new Error('disk I/O error'); });
    const before = row(b, 'p');
    expect(take(b, 'p')).toEqual({ kind: 'refused', refusal: 'unrecorded' });
    expect(row(b, 'p')).toEqual(before);
  });

  it('a question that cannot be closed refuses it before engine.db is written', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    const before = row(b, 'p');
    const broken = { ...b.prompts, expirePendingForTrigger: (): number => { throw new Error('SQLITE_BUSY'); } };
    expect(take(b, 'p', deps(b, { prompts: broken }))).toEqual({ kind: 'refused', refusal: 'prompts' });
    expect(row(b, 'p')).toEqual(before);
  });
});

describe('its questions, its status and its next run', () => {
  it('settles the open question and detaches every answer, of the plan and of a plan it releases', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    plan(b, 'o', { effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    pause(b, 'o', 'h@x.ch');
    b.prompts.answered.set('p', ['q1', 'q2']);
    b.prompts.answered.set('o', ['q3']);
    take(b, 'p');
    expect(b.prompts.calls).toEqual(['expire p', 'release q1', 'release q2', 'expire o', 'release q3']);
    // A late answer to a question closed here hears that the plan was taken over.
    expect(b.prompts.reasons).toEqual(['plan_taken_over', 'plan_taken_over']);
  });

  it('a plan still waiting ends its wait once, through the store’s own end of a wait', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    b.db.prepare("UPDATE triggers SET status = 'waiting', waiting_until = ? WHERE id = 'p'").run(PAST);
    const spy = vi.spyOn(b.triggers, 'endWait');
    take(b, 'p');
    expect(spy.mock.calls).toEqual([['p', 'open']]);
    expect([row(b, 'p')['status'], row(b, 'p')['waiting_until']]).toEqual(['open', null]);
  });

  it('a cron plan runs at its next occurrence from now; the missed runs are not made up', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    const p = takeoverPreview(deps(b), 'p');
    expect(p.kind === 'preview' && p.preview.schedule).toBe('next_cron');
    take(b, 'p');
    expect((row(b, 'p')['next_run_at'] as string) > new Date().toISOString()).toBe(true);
  });

  it('a one-shot whose time passed, or that stopped part-way, runs only on Run now; one due later keeps its time', () => {
    const cases = [
      { name: 'missed', next: PAST, stop: false, schedule: 'run_now_only_missed', after: null },
      { name: 'partial', next: PAST, stop: true, schedule: 'run_now_only_partial', after: null },
      { name: 'later', next: '2099-01-01T00:00:00.000Z', stop: false, schedule: 'kept', after: '2099-01-01T00:00:00.000Z' },
    ];
    for (const c of cases) {
      const b = box();
      plan(b, 'p', { by: 'h@x.ch', once: true, nextRunAt: c.next });
      ended(b, 'h@x.ch');
      pause(b, 'p', 'h@x.ch');
      if (c.stop) b.db.prepare("UPDATE triggers SET status = 'stopped', last_run_status = 'stopped', last_run_result = ? WHERE id = 'p'").run(ACCESS_ENDED_PAUSED_RESULT);
      const p = takeoverPreview(deps(b), 'p');
      expect([c.name, p.kind === 'preview' && p.preview.schedule]).toEqual([c.name, c.schedule]);
      // The date the run was due, for T-6 in the view; none where the plan keeps its time.
      expect([c.name, p.kind === 'preview' && p.preview.dueAt]).toEqual([c.name, c.after === null ? c.next : null]);
      take(b, 'p');
      expect([c.name, row(b, 'p')['next_run_at'], row(b, 'p')['status']]).toEqual([c.name, c.after, 'open']);
    }
  });

  it('a watch keeps its next check', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch', source: 'watch' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    take(b, 'p');
    expect(row(b, 'p')['next_run_at']).toBe(PAST);
  });
});

describe('a mandate’s change to a workflow taken over', () => {
  it('a save or a rename by a mandate is a new mark, not covered: the workflow has that member again', () => {
    for (const how of ['save', 'rename'] as const) {
      const b = box();
      workflow(b, 'w', { email: 'h@x.ch' });
      plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
      b.db.prepare("UPDATE workflows SET mandate_editor = ?, mandate_editor_id = 'g-h@x.ch', mandate_edited_at = datetime('now') WHERE id = 'w'").run(tag('h@x.ch'));
      ended(b, 'h@x.ch');
      pause(b, 'p', 'h@x.ch');
      take(b, 'p');
      const m = { kind: 'mandate' as const, email: 'h@x.ch', mandateId: 'g-h@x.ch' };
      if (how === 'save') b.workflows.upsert({ id: 'w', name: 'W', definitionJson: '{"steps":[2]}' }, m);
      else b.workflows.rename('w', 'W renamed', m);
      const r = b.db.prepare('SELECT covered_edited_by, covered_edited_id, covered_edited_at FROM workflows WHERE id = ?').get('w');
      expect([how, r]).toEqual([how, { covered_edited_by: null, covered_edited_id: null, covered_edited_at: null }]);
      expect([how, planMandate(planAuthorshipOfWorkflow(b.workflows.authorship('w')!))?.principal.email]).toEqual([how, 'h@x.ch']);
    }
  });
});

describe('no other write touches the cover', () => {
  it('the owner’s and the engine’s own writes leave every covered column as the takeover wrote it', () => {
    const b = box();
    workflow(b, 'w', { email: 'h@x.ch' });
    plan(b, 'p', { by: 'h@x.ch', effect: 'run_workflow', workflow: 'w' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    take(b, 'p');
    const cover = (): unknown => [
      b.db.prepare('SELECT covered_created_by, covered_created_id, covered_created_at, covered_edited_by, covered_edited_id, covered_edited_at, covered_at FROM triggers WHERE id = ?').get('p'),
      b.db.prepare('SELECT covered_created_by, covered_created_id, covered_created_at, covered_edited_by, covered_edited_id, covered_edited_at, covered_at FROM workflows WHERE id = ?').get('w'),
    ];
    const before = cover();
    b.triggers.updateFields('p', { title: 'Renamed' });
    b.triggers.updateRunResult('p', { lastRunAt: PAST, lastRunResult: 'ok', lastRunStatus: 'success', nextRunAt: PAST, retryCount: 0 });
    b.triggers.setEnabled('p', false);
    b.triggers.setConfirmedAt('p', '2026-03-01T00:00:00.000Z', 'owner');
    b.triggers.markEditedBy('p', { kind: 'owner' }, false);
    b.workflows.upsert({ id: 'w', name: 'W2', definitionJson: '{"steps":[]}' }, { kind: 'owner' });
    b.workflows.rename('w', 'W3', { kind: 'owner' });
    const tasks = new TaskManager(b.history);
    tasks.complete('p');
    tasks.reopen('p');
    b.workflows.upsertCopy({ id: 'w-copy', name: 'W copy', definitionJson: '{"steps":[]}', isTemplate: false }, { kind: 'owner' }, 'w');
    expect(cover()).toEqual(before);
    expect(memberOf(b, 'p')).toBeUndefined();
  });

  it('the same writes leave a paused plan paused, with who it was paused for', () => {
    const b = box();
    plan(b, 'p', { by: 'h@x.ch' });
    ended(b, 'h@x.ch');
    pause(b, 'p', 'h@x.ch');
    const pauseOf = (): unknown => b.db.prepare('SELECT paused_at, paused_db_at, paused_due_at, paused_for FROM triggers WHERE id = ?').get('p');
    const before = pauseOf();
    b.triggers.updateFields('p', { title: 'Renamed' });
    b.triggers.updateRunResult('p', { lastRunAt: PAST, lastRunResult: 'ok', lastRunStatus: 'success', nextRunAt: PAST, retryCount: 0 });
    b.triggers.setEnabled('p', false);
    b.triggers.setConfirmedAt('p', '2026-03-01T00:00:00.000Z', 'owner');
    b.triggers.markEditedBy('p', { kind: 'owner' }, false);
    expect(pauseOf()).toEqual(before);
  });
});

describe('after a person erasure took the address of a person with access', () => {
  const ADDR = 'h@x.ch';
  /** Every column of every schedule and workflow, as text: the address is in none of them. */
  const holdsAddress = (b: Box): boolean => ['triggers', 'workflows']
    .some((t) => JSON.stringify(b.db.prepare(`SELECT * FROM ${t}`).all()).toLowerCase().includes(ADDR));
  const pauseFor = (b: Box, id: string, grants: string[]): void => {
    writePause(b.db, id, grants.map((g) => ({ mandateId: g, email: ADDR, reason: 'expired', endsAt: nowS() - H, roles: ['created'], closedPrompt: false })));
  };
  const members = (b: Box, id: string): Array<{ name: string; roles: string[] }> => {
    const p = takeoverPreview(deps(b), id);
    if (p.kind !== 'preview') throw new Error(p.kind);
    return p.preview.members.map((m) => ({ name: m.name, roles: [...m.roles] }));
  };

  it('a pseudonym is never an address, and an address never a pseudonym', () => {
    expect(isErasedMandateEmail(erasedMandateEmail('g1'))).toBe(true);
    expect(isErasedMandateEmail('~x@y.ch')).toBe(false);
    expect(isErasedMandateEmail(ADDR)).toBe(false);
    expect(isErasedMandateEmail('')).toBe(false);
    // A grant id that could read as an address gives the bare mark.
    expect(erasedMandateEmail('a@b.ch')).toBe('~');
  });

  it('writes every mark and the pause of that address, compared trimmed and in any case, in schedules, workflows and a copy', () => {
    const b = box();
    workflow(b, 'w', { email: 'H@X.ch', grant: 'g1' });
    // A copy carries the source's mark as its editor's (`upsertCopy`).
    b.workflows.upsertCopy({ id: 'w2', name: 'W2', definitionJson: '{"steps":[]}', isTemplate: false }, { kind: 'owner' }, 'w');
    plan(b, 'p', { by: ADDR, grant: 'g1', effect: 'run_workflow', workflow: 'w' });
    editor(b, 'triggers', 'p', ADDR, 'g1');
    b.db.prepare("UPDATE triggers SET edited_by = ?, covered_created_by = ?, covered_created_id = 'g1', covered_edited_by = ?, covered_edited_id = 'g1' WHERE id = 'p'").run(tag(ADDR), tag(ADDR), tag(ADDR));
    plan(b, 'other', { by: 'o@x.ch', grant: 'g9' });
    ended(b, ADDR, 'g1');
    pauseFor(b, 'p', ['g1']);
    expect(planMarksNaming(b.db, ' H@x.CH ')).toEqual(['triggers:p', 'workflows:w', 'workflows:w2']);
    expect(erasePlanMarks(b.db, ' H@x.CH ')).toBe(3);
    expect(holdsAddress(b)).toBe(false);
    const r = row(b, 'p');
    expect([r['created_by'], r['edited_by'], r['mandate_editor'], r['covered_created_by'], r['covered_edited_by']]).toEqual(Array(5).fill('mandate:~g1'));
    const wf = (id: string): unknown[] => Object.values(b.db.prepare('SELECT created_by, mandate_editor FROM workflows WHERE id = ?').get(id) as object);
    expect(wf('w')).toEqual(['mandate:~g1', null]);
    expect(wf('w2')[1]).toBe('mandate:~g1');
    expect((JSON.parse(r['paused_for'] as string) as PausedFor[]).map((e) => [e.mandateId, e.email])).toEqual([['g1', '~g1']]);
    expect(r['paused_at']).not.toBeNull();
    // Someone else's plan is left as it was, and a second run finds nothing.
    expect(row(b, 'other')['created_by']).toBe(tag('o@x.ch'));
    expect(erasePlanMarks(b.db, ADDR)).toBe(0);
  });

  it('the takeover lists the person once per access, before and after, and names no address and no pseudonym', () => {
    const b = box();
    plan(b, 'p', { by: ADDR, grant: 'g1' });
    editor(b, 'triggers', 'p', ADDR, 'g2');
    ended(b, ADDR, 'g1');
    ended(b, ADDR, 'g2');
    pauseFor(b, 'p', ['g1', 'g2']);
    const before = members(b, 'p');
    erasePlanMarks(b.db, ADDR);
    const after = members(b, 'p');
    expect(after.length).toBe(before.length);
    expect(after.map((m) => m.roles)).toEqual(before.map((m) => m.roles));
    expect(after.every((m) => m.name === '')).toBe(true);
    const p = takeoverPreview(deps(b), 'p');
    expect(JSON.stringify(p)).not.toMatch(/~|h@x\.ch/i);
    const done = take(b, 'p');
    expect(done.kind).toBe('taken_over');
    expect(JSON.stringify(done.kind === 'taken_over' ? done.runsAs : null)).not.toContain('~');
  });

  it('the editor\'s own grant names the editor\'s marks', () => {
    const b = box();
    plan(b, 'p', { by: ADDR, grant: 'g1' });
    editor(b, 'triggers', 'p', ADDR, 'g2');
    b.db.prepare("UPDATE triggers SET edited_by = ? WHERE id = 'p'").run(tag(ADDR));
    erasePlanMarks(b.db, ADDR);
    const r = row(b, 'p');
    expect([r['created_by'], r['mandate_editor'], r['edited_by']]).toEqual(['mandate:~g1', 'mandate:~g2', 'mandate:~g2']);
  });

  it('marks without a grant get one value per person within a run, not a bare mark two people would share', () => {
    const b = box();
    plan(b, 'p1', { by: ADDR, grant: null });
    plan(b, 'p2', { by: ADDR, grant: null });
    plan(b, 'q', { by: 'o@x.ch', grant: null });
    erasePlanMarks(b.db, ADDR);
    erasePlanMarks(b.db, 'o@x.ch');
    const [p1, p2, q] = ['p1', 'p2', 'q'].map((id) => row(b, id)['created_by'] as string);
    expect(p1).toBe(p2);
    expect(p1).not.toBe(q);
    expect(p1).not.toBe('mandate:~');
    expect(isErasedMandateEmail(p1.slice('mandate:'.length))).toBe(true);
    expect(isErasedMandateEmail(q.slice('mandate:'.length))).toBe(true);
  });

  it('names the grants beside the address, for the erasure to check whether one is live', () => {
    const b = box();
    plan(b, 'p', { by: ADDR, grant: 'g1' });
    plan(b, 'q', { by: 'o@x.ch', grant: 'g9' });
    pauseFor(b, 'q', ['g3']);
    expect(grantsNaming(b.db, ADDR)).toEqual(['g1', 'g3']);
  });

  it('reads an address in an unreadable record only as a whole address', () => {
    expect(holdsWholeAddress('{"email":"a@x.ch"', 'a@x.ch')).toBe(true);
    expect(holdsWholeAddress('{"email":"ba@x.ch"', 'a@x.ch')).toBe(false);
    expect(holdsWholeAddress('{"email":"x.a@x.ch"', 'a@x.ch')).toBe(false);
    expect(holdsWholeAddress('{"email":"a@x.chx"', 'a@x.ch')).toBe(false);
    expect(holdsWholeAddress('{"email":"a@x.ch"', 'x.ch')).toBe(false);
    const b = box();
    plan(b, 'p', {});
    b.db.prepare("UPDATE triggers SET paused_for = ? WHERE id = 'p'").run('[{"email":"ba@x.ch"');
    erasePlanMarks(b.db, 'a@x.ch');
    expect(row(b, 'p')['paused_for']).toBe('[{"email":"ba@x.ch"');
  });

  it('the workflow takeover names the plans that change by no pseudonym', () => {
    const b = box();
    workflow(b, 'w', { email: ADDR, grant: 'g1' });
    plan(b, 'owners', { effect: 'run_workflow', workflow: 'w' });
    ended(b, ADDR, 'g1');
    erasePlanMarks(b.db, ADDR);
    const d: WorkflowTakeoverDeps = {
      db: b.db, triggers: b.triggers, isLive: (id) => b.ends.isLive(id), audit: b.audit, prompts: b.prompts,
      workflows: b.workflows, hasher: b.engineDb, profiles: null, now: () => new Date(),
    };
    const p = workflowTakeoverPreview(d, 'w');
    if (p.kind !== 'preview') throw new Error(p.kind);
    expect(p.preview.memberChanges.map((c) => [c.id, c.before, c.after])).toEqual([['owners', 'mandate:', null]]);
    expect(JSON.stringify(p.preview)).not.toMatch(/~|h@x\.ch/i);
  });

  it('the push names a description, never the pseudonym', () => {
    const entry: PausedFor = { mandateId: 'g1', email: '~g1', reason: 'revoked', endsAt: nowS() - H, roles: ['created'], closedPrompt: false };
    const texts = [
      pauseNotice(entry, 1, 'none', 'en'), pauseNotice(entry, 2, 'none', 'de'),
      advanceWarning('~g1', nowS() + H, 1, false, 'en'), advanceWarning('~g1', nowS() + H, 1, false, 'de'),
    ].map((m) => `${m.title}\n${m.body}`);
    for (const t of texts) expect(t).not.toContain('~');
    expect(texts[0]).toContain('A deleted person');
    expect(texts[1]).toContain('einer gelöschten Person');
  });

  it('a grant no login recorded an end for: a later login would make the plan act for and ask the erased person, unless the erasure ended it with the marks', async () => {
    const isLive = (b: Box) => (id: string): boolean => b.ends.isLive(id);
    // Without ending the grant: the case the erasure has to close.
    const open = box();
    plan(open, 'p', { by: ADDR, grant: 'g1' });
    expect(open.ends.endRow('g1')).toBeUndefined();
    erasePlanMarks(open.db, ADDR);
    renewed(open, ADDR, 'g1');
    expect((await planActsFor(open.history.getTrigger('p')!, open.history, isLive(open)))?.kind).toBe('mandate');
    expect(await planAsks(open.history.getTrigger('p')!, open.history, isLive(open))).toMatchObject({ kind: 'mandate', email: '~g1' });
    // Ending it in the same step: the login stays ended, the plan neither acts for the person nor asks them.
    const b = box();
    plan(b, 'p', { by: ADDR, grant: 'g1' });
    erasePlanMarks(b.db, ADDR, (g) => { b.ends.revokeInTransaction(g); });
    renewed(b, ADDR, 'g1');
    expect(b.ends.isLive('g1')).toBe(false);
    expect(await planActsFor(b.history.getTrigger('p')!, b.history, isLive(b))).toBeUndefined();
    expect(await planAsks(b.history.getTrigger('p')!, b.history, isLive(b))).toBeUndefined();
  });

  /** Sets who wrote a plan's title and description, and the grant id stored beside it. */
  const wrote = (b: Box, id: string, textBy: string, grant: string | null = null): void => {
    b.db.prepare('UPDATE triggers SET text_by = ?, text_by_mandate_id = ? WHERE id = ?').run(textBy, grant, id);
  };

  it('the writer of the text keeps the grant stored beside it, not one of another mark of the same address', () => {
    const b = box();
    // Editor and creator name the person under two other grants: the text's own one stands.
    plan(b, 'both', { by: ADDR, grant: 'g1' });
    editor(b, 'triggers', 'both', ADDR, 'g2');
    wrote(b, 'both', tag(' H@X.ch '), 'g4');
    // Another person edited it last, and the person is named only by the creator mark and the text.
    plan(b, 'creator', { by: ADDR, grant: 'g3' });
    editor(b, 'triggers', 'creator', 'o@x.ch', 'g9');
    wrote(b, 'creator', tag(ADDR), 'g8');
    expect(planMarksNaming(b.db, ADDR)).toEqual(['triggers:both', 'triggers:creator']);
    expect(grantsNaming(b.db, ADDR)).toEqual(['g1', 'g2', 'g3', 'g4', 'g8']);
    erasePlanMarks(b.db, ADDR);
    expect([row(b, 'both')['text_by'], row(b, 'both')['text_by_mandate_id']]).toEqual(['mandate:~g4', 'g4']);
    expect(row(b, 'creator')['text_by']).toBe('mandate:~g8');
    expect(row(b, 'creator')['mandate_editor'], 'the other person\'s mark stays').toBe(tag('o@x.ch'));
  });

  it('a writer of the text without a grant of its own borrows none: it gets the run\'s one value, though other marks name the person with one', () => {
    const b = box();
    plan(b, 'p', { by: ADDR, grant: 'g1' });
    editor(b, 'triggers', 'p', ADDR, 'g2');
    wrote(b, 'p', tag(ADDR));
    // Another mark of the same person without a grant, in the same run.
    plan(b, 'q', { by: ADDR, grant: null });
    expect(grantsNaming(b.db, ADDR)).toEqual(['g1', 'g2']);
    erasePlanMarks(b.db, ADDR);
    const r = row(b, 'p');
    expect([r['created_by'], r['mandate_editor']]).toEqual(['mandate:~g1', 'mandate:~g2']);
    expect(r['text_by']).toMatch(/^mandate:~n-[0-9a-f]+$/);
    expect(r['text_by'], 'the one value of this run').toBe(row(b, 'q')['created_by']);
  });

  it('the grant beside the writer of the text names the person when another person\'s edit took the editor mark', () => {
    const b = box();
    // The owner set it up, the person wrote the text, another person changed it last.
    plan(b, 'p', {});
    b.db.prepare("UPDATE triggers SET created_by = 'owner' WHERE id = 'p'").run();
    wrote(b, 'p', tag(ADDR), 'g1');
    editor(b, 'triggers', 'p', 'o@x.ch', 'g9');
    expect(grantsNaming(b.db, ADDR)).toEqual(['g1']);
    expect(grantsNaming(b.db, 'o@x.ch'), 'positive control: the other person names their own').toEqual(['g9']);
  });

  it('on a plan the owner took over, the writer of the text keeps its own grant beside the covered marks', () => {
    const b = box();
    // The owner's marks in front, the person's moved to the covered ones (as a takeover leaves them).
    plan(b, 'edited', {});
    b.db.prepare("UPDATE triggers SET created_by = 'owner', covered_created_by = ?, covered_created_id = 'g5', covered_edited_by = ?, covered_edited_id = 'g6' WHERE id = 'edited'").run(tag(ADDR), tag(ADDR));
    wrote(b, 'edited', tag(ADDR), 'g6x');
    plan(b, 'created', {});
    b.db.prepare("UPDATE triggers SET created_by = 'owner', covered_created_by = ?, covered_created_id = 'g7' WHERE id = 'created'").run(tag(' h@X.CH'));
    wrote(b, 'created', tag(ADDR), 'g7x');
    erasePlanMarks(b.db, ADDR);
    const e = row(b, 'edited');
    const c = row(b, 'created');
    expect([e['text_by'], e['covered_edited_by'], e['covered_created_by'], e['created_by']]).toEqual(['mandate:~g6x', 'mandate:~g6', 'mandate:~g5', 'owner']);
    expect([c['text_by'], c['covered_created_by']]).toEqual(['mandate:~g7x', 'mandate:~g7']);
    expect(holdsAddress(b)).toBe(false);
  });

  it('a plan that names the person only as the writer of its text is found and erased with the run\'s one value; other writers stay, and a second run changes nothing', () => {
    const b = box();
    for (const [id, by] of [['only', tag(ADDR)], ['other', tag('o@x.ch')], ['model', 'lynox'], ['owners', 'owner']] as const) {
      plan(b, id, {});
      b.db.prepare("UPDATE triggers SET created_by = 'owner' WHERE id = ?").run(id);
      wrote(b, id, by);
    }
    // A mark of the same person without a grant, in the same run.
    plan(b, 'nogrant', { by: ADDR, grant: null });
    expect(planMarksNaming(b.db, ADDR)).toEqual(['triggers:nogrant', 'triggers:only']);
    expect(grantsNaming(b.db, ADDR)).toEqual([]);
    expect(erasePlanMarks(b.db, ADDR)).toBe(2);
    expect(holdsAddress(b)).toBe(false);
    const erased = row(b, 'only')['text_by'] as string;
    expect(erased).toBe(row(b, 'nogrant')['created_by']);
    expect(erased).toMatch(/^mandate:~n-[0-9a-f]+$/);
    expect(isErasedMandateEmail(erased.slice('mandate:'.length))).toBe(true);
    expect(['other', 'model', 'owners'].map((id) => row(b, id)['text_by'])).toEqual([tag('o@x.ch'), 'lynox', 'owner']);
    expect(erasePlanMarks(b.db, ADDR)).toBe(0);
    expect(planMarksNaming(b.db, ADDR)).toEqual([]);
    expect(row(b, 'only')['text_by']).toBe(erased);
  });

  it('a workflow has no writer of its text: the erasure writes its marks and the plan\'s writer of the text together', () => {
    const b = box();
    const columns = (t: string): string[] => (b.db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string }>).map((c) => c.name);
    expect(columns('workflows')).not.toContain('text_by');
    expect(columns('triggers'), 'positive control: the plan has one').toContain('text_by');
    workflow(b, 'w', { email: ADDR, grant: 'g1' });
    plan(b, 'p', { by: ADDR, grant: 'g1', effect: 'run_workflow', workflow: 'w' });
    wrote(b, 'p', tag(ADDR), 'g1');
    expect(erasePlanMarks(b.db, ADDR)).toBe(2);
    expect(b.db.prepare("SELECT created_by FROM workflows WHERE id = 'w'").get()).toEqual({ created_by: 'mandate:~g1' });
    expect([row(b, 'p')['created_by'], row(b, 'p')['text_by']]).toEqual(['mandate:~g1', 'mandate:~g1']);
  });

  it('the German title says whose access ended without a name to put in it', () => {
    const entry: PausedFor = { mandateId: 'g1', email: '~g1', reason: 'revoked', endsAt: nowS() - H, roles: ['created'], closedPrompt: false };
    expect([1, 2].map((c) => pauseNotice(entry, c, 'none', 'de').title)).toEqual([
      '⏸ Plan pausiert: Zugang einer gelöschten Person beendet',
      '⏸ 2 Pläne pausiert: Zugang einer gelöschten Person beendet',
    ]);
  });
});
