/**
 * A plan's pause after a mandate it depends on has provably ended.
 *
 * The access gate in `worker-loop.ts` stops a plan of an ended mandate only while that mandate
 * stays ended: once the control plane extends the grant and the helper logs in again, the plan
 * runs as the mandate once more, and nobody asked the owner. A plan paused here stays paused
 * across such an extension, until the owner takes it over.
 *
 * The state is `triggers.paused_at`, never the status value: `paused` is only a word for a filter
 * and for display. A mandate is a member of a plan as the gate reads it (`planMandate`,
 * `planMembers`): one member per side, the trigger's and its workflow's. Only a member whose end
 * is proven pauses: it carries a grant id, `mandate_ends` holds its row, and that row is not live.
 * A member without either is unproven; the gate refuses it as on main and nothing sticks.
 *
 * The whole effect is behind {@link planPauseOn}: off, nothing writes `paused_at`, nothing reads
 * it, and the engine behaves as main does.
 */
import type Database from 'better-sqlite3';
import type { NotificationMessage } from './notification-router.js';
import type { NoticeLanguage } from './notice-language.js';
import { isErasedMandateEmail, type RequestPrincipal } from './request-principal.js';
import {
  MANDATE_TAG_PREFIX, creatorCovered, editorCovered, planAuthorshipOf, planAuthorshipOfWorkflow, planMandate, planMembers, principalHasEnded,
} from './request-principal.js';
import { processErrorText } from './error-egress.js';
import { liveIn } from './mandate-ends.js';
import type { NewPlanRefusalKind } from './workflow-stamp.js';

/** A notice for the owner's devices alone: its type says so, so the notification census reads it as addressed. */
export type OwnerNotice = NotificationMessage & { readonly audience: 'owner' };

/**
 * On since the owner can take a plan over from the view (641c-2): a pause without a way out would
 * leave plans standing with no explanation, worse than main. Not an environment switch: the
 * release decides it, not the tenant. Two tests hold the switch to its way out: the takeover route
 * is registered (`src/server/plan-pause-http.test.ts`), and the view shows the button at a paused
 * plan (`packages/web-ui/src/lib/components/triggersview-takeover.svelte.test.ts`).
 */
export const PLAN_PAUSE_DEFAULT = true;
let planPause = PLAN_PAUSE_DEFAULT;

export function planPauseOn(): boolean {
  return planPause;
}

/** Test seam: sets the switch and returns the restore. */
export function setPlanPauseForTests(on: boolean): () => void {
  const before = planPause;
  planPause = on;
  return () => { planPause = before; };
}

/** The SQL function `TriggerStore` registers, so the term in `ACCEPTS_SQL` reads the switch. */
export const PLAN_PAUSE_SQL_FN = 'lynox_plan_pause';

/** What a run that did not start because a mandate its plan depends on has ended reads as. */
export const PLAN_ENDED_RESULT = 'This schedule, or the workflow it runs, was set up or changed by someone whose access has ended, so it does not run.';
/** What a run reads as that was stopped part-way because its plan's access ended. */
export const ACCESS_ENDED_RESULT = 'Stopped part-way because the access of someone who set up or changed this plan ended.';
/** The same, for a plan the stop paused. */
export const ACCESS_ENDED_PAUSED_RESULT = `${ACCESS_ENDED_RESULT} The plan is paused until the owner takes it over.`;

/** What a mandate did to a plan; one member can have done more than one. */
export type PauseRole = 'created' | 'edited' | 'workflow-created' | 'workflow-edited';

/** One ended member of a paused plan, as `paused_for` stores it. */
export interface PausedFor {
  readonly mandateId: string;
  readonly email: string;
  readonly reason: 'expired' | 'revoked';
  /** `mandate_ends.ends_at` of the row that proved the end, unix seconds. */
  readonly endsAt: number;
  readonly roles: readonly PauseRole[];
  /** Whether the plan's latest question was closed because a mandate ended. */
  readonly closedPrompt: boolean;
  /** Set by the advance warning before an end. */
  readonly warned?: boolean | undefined;
  /**
   * When this entry was written (unix seconds, the `nowS` of the pause that added it; a later pause
   * of the same mandate keeps it). Its roles are the marks as they stood then, so a takeover after
   * it (`covered_at`) covers them (`plan-takeover.ts`). Missing on an entry written before the field.
   */
  readonly recordedAt?: number | undefined;
}

/** A `mandate_ends` row. */
export interface EndRow {
  readonly ends_at: number;
  readonly revoked_at: number | null;
}

export type EndOf = (mandateId: string) => EndRow | undefined;

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/**
 * Whether this member's end is proven at `nowS`: it names a grant, the grant has a row, and the
 * row is not live — the negation of `MandateEnds.isLive` for a member that has a row.
 */
export function provenEnd(member: RequestPrincipal, endOf: EndOf, nowS: number): EndRow | undefined {
  if (member.kind !== 'mandate' || member.mandateId === undefined) return undefined;
  const row = endOf(member.mandateId);
  if (row === undefined) return undefined;
  return row.revoked_at !== null || nowS >= row.ends_at ? row : undefined;
}

/**
 * The members of a plan whose end is proven. One function for every place that decides a pause —
 * the gate, a run stopped part-way, both sweeps and the login listener — so they cannot disagree.
 */
export function planEndedMembers(members: readonly RequestPrincipal[], endOf: EndOf, nowS: number): Array<{ member: Extract<RequestPrincipal, { kind: 'mandate' }>; row: EndRow }> {
  const out: Array<{ member: Extract<RequestPrincipal, { kind: 'mandate' }>; row: EndRow }> = [];
  for (const m of members) {
    if (m.kind !== 'mandate') continue;
    const row = provenEnd(m, endOf, nowS);
    if (row !== undefined && !out.some((o) => o.member.mandateId === m.mandateId)) out.push({ member: m, row });
  }
  return out;
}

/** The columns of a trigger the pause reads. */
export interface PausePlanRow {
  readonly id: string;
  readonly effect: string;
  readonly status: string;
  readonly confirmed_at: string | null;
  readonly created_by: string | null;
  readonly edited_by: string | null;
  readonly created_mandate_id: string | null;
  readonly created_at: string | null;
  readonly mandate_editor: string | null;
  readonly mandate_editor_id: string | null;
  readonly mandate_edited_at: string | null;
  readonly target_workflow_id: string | null;
  readonly paused_at: number | null;
  readonly covered_created_by: string | null;
  readonly covered_created_id: string | null;
  readonly covered_created_at: string | null;
  readonly covered_edited_by: string | null;
  readonly covered_edited_id: string | null;
  readonly covered_edited_at: string | null;
}

/** The covered marks of a side (`plan-takeover.ts`), read with its authorship. */
export const COVER_COLS = 'covered_created_by, covered_created_id, covered_created_at, covered_edited_by, covered_edited_id, covered_edited_at';

export const PAUSE_PLAN_COLS = `id, effect, status, confirmed_at, created_by, edited_by, created_mandate_id, created_at,
  mandate_editor, mandate_editor_id, mandate_edited_at, target_workflow_id, paused_at, ${COVER_COLS}`;

/** A workflow's authorship columns, read by its exact id. */
export interface WorkflowAuthorRow {
  created_by: string | null;
  created_mandate_id: string | null;
  created_at: string | null;
  mandate_editor: string | null;
  mandate_editor_id: string | null;
  mandate_edited_at: string | null;
  covered_created_by: string | null;
  covered_created_id: string | null;
  covered_created_at: string | null;
  covered_edited_by: string | null;
  covered_edited_id: string | null;
  covered_edited_at: string | null;
}

/** A workflow's authorship by its exact id: never the prefix match of `getPipeline`. Throws when it cannot be read. */
export function workflowAuthorOf(db: Database.Database, id: string): WorkflowAuthorRow | undefined {
  return db.prepare(
    `SELECT created_by, created_mandate_id, created_at, mandate_editor, mandate_editor_id, mandate_edited_at, ${COVER_COLS} FROM workflows WHERE id = ?`,
  ).get(id) as WorkflowAuthorRow | undefined;
}

/**
 * Whether consent lets the plan through: the same two terms as `ACCEPTS_SQL`, so an unstamped
 * `run_workflow` the owner set up on a workflow a mandate wrote falls under the pause, and an
 * unstamped proposal of a mandate does not (it does not run anyway).
 */
export function consentLetsThrough(row: Pick<PausePlanRow, 'effect' | 'confirmed_at' | 'created_by' | 'edited_by'>): boolean {
  const unstamped = (row.confirmed_at ?? '') === '';
  if (row.effect === 'run_agent' && unstamped) return false;
  return !(unstamped && (row.edited_by ?? row.created_by ?? '').startsWith(MANDATE_TAG_PREFIX));
}

/**
 * The roles a member has on one side of the plan, from that side's columns. A mark the owner took
 * over (its covered copy, `creatorCovered`/`editorCovered`) is the owner's now and gives no role.
 */
function rolesOn(a: WorkflowAuthorRow, member: Extract<RequestPrincipal, { kind: 'mandate' }>, side: 'trigger' | 'workflow'): PauseRole[] {
  const tag = `${MANDATE_TAG_PREFIX}${member.email}`;
  const cover = planAuthorshipOf(a);
  const roles: PauseRole[] = [];
  if (a.created_by === tag && a.created_mandate_id === (member.mandateId ?? null) && !creatorCovered(cover)) roles.push(side === 'trigger' ? 'created' : 'workflow-created');
  if (a.mandate_editor === tag && a.mandate_editor_id === (member.mandateId ?? null) && !editorCovered(cover)) roles.push(side === 'trigger' ? 'edited' : 'workflow-edited');
  return roles;
}

/** A plan's members, read synchronously from its row and its workflow's row by exact id. */
export interface PlanMembership {
  readonly members: readonly RequestPrincipal[];
  readonly roles: (member: Extract<RequestPrincipal, { kind: 'mandate' }>) => PauseRole[];
}

/**
 * Who the plan's members are, as the gate reads them (`planOfTrigger`): the trigger's mandate,
 * and for `run_workflow` the workflow's, read by its exact id — `target_workflow_id` is normalised
 * to the exact id on write, so this is the row `getPipeline` finds. Throws when the workflow's row
 * cannot be read; a missing row (the link was cleared) has no member.
 */
export function rowPlanMembers(row: PausePlanRow, workflowOf: (id: string) => WorkflowAuthorRow | undefined): PlanMembership {
  const trigger = planMandate(row);
  const wf = row.effect === 'run_workflow' && row.target_workflow_id ? workflowOf(row.target_workflow_id) : undefined;
  const workflow = wf === undefined ? undefined : planMandate(wf);
  const { members } = planMembers(trigger, workflow);
  return {
    members,
    roles: (m) => [...rolesOn(row, m, 'trigger'), ...(wf === undefined ? [] : rolesOn(wf, m, 'workflow'))],
  };
}

/** `paused_for` as stored; a value that is not a list of entries reads as none, with `broken`. */
export function pausedForOf(raw: string | null | undefined): { entries: PausedFor[]; broken: boolean } {
  if (raw === null || raw === undefined || raw === '') return { entries: [], broken: false };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return { entries: [], broken: true };
    const entries: PausedFor[] = [];
    for (const e of parsed as unknown[]) {
      if (e === null || typeof e !== 'object') return { entries: [], broken: true };
      const r = e as Record<string, unknown>;
      if (typeof r['mandateId'] !== 'string' || typeof r['email'] !== 'string' || typeof r['endsAt'] !== 'number'
        || (r['reason'] !== 'expired' && r['reason'] !== 'revoked') || !Array.isArray(r['roles'])) {
        return { entries: [], broken: true };
      }
      entries.push(r as unknown as PausedFor);
    }
    return { entries, broken: false };
  } catch {
    return { entries: [], broken: true };
  }
}

/**
 * The entries for the proven ended members of a plan. `warned` is read per member and end from
 * {@link deliveredWarning}: every pause writes its entries here, so no way of pausing can leave it out.
 */
export function pausedForEntries(
  membership: PlanMembership,
  ended: ReturnType<typeof planEndedMembers>,
  closedPrompt: boolean,
  warned: (mandateId: string, endsAt: number) => boolean,
): PausedFor[] {
  return ended.map(({ member, row }) => ({
    mandateId: member.mandateId!,
    email: member.email,
    reason: row.revoked_at !== null ? 'revoked' as const : 'expired' as const,
    endsAt: row.ends_at,
    roles: membership.roles(member),
    closedPrompt,
    warned: warned(member.mandateId!, row.ends_at),
  }));
}

/**
 * Whether an advance warning naming this plan, mandate and end was delivered: accepted by at least
 * one of the owner's channels before that end, which says nothing of whether the owner saw it. A
 * warning claimed but not delivered, one delivered only once the end had passed, or one for an
 * earlier end that was since extended, is not one.
 */
export function deliveredWarning(db: Database.Database, triggerId: string): (mandateId: string, endsAt: number) => boolean {
  const stmt = db.prepare('SELECT 1 FROM plan_advance_warnings WHERE trigger_id = ? AND mandate_id = ? AND ends_at = ? AND delivered_at IS NOT NULL AND delivered_at < ends_at');
  return (mandateId, endsAt) => stmt.get(triggerId, mandateId, endsAt) !== undefined;
}

/**
 * Pauses the plan and records who ended, in one inner transaction: `paused_at` only if it is not
 * set yet (the first pause keeps its time and its due run), with `paused_db_at` beside it in the
 * database's clock, the one the mandate marks are written in (`plan-takeover.ts` compares the two), `pause_noticed_at` cleared with it so
 * a second pause of the same plan is told again, and `paused_for` merged by mandate id, so a second
 * ended member is added rather than skipped. A `paused_for` that cannot be read is replaced and
 * said on stderr: the pause holds either way. Writes nothing that pushes; the worker tick tells the
 * owner. Throws on a failed write, having written nothing; the caller decides per plan.
 *
 * Returns whether the plan was not paused before this call.
 */
export function writePause(db: Database.Database, id: string, entries: readonly PausedFor[], nowS: number = nowSeconds()): boolean {
  return db.transaction((): boolean => {
    const fresh = db.prepare(
      "UPDATE triggers SET paused_at = ?, paused_db_at = unixepoch('now'), paused_due_at = next_run_at, pause_noticed_at = NULL WHERE id = ? AND paused_at IS NULL",
    ).run(nowS, id).changes > 0;
    const stored = db.prepare('SELECT paused_for FROM triggers WHERE id = ?').get(id) as { paused_for: string | null } | undefined;
    if (stored === undefined) return false;
    const { entries: before, broken } = pausedForOf(stored.paused_for);
    if (broken) process.stderr.write(`[lynox] plan ${id}: the record of who ended could not be read and is written again\n`);
    const merged = [...before];
    for (const e of entries) if (!merged.some((m) => m.mandateId === e.mandateId)) merged.push({ ...e, recordedAt: nowS });
    if (broken || merged.length !== before.length) {
      db.prepare('UPDATE triggers SET paused_for = ? WHERE id = ?').run(JSON.stringify(merged), id);
    }
    return fresh;
  })();
}

/**
 * What the model reads for a paused plan (`task_list`, `triggerDetailLine`). Not "recreate": a new
 * plan on the same workflow pauses again for as long as the ended mandate is that workflow's member.
 * The takeover is the owner's, at the plan in the view (`plan-takeover.ts`); no tool reaches it.
 */
export const PAUSED_MODEL_TEXT = "paused until the owner takes it over (the helper's access ended or was not renewed in time)";

/**
 * What a completed plan that keeps its pause adds about its workflow, when the case is not known
 * (its workflow could not be read): the condition, for the reader to check at the workflow's card.
 * A new plan on the same workflow pauses again while the ended mandate is that workflow's member
 * (see `PAUSED_MODEL_TEXT` above), so the way names the workflow's takeover first. It is the
 * owner's (an owner-only route, no tool reaches it), so the sentence says who does it (U-275).
 */
export const PAUSED_DONE_WORKFLOW_FIRST = 'If it runs a workflow that the person whose access ended created or last changed, the owner first takes over that workflow, under "Workflows" with "Take over workflow".';

/** The same when the case is known: its workflow runs as someone whose access has ended (U-275 N6). */
export const PAUSED_DONE_ITS_WORKFLOW_FIRST = 'Its workflow was created or last changed by someone whose access has ended: the owner first takes over that workflow, under "Workflows" with "Take over workflow".';

/**
 * Whether a completed plan that keeps its pause runs a workflow that a new plan could not run on
 * until the owner takes that workflow over (U-275 N6). The question is the one a run and the
 * workflow's takeover ask now, not the plan's frozen pause: the workflow's mark a run reads
 * (`planMandate`, a mark the owner took over is skipped) has ended (`principalHasEnded`), whoever
 * it is and whenever it ended. A completed plan's `paused_for` is never swept again, so it can name
 * a member renewed since, and miss one who ended after.
 * - `workflow`: that mark has ended. Named by the workflow's id and name, for the view.
 * - `none`: no such mark (not a workflow plan, taken over, the owner's, or a live member's).
 * - `unknown`: its marks or the store of access ends could not be read (also no marks while the
 *   link stands; a deleted workflow clears the link, `ON DELETE SET NULL`); the reader is given
 *   the condition.
 */
export type PausedDoneWorkflow =
  | { readonly kind: 'workflow'; readonly workflowId: string; readonly name: string | null }
  | { readonly kind: 'none' }
  | { readonly kind: 'unknown' }
  // Read only for a person with access, whose new plan on it would be refused (`scheduleRefusal`):
  // its mark is another live person's, or its marks cannot be read (U-489), or it was written in a
  // chat they may not read (`chat_unreadable`, named by no name: its name is that chat's words).
  | { readonly kind: 'foreign' | 'unreadable' | 'chat_unreadable'; readonly workflowId: string; readonly name: string | null }
  // A new plan on it would be refused for what the workflow is (`newPlanRefusalKind`), for whoever
  // reads: not saved in the library, asks for more than an answer, or waits for the owner's review
  // of its steps (where the reader's create path refuses that). `owner`: the reader is the owner.
  | { readonly kind: NewPlanRefusalKind; readonly workflowId: string; readonly name: string | null; readonly owner: boolean };

/** The reads `pausedDoneWorkflow` needs: the workflow as `RunHistory` answers it, and `MandateEnds.isLive`. */
export interface PausedDoneWorkflowReader {
  getWorkflowExact(id: string): { readonly name?: string | undefined } | undefined;
  getWorkflowAuthorship(id: string): Parameters<typeof planAuthorshipOfWorkflow>[0] | undefined;
  isLive(mandateId: string): boolean;
  /**
   * For a reader who is a person with access: why a new plan of theirs on this workflow would be
   * refused (`foreignWorkflowScheduleRefusalKind`, the rule `task_create` and the routes refuse by),
   * or null; `chat_unreadable` where it was written in a chat they may not read, as `task_create`
   * and `POST /api/tasks` refuse it (`workflowHiddenFromReader`). Absent for the owner, who may plan
   * on any workflow.
   */
  scheduleRefusal?: ((workflowId: string) => 'foreign' | 'unreadable' | 'chat_unreadable' | null) | undefined;
  /**
   * Why a new plan on this workflow would be refused for what it is (`newPlanRefusalKind`, the rule
   * `task_create` and `POST /api/tasks` refuse by), as this reader's create path asks it, or null.
   */
  newPlanRefusal?: ((workflowId: string) => NewPlanRefusalKind | null) | undefined;
  /** Whether the reader is the owner: the way a refusal names differs for the owner. */
  owner?: boolean | undefined;
}

/** The reader from the engine's stores; null when either is missing, so the case reads `unknown`. */
export function pausedDoneReaderOf(
  history: Pick<PausedDoneWorkflowReader, 'getWorkflowExact' | 'getWorkflowAuthorship'> | null | undefined,
  ends: { isLive(mandateId: string): boolean } | null | undefined,
  scheduleRefusal?: PausedDoneWorkflowReader['scheduleRefusal'],
  newPlanRefusal?: PausedDoneWorkflowReader['newPlanRefusal'],
  owner?: boolean,
): PausedDoneWorkflowReader | null {
  if (!history || !ends) return null;
  return {
    getWorkflowExact: (id) => history.getWorkflowExact(id),
    getWorkflowAuthorship: (id) => history.getWorkflowAuthorship(id),
    isLive: liveIn(ends),
    scheduleRefusal,
    newPlanRefusal,
    owner,
  };
}

export function pausedDoneWorkflow(
  t: { readonly effect?: string | null | undefined; readonly pipeline_id?: string | null | undefined },
  reader: PausedDoneWorkflowReader | null | undefined,
): PausedDoneWorkflow {
  if (t.effect !== 'run_workflow' || typeof t.pipeline_id !== 'string' || t.pipeline_id === '') return { kind: 'none' };
  if (!reader) return { kind: 'unknown' };
  const id = t.pipeline_id;
  // A definition that cannot be read, or has no name, is named "its workflow".
  const nameOf = (): string | null => {
    try {
      const w = reader.getWorkflowExact(id)?.name;
      return typeof w === 'string' && w !== '' ? w : null;
    } catch {
      return null;
    }
  };
  // Why a new plan of a person with access on it would be refused, asked once.
  let asked: 'foreign' | 'unreadable' | 'chat_unreadable' | null | undefined;
  const scheduleRefusal = (): 'foreign' | 'unreadable' | 'chat_unreadable' | null => {
    if (asked === undefined) {
      try {
        asked = reader.scheduleRefusal?.(id) ?? null;
      } catch {
        asked = 'unreadable';
      }
    }
    return asked;
  };
  // A workflow written in a chat they may not read stays refused to them whatever its marks say, a
  // takeover by the owner included, so that case comes before the marks are read.
  if (scheduleRefusal() === 'chat_unreadable') return { kind: 'chat_unreadable', workflowId: id, name: null };
  // For a person with access, a case where a new plan of theirs would be refused comes before
  // "create a new one" (U-489). An ended mark keeps its own case: the owner takes the workflow
  // over first, and after that the person may plan on it.
  const refusedOr = (other: PausedDoneWorkflow): PausedDoneWorkflow => {
    const kind = scheduleRefusal();
    if (kind !== null && kind !== 'chat_unreadable') return { kind, workflowId: id, name: nameOf() };
    // Then what the workflow is: a new plan on it would be refused for that, whoever sets it up (U-522).
    // A definition that cannot be read leaves the case as it was: the create path decides then.
    let refusal: NewPlanRefusalKind | null;
    try {
      refusal = reader.newPlanRefusal?.(id) ?? null;
    } catch {
      refusal = null;
    }
    return refusal === null ? other : { kind: refusal, workflowId: id, name: nameOf(), owner: reader.owner === true };
  };
  // The marks decide; the definition only names the workflow, so it is read after the decision.
  // Marks that are not there (no row, or no store to read them from) are not known.
  let member: RequestPrincipal | undefined;
  try {
    const authorship = reader.getWorkflowAuthorship(id);
    if (authorship === undefined) return refusedOr({ kind: 'unknown' });
    member = planMandate(planAuthorshipOfWorkflow(authorship))?.principal;
  } catch {
    return refusedOr({ kind: 'unknown' });
  }
  // A store of access ends that cannot be read leaves the case unknown, for her too: a mark that has
  // ended would need the owner's takeover first, not a new plan the owner sets up.
  let ended: boolean;
  try {
    ended = member !== undefined && principalHasEnded(member, (m) => reader.isLive(m));
  } catch {
    return { kind: 'unknown' };
  }
  if (!ended) return refusedOr({ kind: 'none' });
  return { kind: 'workflow', workflowId: id, name: nameOf() };
}

/** The end of the sentence for a person with access whose new plan on the workflow would be refused (U-489). */
const PAUSED_DONE_FOREIGN_WAY = 'Its workflow was set up or last changed by another person with delegated access, so a new plan on it cannot be scheduled for this user; if it should run again, tell them to ask the owner to set up a new plan, or offer to write a new workflow of their own for this task.';
const PAUSED_DONE_CHAT_UNREADABLE_WAY = 'Its workflow comes from a chat that is not shared with this user, so only the owner may schedule a new plan on it; if it should run again, tell them to ask the owner, or offer to write a new workflow of their own for this task.';
const PAUSED_DONE_UNREADABLE_WAY = 'lynox could not read who set up its workflow, so only the owner may schedule a new plan on it; if it should run again, tell them to ask the owner, or offer to write a new workflow of their own for this task.';

/** The API's refusal for those cases: the person reads it themselves (U-489 N). */
export const PAUSED_DONE_FOREIGN_API = 'completed and paused because an access ended; it cannot be taken over or run again. Its workflow was set up or last changed by another person with access, so you cannot create a new plan on it; to run it again, ask the owner to create one, or have lynox write a workflow of your own for this task in chat.';
export const PAUSED_DONE_CHAT_UNREADABLE_API = 'completed and paused because an access ended; it cannot be taken over or run again. Its workflow comes from a chat that is not shared with you, so only the owner may create a new plan on it; to run it again, ask them to, or have lynox write a workflow of your own for this task in chat.';
export const PAUSED_DONE_UNREADABLE_API = 'completed and paused because an access ended; it cannot be taken over or run again. lynox cannot read who set up its workflow, so only the owner may create a new plan on it; to run it again, ask them to, or have lynox write a workflow of your own for this task in chat.';

/**
 * The ends of the sentence where a new plan on the workflow would be refused for what it is (U-522):
 * for the model, which tells the user; the owner's way and a person with access's differ where the
 * owner acts on the workflow itself.
 */
const PAUSED_DONE_NOT_SAVED_WAY = 'Its workflow is not saved in the workflow library, so no new plan can be created on it; if it should run again, offer to save it to the library, then to set up a new plan.';
const PAUSED_DONE_ASKS_MORE_WAY = 'Its workflow may ask for more than an answer from the owner while it runs, which only works in chat, so no plan can run it on a schedule; if it should run again, offer to start it in chat when the user needs it, or to change it so a plan can run it and then set up a new plan.';
const PAUSED_DONE_ASKS_MORE_HELPER_WAY = 'Its workflow may ask for more than an answer from the owner while it runs, which only works in chat, so no plan can run it on a schedule; if it should run again, offer to start it in chat when the user needs it, or tell them to ask the owner to have lynox change it so a plan can run it; after that they can create a new plan.';
const PAUSED_DONE_AWAITS_STAMP_WAY = 'Its workflow is waiting for the owner to review its steps, so no new plan can be created on it yet; if it should run again, ask the user to review and confirm them under Automation → Workflows with "Review steps", then offer to set up a new plan.';
// The chat refuses this to a person with access too; the page does not, and creates the plan (U-522 c).
const PAUSED_DONE_AWAITS_STAMP_HELPER_WAY = 'Its workflow is waiting for the owner to review its steps, so no new plan can be created on it in chat yet; if it should run again, tell them to ask the owner to review and confirm its steps; the page under Triggers still lets them create the plan.';

/** The API's refusal for those cases: the person reads it themselves (U-522). */
const PAUSED_DONE_API = 'completed and paused because an access ended; it cannot be taken over or run again.';
export const PAUSED_DONE_NOT_SAVED_API = `${PAUSED_DONE_API} Its workflow is not saved in the workflow library, so no new plan can be created on it; to run it again, ask lynox in chat to save it to the library, then create a new plan.`;
export const PAUSED_DONE_ASKS_MORE_API = `${PAUSED_DONE_API} Its workflow may ask for more than an answer from you while it runs. That only works in chat, so no plan can run it on a schedule; to run it again, start it in chat when you need it, or have lynox change it in chat so a plan can run it, then create a new plan.`;
export const PAUSED_DONE_ASKS_MORE_HELPER_API = `${PAUSED_DONE_API} Its workflow may ask for more than an answer from the owner while it runs. That only works in chat, so no plan can run it on a schedule; to run it again, start it in chat when you need it, or ask the owner to have lynox change it so a plan can run it; after that you can create a new plan.`;
export const PAUSED_DONE_AWAITS_STAMP_API = `${PAUSED_DONE_API} Its workflow is waiting for you to review its steps, so no new plan can be created on it yet; to run it again, review and confirm them under Automation → Workflows with "Review steps", then create a new plan.`;

/** That end for a refused case, or null when a new plan is the way (U-489, U-522). */
export function pausedDoneRefusedWay(c: PausedDoneWorkflow): string | null {
  switch (c.kind) {
    case 'foreign': return PAUSED_DONE_FOREIGN_WAY;
    case 'unreadable': return PAUSED_DONE_UNREADABLE_WAY;
    case 'chat_unreadable': return PAUSED_DONE_CHAT_UNREADABLE_WAY;
    case 'not_saved': return PAUSED_DONE_NOT_SAVED_WAY;
    case 'asks_more': return c.owner ? PAUSED_DONE_ASKS_MORE_WAY : PAUSED_DONE_ASKS_MORE_HELPER_WAY;
    case 'awaits_stamp': return c.owner ? PAUSED_DONE_AWAITS_STAMP_WAY : PAUSED_DONE_AWAITS_STAMP_HELPER_WAY;
    default: return null;
  }
}

/**
 * The API's whole refusal for a case where a new plan would be refused, or null where a new plan is
 * the way. The page reads the case at the plan, so only the owner reads a workflow that waits for
 * its review there (U-522 c).
 */
export function pausedDoneRefusedApi(c: PausedDoneWorkflow): string | null {
  switch (c.kind) {
    case 'foreign': return PAUSED_DONE_FOREIGN_API;
    case 'unreadable': return PAUSED_DONE_UNREADABLE_API;
    case 'chat_unreadable': return PAUSED_DONE_CHAT_UNREADABLE_API;
    case 'not_saved': return PAUSED_DONE_NOT_SAVED_API;
    case 'asks_more': return c.owner ? PAUSED_DONE_ASKS_MORE_API : PAUSED_DONE_ASKS_MORE_HELPER_API;
    case 'awaits_stamp': return PAUSED_DONE_AWAITS_STAMP_API;
    default: return null;
  }
}

/** What this case adds to a sentence for the model or an API reader, never with the workflow's name. */
export function pausedDoneWorkflowText(c: PausedDoneWorkflow): string {
  return c.kind === 'workflow' ? ` ${PAUSED_DONE_ITS_WORKFLOW_FIRST}` : c.kind === 'unknown' ? ` ${PAUSED_DONE_WORKFLOW_FIRST}` : '';
}

/**
 * The same for a completed plan that keeps its pause. Nothing takes it over (`planOf` answers
 * `nothing_to_take_over`) and nothing reopens it, so it does not send anyone to a takeover of the
 * plan; a new plan is the way to run it again, which the model offers rather than sets up unasked,
 * after the workflow's takeover where it needs one (U-275).
 */
export function pausedDoneModelText(c: PausedDoneWorkflow): string {
  const way = pausedDoneRefusedWay(c);
  if (way !== null) return `completed, and paused because the helper's access ended. It cannot be taken over or run again. ${way}`;
  return `completed, and paused because the helper's access ended. It cannot be taken over or run again; if it should run again, offer to set up a new plan.${pausedDoneWorkflowText(c)}`;
}

/** `task_update`'s refusal at a completed plan that keeps its pause (U-275). */
export function pausedDoneUpdateRefusal(c: PausedDoneWorkflow): string {
  const way = pausedDoneRefusedWay(c);
  if (way !== null) return `Error: this plan is completed, and paused because the helper's access ended. It cannot be changed, taken over or run again. ${way}`;
  return `Error: this plan is completed, and paused because the helper's access ended. It cannot be changed, taken over or run again; if it should run again, offer to set up a new plan.${pausedDoneWorkflowText(c)}`;
}

/** What the model reads for this paused plan: its own sentence once it is completed. */
export function pausedModelText(
  t: { readonly status?: string | undefined; readonly effect?: string | null | undefined; readonly pipeline_id?: string | null | undefined },
  reader?: PausedDoneWorkflowReader | null,
): string {
  return t.status === 'completed' ? pausedDoneModelText(pausedDoneWorkflow(t, reader)) : PAUSED_MODEL_TEXT;
}

/** Whether a plan is paused now: the switch is on and the row says so. */
export function isPaused(t: { readonly paused_at?: number | null | undefined }): boolean {
  return planPauseOn() && t.paused_at !== undefined && t.paused_at !== null;
}

/** `paused_at` read fresh from engine.db, not from a record read earlier. */
export function pausedAtNow(db: Database.Database, id: string): number | null {
  const r = db.prepare('SELECT paused_at FROM triggers WHERE id = ?').get(id) as { paused_at: number | null } | undefined;
  return r?.paused_at ?? null;
}

/** What a pause sweep did, for the caller's log and the tests. */
export interface PauseSweepResult {
  readonly paused: string[];
  readonly skipped: string[];
}

export interface PauseSweepDeps {
  readonly db: Database.Database;
  readonly endOf: EndOf;
  /** Whether the plan's latest question was closed because a mandate ended (`closedPrompt`). */
  readonly closedPromptOf?: ((triggerId: string) => boolean) | undefined;
  readonly nowS?: number | undefined;
  /** Only plans with this mandate as a member (the login listener). */
  readonly onlyMandate?: string | undefined;
  /**
   * The address of `onlyMandate`, as the login names it: what a plan paused for it in the login
   * without proof of membership (its workflow could not be read) is paused for.
   */
  readonly onlyMandateEmail?: string | undefined;
  /**
   * Ends the open question of a paused plan (`PromptStore.expirePendingForTrigger`), called for
   * every paused plan after the pauses are written — the pause holds when it fails, and the next
   * sweep tries again for as long as the plan is paused. Not inside the login's transaction.
   */
  readonly closeQuestion?: ((triggerId: string) => void) | undefined;
}

/**
 * Pauses every plan with a proven ended member — all of them, not only the due ones: the boot
 * sweep, the five-minute sweep, a revoke, and (with {@link PauseSweepDeps.onlyMandate}) the login
 * that extends an ended grant. Each plan is its own inner transaction under its own `try`: in a
 * sweep, a plan that cannot be read or written is said on stderr with its id and tried again on the
 * next sweep, and the others go on. A workflow whose authorship cannot be read counts as not ended
 * there; the gate refuses its run as a failure, as on main (a one-shot without a retry left ends
 * `failed`).
 *
 * In the login (`onlyMandate`) there is no next sweep: once the extension commits the end is no
 * longer proven, and the plan would run as the helper again. So there a plan that cannot be
 * written throws, and the login fails with it, as when its transaction fails; the next login tries
 * again. A plan whose workflow cannot be read is paused there for the mandate of the login,
 * whether or not it is a member: fail-closed, lifted only by the owner's takeover.
 */
export function pauseEndedPlans(deps: PauseSweepDeps): PauseSweepResult {
  const paused: string[] = [];
  const skipped: string[] = [];
  if (!planPauseOn()) return { paused, skipped };
  const nowS = deps.nowS ?? nowSeconds();
  const db = deps.db;
  // A superset, only a prefilter: a mark without a grant id is unproven and drops out below.
  const candidates = db.prepare(
    `SELECT ${PAUSE_PLAN_COLS} FROM triggers
     WHERE status != 'completed'
       AND (created_mandate_id IS NOT NULL OR mandate_editor_id IS NOT NULL
            OR target_workflow_id IN (SELECT id FROM workflows WHERE created_mandate_id IS NOT NULL OR mandate_editor_id IS NOT NULL))`,
  ).all() as PausePlanRow[];
  for (const row of candidates) {
    if (!consentLetsThrough(row)) continue;
    let membership: PlanMembership;
    try {
      membership = rowPlanMembers(row, (id) => workflowAuthorOf(db, id));
    } catch (err: unknown) {
      if (deps.onlyMandate === undefined) {
        // A sweep tries again on its next run.
        skipped.push(row.id);
        process.stderr.write(`[lynox] plan ${row.id}: who set up its workflow could not be read, not paused: ${processErrorText(err)}\n`);
        continue;
      }
      // The login has no next sweep, and refusing it for one row would lock every helper out. The
      // gate refusing the run holds only while the read keeps failing: once it reads again, the
      // plan would run as this mandate, its end no longer proven, and no sweep pauses it. So the
      // plan is paused for the mandate of the login, a member or not (it may be another mandate's
      // workflow: a pause the owner then takes over without need). Its roles are what the
      // schedule's own marks give; without the login's address it cannot be paused, so the login
      // is refused instead.
      if (deps.onlyMandateEmail === undefined) throw new Error(`plan ${row.id}: who set up its workflow could not be read, and the login names no address to pause it for: ${processErrorText(err)}`);
      const own = rowPlanMembers(row, () => undefined);
      const login: Extract<RequestPrincipal, { kind: 'mandate' }> = { kind: 'mandate', email: deps.onlyMandateEmail, mandateId: deps.onlyMandate };
      membership = own.members.some((m) => m.kind === 'mandate' && m.mandateId === deps.onlyMandate) ? own : { members: [...own.members, login], roles: own.roles };
      process.stderr.write(`[lynox] plan ${row.id}: who set up its workflow could not be read, paused for the mandate of this login: ${processErrorText(err)}\n`);
    }
    const members = deps.onlyMandate === undefined
      ? membership.members
      : membership.members.filter((m) => m.kind === 'mandate' && m.mandateId === deps.onlyMandate);
    const ended = planEndedMembers(members, deps.endOf, nowS);
    if (ended.length === 0) continue;
    try {
      writePause(db, row.id, pausedForEntries(membership, ended, deps.closedPromptOf?.(row.id) ?? false, deliveredWarning(db, row.id)), nowS);
      paused.push(row.id);
    } catch (err: unknown) {
      if (deps.onlyMandate !== undefined) throw new Error(`plan ${row.id}: pausing it failed, the login is refused: ${processErrorText(err)}`);
      skipped.push(row.id);
      process.stderr.write(`[lynox] plan ${row.id}: pausing it failed, tried again on the next sweep: ${processErrorText(err)}\n`);
    }
  }
  if (deps.closeQuestion !== undefined) {
    for (const { id } of db.prepare('SELECT id FROM triggers WHERE paused_at IS NOT NULL').all() as Array<{ id: string }>) {
      try {
        deps.closeQuestion(id);
      } catch (err: unknown) {
        process.stderr.write(`[lynox] plan ${id}: closing its question failed, tried again on the next sweep: ${processErrorText(err)}\n`);
      }
    }
  }
  return { paused, skipped };
}

/**
 * Pauses one plan if a member's end is proven, as {@link pauseEndedPlans} would: for the gate and
 * for a run stopped part-way. `undefined` when no end is proven — the caller then goes on as main
 * does — or when the row is gone or completed; `true` once the pause is written. Throws when the
 * workflow's authorship or the write fails.
 */
export function pausePlanNow(db: Database.Database, id: string, endOf: EndOf, closedPrompt: boolean, nowS: number = nowSeconds()): boolean | undefined {
  const row = db.prepare(`SELECT ${PAUSE_PLAN_COLS} FROM triggers WHERE id = ?`).get(id) as PausePlanRow | undefined;
  if (row === undefined || row.status === 'completed' || !consentLetsThrough(row)) return undefined;
  const membership = rowPlanMembers(row, (wid) => workflowAuthorOf(db, wid));
  const ended = planEndedMembers(membership.members, endOf, nowS);
  if (ended.length === 0) return undefined;
  writePause(db, id, pausedForEntries(membership, ended, closedPrompt, deliveredWarning(db, id)), nowS);
  return true;
}

/** A paused plan the owner has not been told about yet. */
interface PendingNotice {
  id: string;
  title: string;
  paused_for: string | null;
}

/**
 * The owner's notices of paused plans, claimed before they are sent — the order of the consent
 * reminder (`worker-loop.ts`, `markConsentReminded`): read the pending rows, claim each with
 * `pause_noticed_at IS NULL`, and only the claimed ones are grouped and sent. Two processes on one
 * file send one notice; a process that dies between the claim and the send loses it. Called only
 * while a channel is registered, so with none a notice waits instead of being used up.
 *
 * One notice per plan, not per member: a member that ends after the plan was told about is added
 * to `paused_for` and not told again. If that plan was the member's only one, there is no notice
 * about it.
 */
export function claimPauseNotices(db: Database.Database, nowS: number = nowSeconds(), lang: NoticeLanguage = 'en'): OwnerNotice[] {
  if (!planPauseOn()) return [];
  const pending = db.prepare(
    "SELECT id, title, paused_for FROM triggers WHERE paused_at IS NOT NULL AND pause_noticed_at IS NULL AND status != 'completed'",
  ).all() as PendingNotice[];
  const claim = db.prepare('UPDATE triggers SET pause_noticed_at = ? WHERE id = ? AND pause_noticed_at IS NULL');
  // By mandate, end and reason: entries of one mandate with two ends (an end, an extension, a later
  // end) are two notices, each with its own date, and an expiry is not told in a revocation's
  // wording, which has no sentence about advance notice.
  const byEnd = new Map<string, { entry: PausedFor; plans: number; unwarned: number }>();
  for (const p of pending) {
    if (claim.run(nowS, p.id).changes === 0) continue;
    for (const entry of pausedForOf(p.paused_for).entries) {
      const key = `${entry.mandateId}\u0000${String(entry.endsAt)}\u0000${entry.reason}`;
      const unwarned = entry.warned === true ? 0 : 1;
      const seen = byEnd.get(key);
      if (seen === undefined) byEnd.set(key, { entry, plans: 1, unwarned });
      else { seen.plans += 1; seen.unwarned += unwarned; }
    }
  }
  return [...byEnd.values()].map(({ entry, plans, unwarned }) => pauseNotice(entry, plans, unwarned === 0 ? 'all' : unwarned === plans ? 'none' : 'some', lang));
}

/**
 * Whether {@link claimPauseNotices} tells the owner of webhook event `eventId`, which this plan's pause
 * ended. It does when its notice was claimed after the event ended (`updated_at`, the event's last
 * write; the notice reads as the pause, and a pause told after the event ended covers it), whatever
 * became of the plan since: the notice went out. It does when the notice is still to be claimed and
 * will be: the switch is on, the plan is still paused and not completed (a new pause clears the
 * claim, so a claim never spans two pauses). A notice claimed before the event ended does not: the
 * drain then tells the event itself. `pause_noticed_at` holds whole seconds, so a notice claimed in
 * the second the event ended counts as after it, as in a tick that ends the event and a next tick in
 * the same second that claims the notice.
 */
export function pauseNoticeCovers(db: Database.Database, triggerId: string, eventId: string): boolean {
  return db.prepare(
    `SELECT 1 FROM triggers t JOIN inbound_events e ON e.trigger_id = t.id
     WHERE t.id = ? AND e.id = ?
       AND ((? = 1 AND t.pause_noticed_at IS NULL AND t.paused_at IS NOT NULL AND t.status != 'completed')
         OR t.pause_noticed_at >= CAST(strftime('%s', e.updated_at) AS INTEGER))`,
  ).get(triggerId, eventId, planPauseOn() ? 1 : 0) !== undefined;
}

/** `YYYY-MM-DD` of a unix-seconds instant, in UTC. */
function dateOf(s: number): string {
  return new Date(s * 1000).toISOString().slice(0, 10);
}

/** The same UTC day as {@link dateOf}, written the way the notice's language writes a date. */
function dateIn(s: number, lang: NoticeLanguage): string {
  const iso = dateOf(s);
  return lang === 'de' ? `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}` : iso;
}

/**
 * The owner's notice for one ended mandate (the approved wording, verbatim), in the language of the
 * engine's notices (`noticeLanguage`). "Had access until", not "ended": a grant extended before its
 * old end, by someone who has not signed in since, pauses too. "In which they created or changed
 * something" counts a plan through its workflow as well.
 *
 * German puts the name in the title: with it in the body, both clauses and the date do not fit in
 * {@link PAUSE_NOTICE_BODY_MAX} for an ordinary address. The date there is the end the owner set,
 * named as such ("Eingetragenes Ende"): in the present tense it would read as today's end after an
 * extension (legal, 2026-11-01).
 */
export function pauseNotice(entry: PausedFor, count: number, warned: 'all' | 'some' | 'none', lang: NoticeLanguage = 'en'): OwnerNotice {
  if (lang === 'de') return pauseNoticeDe(entry, count, warned);
  // An expiry says when no advance warning was delivered for its plans, so the notice never reads
  // as if one had come (legal, POS-069 Nachtrag 5). A revocation never has one, so it is not said there.
  const noAdvance = warned === 'all' ? '' : warned === 'some' ? ' Not all had advance notice.' : ' There was no advance notice.';
  const body = (name: string): string => entry.reason === 'revoked'
    ? (count === 1
      ? `${name}'s access was revoked. A plan in which they created or changed something is paused. It runs again only once you take it over.`
      : `${name}'s access was revoked. ${String(count)} plans in which they created or changed something are paused. The plans run again only once you take them over.`)
    : (count === 1
      ? `${name} had access until ${dateOf(entry.endsAt)}. A plan in which they created or changed something is paused. It runs again only once you take it over, even if the access has since been extended.${noAdvance}`
      : `${name} had access until ${dateOf(entry.endsAt)}. ${String(count)} plans in which they created or changed something are paused. The plans run again only once you take them over, even if the access has since been extended.${noAdvance}`);
  return {
    title: count === 1 ? '⏸ A plan is paused' : `⏸ ${String(count)} plans are paused`,
    body: fitName(noticeName(entry.email, 'en'), body),
    priority: 'high',
    // The owner's devices only: the notice names a helper and how their access ended, which no
    // other helper is told (the list keeps `paused_who` to the owner too).
    audience: 'owner',
    // A tap opens the paused plans (`sw.js`), where the notice stands in full, name and all.
    data: Object.freeze({ pausedPlans: '1' }),
  };
}

/**
 * The longest body a push carries: `web-push-channel.ts` cuts there, as `REMINDER_BODY_MAX` says.
 * A cut would take the sentence that says an extension does not end the pause, so the name gives
 * way instead, with "…", and no sentence is cut.
 */
export const PAUSE_NOTICE_BODY_MAX = 240;

/** The longest title a push carries: `web-push-channel.ts` cuts there too. */
export const PAUSE_NOTICE_TITLE_MAX = 64;

/**
 * The name a notice gives a member: the address, or, for a person an erasure took the address of,
 * a description in the place of a name. Never the pseudonym.
 */
function noticeName(email: string, lang: NoticeLanguage): string {
  if (!isErasedMandateEmail(email)) return email;
  return lang === 'de' ? 'einer gelöschten Person' : 'A deleted person';
}

function fitName(name: string, body: (name: string) => string, max: number = PAUSE_NOTICE_BODY_MAX): string {
  const full = body(name);
  if (full.length <= max) return full;
  const keep = Math.max(1, name.length - (full.length - max) - 1);
  return body(`${name.slice(0, keep)}…`);
}

const ownerOnly = { priority: 'high', audience: 'owner' } as const;

function pauseNoticeDe(entry: PausedFor, count: number, warned: 'all' | 'some' | 'none'): OwnerNotice {
  const noAdvance = warned === 'all' ? '' : warned === 'some' ? ' Nicht alle hatten eine Vorwarnung.' : ' Eine Vorwarnung gab es nicht.';
  const n = String(count);
  const body = entry.reason === 'revoked'
    ? (count === 1
      ? 'Der Zugang wurde widerrufen. Ein Plan, in dem über diesen Zugang etwas angelegt oder geändert wurde, ist pausiert. Er läuft erst wieder, wenn du ihn übernimmst.'
      : `Der Zugang wurde widerrufen. ${n} Pläne, in denen über diesen Zugang etwas angelegt oder geändert wurde, sind pausiert. Sie laufen erst wieder, wenn du sie übernimmst.`)
    : (count === 1
      ? `Eingetragenes Ende: ${dateIn(entry.endsAt, 'de')}. Ein Plan, in dem die Person etwas angelegt oder geändert hat, ist pausiert. Er läuft erst nach deiner Übernahme wieder, auch wenn der Zugang verlängert wurde.${noAdvance}`
      : `Eingetragenes Ende: ${dateIn(entry.endsAt, 'de')}. ${n} Pläne, in denen die Person etwas angelegt oder geändert hat, sind pausiert. Sie laufen erst nach deiner Übernahme wieder, auch wenn der Zugang verlängert wurde.${noAdvance}`);
  return {
    title: fitName(noticeName(entry.email, 'de'), (name) => (isErasedMandateEmail(entry.email)
      ? (count === 1 ? '⏸ Plan pausiert: Zugang einer gelöschten Person beendet' : `⏸ ${n} Pläne pausiert: Zugang einer gelöschten Person beendet`)
      : (count === 1 ? `⏸ Plan pausiert: Zugang von ${name}` : `⏸ ${n} Pläne pausiert: Zugang von ${name}`)), PAUSE_NOTICE_TITLE_MAX),
    body,
    ...ownerOnly,
    data: Object.freeze({ pausedPlans: '1' }),
  };
}

/** How long before a mandate's known end the owner is warned: once it is less than this away. */
export const ADVANCE_WARNING_S = 24 * 60 * 60;

/** One plan, mandate and end an advance warning names. */
export interface WarningKey {
  readonly triggerId: string;
  readonly mandateId: string;
  readonly endsAt: number;
}

/** An advance warning to send, and the rows to mark delivered once a channel accepted it. */
export interface AdvanceWarning {
  readonly message: OwnerNotice;
  readonly keys: readonly WarningKey[];
}

/** The columns of a plan a warning reads to decide whether the end would pause it. */
interface WarnPlanState {
  readonly paused_at: number | null;
  readonly status: string;
  readonly enabled: number;
  readonly source: string;
  readonly next_run_at: string | null;
}

/** Plans whose workflow could not be read, said once per process, not on every tick. */
const unreadableSaid = new Set<string>();

/**
 * Whether this plan would still run at a mandate's end, so that the end would pause it: not
 * paused already, not disabled, completed or stopped, and not a one-off whose run comes before the
 * end (it is done by then). A failed scheduled plan keeps running (`task-manager.ts`,
 * `recordTaskRun`), a failed one-off does not.
 */
function wouldRunAt(row: WarnPlanState, endsAt: number): boolean {
  if (row.enabled !== 1 || row.paused_at !== null || row.status === 'completed' || row.status === 'stopped') return false;
  if (row.source !== 'manual') return true;
  if (row.status === 'failed') return false;
  if (row.next_run_at === null) return true;
  const next = Date.parse(row.next_run_at);
  return Number.isNaN(next) || next / 1000 >= endsAt;
}

/**
 * The owner's advance warnings: for every mandate whose recorded end is less than
 * {@link ADVANCE_WARNING_S} away and not revoked, one warning per mandate and end naming the plans
 * that end would pause and that no warning named yet. Claimed before they are sent, like
 * {@link claimPauseNotices}, and called only while a channel is registered.
 *
 * The keys already claimed are read first, outside any transaction, so a tick with nothing new
 * writes nothing. What is new is claimed in one immediate transaction that reads each plan and end
 * again: two processes on one file claim each plan once, and neither warns of a plan another
 * paused, or of an end a login moved, in between. A plan that joins after a warning gets its own
 * warning; one named before is not named again. A plan whose workflow cannot be read is skipped and
 * tried again on the next tick.
 */
export function claimAdvanceWarnings(db: Database.Database, nowS: number = nowSeconds(), lang: NoticeLanguage = 'en'): AdvanceWarning[] {
  if (!planPauseOn()) return [];
  const ending = db.prepare(
    'SELECT mandate_id, ends_at FROM mandate_ends WHERE revoked_at IS NULL AND ends_at > ? AND ends_at - ? <= ?',
  ).all(nowS, ADVANCE_WARNING_S, nowS) as Array<{ mandate_id: string; ends_at: number }>;
  if (ending.length === 0) return [];
  const endOf = new Map(ending.map((e) => [e.mandate_id, e.ends_at]));
  const keyOf = (k: WarningKey): string => `${k.triggerId}\u0000${k.mandateId}\u0000${String(k.endsAt)}`;
  const claimed = new Set((db.prepare('SELECT trigger_id, mandate_id, ends_at FROM plan_advance_warnings WHERE ends_at > ?')
    .all(nowS) as Array<{ trigger_id: string; mandate_id: string; ends_at: number }>)
    .map((r) => keyOf({ triggerId: r.trigger_id, mandateId: r.mandate_id, endsAt: r.ends_at })));
  const candidates = db.prepare(
    `SELECT ${PAUSE_PLAN_COLS}, source, enabled, next_run_at FROM triggers
     WHERE paused_at IS NULL AND status NOT IN ('completed', 'stopped') AND enabled = 1
       AND (created_mandate_id IS NOT NULL OR mandate_editor_id IS NOT NULL
            OR target_workflow_id IN (SELECT id FROM workflows WHERE created_mandate_id IS NOT NULL OR mandate_editor_id IS NOT NULL))`,
  ).all() as Array<PausePlanRow & WarnPlanState>;
  const wanted: Array<WarningKey & { email: string }> = [];
  const seen = new Set<string>();
  for (const row of candidates) {
    if (!consentLetsThrough(row)) continue;
    let members: readonly RequestPrincipal[];
    try {
      members = rowPlanMembers(row, (id) => workflowAuthorOf(db, id)).members;
    } catch (err: unknown) {
      if (!unreadableSaid.has(row.id)) {
        unreadableSaid.add(row.id);
        process.stderr.write(`[lynox] plan ${row.id}: who set up its workflow could not be read, no advance warning for it yet: ${processErrorText(err)}\n`);
      }
      continue;
    }
    for (const m of members) {
      // A person a person erasure took the address of is warned of to no one: the erasure ran
      // only once their access had ended, and a grant revived after it pauses their plans.
      if (m.kind !== 'mandate' || m.mandateId === undefined || isErasedMandateEmail(m.email)) continue;
      const endsAt = endOf.get(m.mandateId);
      if (endsAt === undefined || !wouldRunAt(row, endsAt)) continue;
      const key = { triggerId: row.id, mandateId: m.mandateId, endsAt };
      if (claimed.has(keyOf(key)) || seen.has(keyOf(key))) continue;
      seen.add(keyOf(key));
      wanted.push({ ...key, email: m.email });
    }
  }
  if (wanted.length === 0) return [];

  const planNow = db.prepare('SELECT paused_at, status, enabled, source, next_run_at FROM triggers WHERE id = ?');
  const endNow = db.prepare('SELECT ends_at, revoked_at FROM mandate_ends WHERE mandate_id = ?');
  const earlier = db.prepare('SELECT 1 FROM plan_advance_warnings WHERE mandate_id = ? AND ends_at = ? AND delivered_at IS NOT NULL LIMIT 1');
  const insert = db.prepare('INSERT OR IGNORE INTO plan_advance_warnings (trigger_id, mandate_id, ends_at, claimed_at) VALUES (?, ?, ?, ?)');
  const groups = new Map<string, { email: string; endsAt: number; keys: WarningKey[]; more: boolean }>();
  db.transaction((): void => {
    for (const w of wanted) {
      const plan = planNow.get(w.triggerId) as WarnPlanState | undefined;
      const end = endNow.get(w.mandateId) as EndRow | undefined;
      if (plan === undefined || end === undefined || end.revoked_at !== null || end.ends_at !== w.endsAt) continue;
      if (!wouldRunAt(plan, w.endsAt)) continue;
      const group = `${w.mandateId}\u0000${String(w.endsAt)}`;
      // Read before this group's first claim: whether an earlier warning of this end was delivered.
      // One that was claimed but not delivered is not one, so this message does not say "more".
      const more = groups.get(group)?.more ?? earlier.get(w.mandateId, w.endsAt) !== undefined;
      if (insert.run(w.triggerId, w.mandateId, w.endsAt, nowS).changes === 0) continue;
      const g = groups.get(group);
      if (g === undefined) groups.set(group, { email: w.email, endsAt: w.endsAt, keys: [{ triggerId: w.triggerId, mandateId: w.mandateId, endsAt: w.endsAt }], more });
      else g.keys.push({ triggerId: w.triggerId, mandateId: w.mandateId, endsAt: w.endsAt });
    }
  }).immediate();
  return [...groups.values()].map((g) => ({ message: advanceWarning(g.email, g.endsAt, g.keys.length, g.more, lang), keys: g.keys }));
}

/** Marks the rows of a warning delivered, once a channel of the owner accepted it. */
export function markWarningsDelivered(db: Database.Database, keys: readonly WarningKey[], nowS: number = nowSeconds()): void {
  const mark = db.prepare('UPDATE plan_advance_warnings SET delivered_at = ? WHERE trigger_id = ? AND mandate_id = ? AND ends_at = ? AND delivered_at IS NULL');
  db.transaction((): void => {
    for (const k of keys) mark.run(nowS, k.triggerId, k.mandateId, k.endsAt);
  })();
}

/**
 * The owner's advance warning for one mandate and end (ux U-065), in the language of the engine's
 * notices. `more`: an earlier warning of this end, delivered, named other plans, and this one
 * names one that joined since. It promises no lead time: it goes out once the end is less than a day away, if a
 * channel is registered then (legal, POS-069 Nachtrag 8). German puts the name in the title, as the
 * pause notice does.
 */
export function advanceWarning(email: string, endsAt: number, count: number, more: boolean, lang: NoticeLanguage = 'en'): OwnerNotice {
  if (lang === 'de') {
    const n = String(count);
    const plans = count === 1 ? (more ? 'pausiert noch ein Plan, in dem' : 'pausiert ein Plan, in dem') : `pausieren ${n} Pläne, in denen`;
    const after = count === 1 ? 'Pausiert er, kannst du ihn übernehmen.' : 'Pausieren sie, kannst du sie übernehmen.';
    return {
      title: fitName(noticeName(email, 'de'), (name) => (count === 1 ? `Plan pausiert bald: Zugang von ${name}` : `${n} Pläne pausieren bald: Zugang von ${name}`), PAUSE_NOTICE_TITLE_MAX),
      body: `Zugang bis ${dateIn(endsAt, 'de')}. Dann ${plans} die Person etwas angelegt oder geändert hat, auch wenn du den Zugang verlängert hast, es sei denn, die Person meldet sich vorher einmal an. ${after}`,
      ...ownerOnly,
    };
  }
  const plans = count === 1 ? (more ? 'one more plan' : 'a plan') : `${String(count)} plans`;
  const them = count === 1 ? 'it' : 'them';
  const body = (name: string): string =>
    `${name} has access until ${dateOf(endsAt)}. Then ${plans} in which they created or changed something will pause, even if you extended the access, unless they sign in once before then. Once paused, you can take ${them} over.`;
  return {
    title: count === 1 ? 'A plan will pause soon' : 'Plans will pause soon',
    body: fitName(noticeName(email, 'en'), body),
    priority: 'high',
    // The owner's devices only, like the pause notice: it names a helper and when their access ends.
    audience: 'owner',
  };
}
