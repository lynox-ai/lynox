import { createHash } from 'node:crypto';
import { domainToUnicode } from 'node:url';
import { liveIn } from './mandate-ends.js';
import type { ApiProfile, ApiStore } from './api-store.js';
import { isMandateConnection } from './api-store.js';
import type { MandateEnds } from './mandate-ends.js';
import { isPaused } from './plan-pause.js';
import type { StampEntry } from './plan-run-context.js';
import { bindingOf, connectionShown, connectionWaits, memberConnectionReader } from './profile-secret-view.js';
import { isOwnerPrincipal, planAuthorshipOf, planAuthorshipOfWorkflow, planMandate, planMembers, principalHasEnded, principalTag, type PlanMandate, type RequestPrincipal } from './request-principal.js';
import type { RunHistory } from './run-history.js';
import type { InlinePipelineStep, PipelineMode, PlannedPipeline, TriggerRecord } from '../types/index.js';
import { isSchedulableWorkflow } from '../orchestrator/human-in-the-loop.js';
import { targetsInText } from './owner-known-targets.js';
import { storedUntrustedCause } from './untrusted-signals.js';
import { workflowStepHosts } from './workflow-stamp.js';

/**
 * The connections the owner's stamp of a plan lets that plan's runs use: the ones the mandate the
 * plan acts for made with its own login, as they are when the owner stamps. Stored with the stamp
 * (`triggers.stamp_connections`), and held to it when a run reads it back ({@link stampFromRow}):
 * the list counts only while the trigger carries the very stamp it was written with and, for a
 * workflow schedule, while the workflow carries the confirmation it had then. Whichever write
 * moves either of those — one that exists today or one added later — leaves the list behind.
 */

/** What the stamp column holds. `wf`: the workflow's `confirmedAt` at the stamp, null for a
 *  schedule that runs no workflow. */
interface StoredStamp {
  readonly at: string;
  readonly wf: string | null;
  readonly entries: readonly StampEntry[];
}

/**
 * The mandate's own connections a stamp for `planOf` lists: every profile whose connection that
 * mandate made under the access it has now, while that access lasts, with the grant it was
 * connected under. One without a grant id cannot be told from its successor, so it is not listed.
 */
export function stampEntriesFor(
  planOf: PlanMandate['principal'],
  apiStore: Pick<ApiStore, 'knownProfiles'>,
  ends: Pick<MandateEnds, 'isLive'> | null,
): StampEntry[] {
  // A mandate whose access has ended lists nothing: its plans do not run, and a preview that
  // named its connections would show the owner a list that cannot be used.
  if (principalHasEnded(planOf, liveIn(ends))) return [];
  const entries: StampEntry[] = [];
  for (const p of apiStore.knownProfiles()) {
    const grant = p.oauth_grant?.grant_id;
    if (!isMandateConnection(p) || grant === undefined || !memberConnectionReader(p, planOf, 'read', ends)) continue;
    entries.push({ profile: p.id, grant, binding: bindingOf(p) });
  }
  return entries.sort((a, b) => (a.profile < b.profile ? -1 : a.profile > b.profile ? 1 : 0));
}

/** The profiles behind `entries`, in their order, for what the owner is shown. */
export function stampProfiles(entries: readonly StampEntry[], apiStore: Pick<ApiStore, 'knownProfiles'>): ApiProfile[] {
  const byId = new Map(apiStore.knownProfiles().map((p) => [p.id, p] as const));
  return entries.map((e) => byId.get(e.profile)).filter((p): p is ApiProfile => p !== undefined);
}

/**
 * The schedule a stamp is held to, field by field: which trigger, what it does and for whom, and
 * the workflow confirmation the list goes with. The preview hands the owner exactly this, and
 * {@link stampExpect} digests exactly this, so nothing is stamped that the owner was not shown.
 */
export interface StampSubject {
  readonly id: string;
  readonly effect: string | null;
  /** Which executor a `run_agent` takes: `watch` runs on a page, not on the text. */
  readonly source: string | null;
  readonly title: string;
  readonly description: string | null;
  readonly schedule_cron: string | null;
  readonly watch: string | null;
  readonly pipeline_id: string | null;
  readonly pipeline_params: string | null;
  readonly model_tier: string | null;
  readonly created_mandate_id: string | null;
  readonly mandate_editor_id: string | null;
  readonly wf: string | null;
}

/** The fields of {@link StampSubject} in the order the digest reads them. */
const SUBJECT_ORDER = [
  'id', 'effect', 'source', 'title', 'description', 'schedule_cron', 'watch', 'pipeline_id', 'pipeline_params',
  'model_tier', 'created_mandate_id', 'mandate_editor_id', 'wf',
] as const satisfies readonly (keyof StampSubject)[];

export function stampSubject(trigger: TriggerRecord, wf: string | null): StampSubject {
  return {
    id: trigger.id, effect: trigger.effect ?? null, source: trigger.source ?? null, title: trigger.title, description: trigger.description ?? null,
    schedule_cron: trigger.schedule_cron ?? null, watch: watchWithoutBaseline(trigger.watch_config),
    pipeline_id: trigger.pipeline_id ?? null, pipeline_params: trigger.pipeline_params ?? null,
    model_tier: trigger.model_tier ?? null, created_mandate_id: trigger.created_mandate_id ?? null,
    mandate_editor_id: trigger.mandate_editor_id ?? null, wf,
  };
}

/**
 * One host an agent's schedule names in its title or description, as the owner's preview shows it.
 * `afterTaint`: the plan was set up or changed in a chat that had read outside content, so the host
 * may come from that content rather than from a person. Marked for the whole plan, not per host.
 */
export interface StampHost {
  readonly host: string;
  readonly afterTaint: boolean;
}

/**
 * The hosts the owner's stamp of this schedule would let its runs read from without asking: every
 * host its title and description name, sorted. Only an agent's run of its text (not a watch, which
 * reads one page, and not a workflow or any other effect): none for anything else.
 */
export function stampHostsFor(trigger: Pick<TriggerRecord, 'effect' | 'source' | 'title' | 'description' | 'created_untrusted'>): StampHost[] {
  const effect = trigger.effect ?? 'run_agent';
  if (effect !== 'run_agent' || trigger.source === 'watch') return [];
  const afterTaint = storedUntrustedCause(trigger.created_untrusted) !== 'none';
  return [...targetsInText(`${trigger.title}\n${trigger.description ?? ''}`).host]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((host) => ({ host, afterTaint }));
}

/**
 * What the owner's confirm sends back to say "this, as I was shown it": a digest of the list
 * together with the schedule it is stamped onto ({@link stampSubject}). A change to any of them
 * between the preview and the confirm makes the confirm refuse, so a list is never stamped onto
 * an instruction the owner did not see next to it. By content, not by a change time: those are
 * kept to the second.
 */
export function stampExpect(trigger: TriggerRecord, wf: string | null, entries: readonly StampEntry[], asks?: string | null): string {
  const subject = stampSubject(trigger, wf);
  // Whom the stamp says the questions reach (`planAsks`) is chosen by change times the subject does
  // not hold: held here, a change of that person between preview and confirm refuses the confirm.
  // The hosts the stamp lets the runs read from, with their mark: a mark that moves between the
  // preview and the confirm (a later edit after outside content) refuses the confirm, as a host does.
  const hosts = ['hosts-v1', stampHostsFor(trigger).map((h) => [h.host, h.afterTaint])];
  const read = asks === undefined ? [SUBJECT_ORDER.map((k) => subject[k]), entries, hosts] : [SUBJECT_ORDER.map((k) => subject[k]), entries, asks, hosts];
  return createHash('sha256').update(JSON.stringify(read)).digest('hex');
}

/**
 * The `expect` a workflow's stamp preview sends: the digest of what its runs do
 * (`RunHistory.workflowStampDigest`), and, when someone besides the owner may answer its questions
 * on a schedule, a tag of the line that says so ({@link workflowAsks}, as the preview shows it). A
 * change of either between the preview and the confirm refuses the confirm; each is told apart
 * ({@link workflowStampExpected}), so the view can say which one moved. When the steps name hosts
 * ({@link workflowStampHostsShown}), a tag of that list with its mark too: the stamp lists them.
 */
export function workflowStampExpect(digest: string, asks: { count: number; name: string | null } | null, hosts: readonly WorkflowStampHost[] = []): string {
  const withAsks = asks === null ? digest : `${digest}.${asksTag(asks)}`;
  const tag = workflowHostsTag(hosts);
  return tag === null ? withAsks : `${withAsks}~${tag}`;
}

/** {@link workflowStampExpect} read back: the steps' digest, the tag of who answers or null, and
 *  the tag of the hosts or null. */
export function workflowStampExpected(expect: string): { steps: string; asks: string | null; hosts: string | null } {
  const h = /^(.+)~([0-9a-f]{64})$/.exec(expect);
  const rest = h === null ? expect : h[1]!;
  const hosts = h === null ? null : h[2]!;
  const m = /^(.+)\.([0-9a-f]{64})$/.exec(rest);
  return m === null ? { steps: rest, asks: null, hosts } : { steps: m[1]!, asks: m[2]!, hosts };
}

/**
 * One host a workflow's steps name, as its stamp preview shows it. `host` is the exact token a read
 * is compared by (ASCII, as `normalizeHostName` gives it); `unicode` is the same name in its
 * Unicode form when that differs, so a name that only looks like another is seen as what it is.
 * `afterTaint`: the workflow was written in a chat that had read outside content, so its hosts may
 * come from that content. Marked for the whole workflow, as a schedule's hosts are ({@link StampHost}).
 */
export interface WorkflowStampHost {
  readonly host: string;
  readonly unicode?: string;
  readonly afterTaint: boolean;
}

/** The hosts the owner's stamp of `planned` would let its runs read from without asking
 *  (`workflowStepHosts`), with their mark. `readsForeign`: its text may have come from outside
 *  content (`RunHistory.workflowReadsForeign`), which counts a row saved before the mark existed,
 *  whose origin nothing records. */
export function workflowStampHostsShown(planned: Pick<PlannedPipeline, 'steps'>, readsForeign: boolean): WorkflowStampHost[] {
  const afterTaint = readsForeign;
  return workflowStepHosts(planned).map((host) => {
    const unicode = domainToUnicode(host);
    return unicode !== '' && unicode !== host ? { host, unicode, afterTaint } : { host, afterTaint };
  });
}

/** The tag of the hosts in {@link workflowStampExpect}, or null when the steps name none. */
export function workflowHostsTag(hosts: readonly WorkflowStampHost[]): string | null {
  if (hosts.length === 0) return null;
  return createHash('sha256').update(JSON.stringify(['workflow-hosts-v1', hosts.map((h) => [h.host, h.afterTaint])])).digest('hex');
}

/** The tag of who answers in {@link workflowStampExpect}, or null when that is no one. */
export function workflowAsksTag(asks: { count: number; name: string | null } | null): string | null {
  return asks === null ? null : asksTag(asks);
}

function asksTag(asks: { count: number; name: string | null }): string {
  return createHash('sha256').update(JSON.stringify(['workflow-asks-v1', asks.count, asks.name])).digest('hex');
}

/** A watch's config without its baseline (`last_hash`, `last_summary`), which every run of the
 *  watch moves: what the watch looks at, not what it last saw. Unreadable config is taken as it
 *  stands. */
function watchWithoutBaseline(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return raw;
    const { last_hash: _baseline, last_summary: _seen, ...rest } = parsed as Record<string, unknown>;
    return JSON.stringify(rest);
  } catch {
    return raw;
  }
}

/**
 * Effects whose run can use a connection: an agent run and a workflow run. A backup, a notice or a
 * bulk effect never reads one, so a stamp of theirs lists none and the owner is shown none.
 */
export function stampUsesConnections(effect: string): boolean {
  return effect === 'run_agent' || effect === 'run_workflow';
}

/** The column value for a stamp written at `at`. */
export function encodeStamp(at: string, wf: string | null, entries: readonly StampEntry[]): string {
  return JSON.stringify({ at, wf, entries } satisfies StoredStamp);
}

/** Why a run that carries a stamp's connection list does not run the workflow it read last. */
export const STAMPED_WORKFLOW_MOVED =
  'Not run: the workflow was confirmed again after this run checked its connections against the owner\'s stamp. A later start reads the confirmation the workflow has then.';

/**
 * The run reads its workflow twice: once for the plan (`planOfTrigger`, whose confirmation
 * `stampFromRow` holds the connection list to) and once more where it executes the steps. A
 * confirmation between the two would run the newer steps under the list of the older one, so
 * the copy the runner executes must carry the confirmation the list was checked against. The
 * same holds for whom the run acts for, read with that plan: a mandate's run without a list
 * passes it too. `stampedWf` is that confirmation; undefined for a run that acts for no mandate.
 */
export function stampedWorkflowRefusal(planned: { readonly confirmedAt?: string | null | undefined }, stampedWf: string | null | undefined): string | null {
  if (stampedWf === undefined) return null;
  return (planned.confirmedAt ?? null) === stampedWf ? null : STAMPED_WORKFLOW_MOVED;
}

/**
 * Whom the run acts for comes from the same read as its confirmation (`planOfTrigger`). A mandate's
 * change between that read and the runner's, confirmed by the owner in between, would run the
 * mandate's steps for whom the earlier read named: the owner, with the owner's tools. So the runner
 * asks, on the copy it executes, whom that copy acts for now, and refuses a copy that acts for
 * another than the dispatch read (`readOf`, undefined for the owner). A workflow whose authorship
 * cannot be read is refused too.
 */
export function authorshipMovedRefusal(
  task: TriggerRecord, planned: { readonly id: string }, runHistory: RunHistory | null, readOf: RequestPrincipal | undefined,
): string | null {
  let a: ReturnType<RunHistory['getWorkflowAuthorship']> | undefined;
  try {
    a = runHistory?.getWorkflowAuthorship(planned.id);
  } catch {
    // Read as unreadable, as `planOfTriggerWith` reads a throw: refused, and nothing runs.
    return STAMPED_WORKFLOW_MOVED;
  }
  if (a === undefined) return STAMPED_WORKFLOW_MOVED;
  const now = planMembers(planMandate(planAuthorshipOf(task)), planMandate(planAuthorshipOfWorkflow(a))).of;
  const tag = (p: RequestPrincipal | undefined): string => (p === undefined ? 'owner' : principalTag(p));
  return tag(now) === tag(readOf) ? null : STAMPED_WORKFLOW_MOVED;
}

/**
 * The list a run may use, read back from the column: null unless the stored value is well formed,
 * was written with the stamp the trigger carries now (`confirmedAt`), and, for a workflow
 * schedule, with the confirmation the workflow carries now (`workflowConfirmedAt`).
 */
export function stampFromRow(raw: string | null, confirmedAt: string | null, workflowConfirmedAt: string | null): readonly StampEntry[] | null {
  if (confirmedAt === null) return null;
  const stored = storedOf(raw);
  if (stored === null || stored.at !== confirmedAt || stored.wf !== workflowConfirmedAt) return null;
  return stored.entries.length > 0 ? stored.entries : null;
}

/** The column read as it was written, whichever stamp it went with; null when it is not well formed. */
function storedOf(raw: string | null): StoredStamp | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const s = parsed as Partial<Record<keyof StoredStamp, unknown>>;
  if (typeof s.at !== 'string' || (s.wf !== null && typeof s.wf !== 'string') || !Array.isArray(s.entries)) return null;
  const entries: StampEntry[] = [];
  for (const e of s.entries as unknown[]) {
    if (e === null || typeof e !== 'object') return null;
    const { profile, grant, binding } = e as Record<string, unknown>;
    if (typeof profile !== 'string' || typeof grant !== 'string' || typeof binding !== 'string') return null;
    entries.push({ profile, grant, binding });
  }
  return { at: s.at, wf: s.wf, entries };
}

/**
 * How one connection of a confirmed plan stands (641 4b (ii-a), B3): `listed` — the stamp lists it
 * and a run may use it; `changed` — the stamp lists it under another grant or destination, or the
 * connection is gone; `waits` — the mandate whose connection it is has no live access; `new` — the
 * mandate connected it since, and the stamp does not list it.
 */
export type StampEntryState = 'listed' | 'changed' | 'waits' | 'new';

/** What the owner's list of a confirmed plan shows: no grant, no binding, no mandate id. */
export interface StampListShown {
  /** The whole list no longer holds: the trigger or its workflow was stamped again since. */
  readonly lapsed: boolean;
  /** The access of the mandate the plan acts for has ended: nothing of it runs, whatever is listed. */
  readonly ended: boolean;
  /**
   * The way out the view names once a member's access ended: `workflow` when a mandate created or
   * changed the plan's workflow (a new plan on it would still run for that mandate, so the workflow
   * needs copying too), `workflow_other` when that mandate is live and another member ended, `plan`
   * when no mandate is on the workflow's side, null when none ended. Set by the route, which reads
   * both sides.
   */
  readonly ended_on?: 'plan' | 'workflow' | 'workflow_other' | null;
  readonly entries: readonly { readonly provider: string | null; readonly account: string | null; readonly state: StampEntryState }[];
}

/**
 * {@link StampListShown} for a confirmed plan acting for `planOf`: the stored list (`raw`) against
 * what a stamp would list now ({@link stampEntriesFor}, the function a stamp writes with), so a
 * listed entry is exactly one a run may use. Null when there is nothing to show: no entry stored
 * and none new.
 */
export function stampListState(
  raw: string | null,
  confirmedAt: string | null,
  workflowConfirmedAt: string | null,
  planOf: PlanMandate['principal'],
  apiStore: Pick<ApiStore, 'knownProfiles'>,
  ends: Pick<MandateEnds, 'isLive'> | null,
): StampListShown | null {
  const stored = storedOf(raw);
  const storedEntries = stored?.entries ?? [];
  const lapsed = storedEntries.length > 0 && stampFromRow(raw, confirmedAt, workflowConfirmedAt) === null;
  const ended = principalHasEnded(planOf, liveIn(ends));
  const now = stampEntriesFor(planOf, apiStore, ends);
  const byId = new Map(apiStore.knownProfiles().map((p) => [p.id, p] as const));
  const shown = (id: string, state: StampEntryState): StampListShown['entries'][number] => {
    const p = byId.get(id);
    return { provider: p ? connectionShown(p).provider : null, account: p?.oauth_grant?.account?.label ?? null, state };
  };
  const entries = storedEntries.map((e) => {
    const p = byId.get(e.profile);
    // An ended mandate makes every connection it made wait (`connectionWaits`); one removed since
    // is said as removed, which the note above the list (`ended`) does not hide.
    if (p !== undefined && connectionWaits(p, ends)) return shown(e.profile, 'waits');
    // A lapsed list gives the run nothing (`stampFromRow` is null), so no entry of it is allowed.
    const listed = !lapsed && now.some((n) => n.profile === e.profile && n.grant === e.grant && n.binding === e.binding);
    return shown(e.profile, listed ? 'listed' : 'changed');
  });
  for (const n of now) {
    if (!storedEntries.some((e) => e.profile === n.profile)) entries.push(shown(n.profile, 'new'));
  }
  return entries.length === 0 ? null : { lapsed, ended, entries };
}

/**
 * How a run finds the workflow a schedule names (`getPipeline`): loaded once, before a reading that
 * must not await between what it compares and what it writes (the stamp confirms). The readings
 * below that take it are synchronous; their async forms load it themselves.
 */
export type PipelineReader = (id: string, runHistory?: RunHistory | null) => PlannedPipeline | undefined;

export async function pipelineReader(): Promise<PipelineReader> {
  return (await import('../tools/builtin/pipeline.js')).getPipeline;
}

/** {@link pipelineReader} for `task` when a reading of it needs one; null when loading it failed. */
async function readerFor(task: TriggerRecord): Promise<PipelineReader | null> {
  if (task.effect !== 'run_workflow' || !task.pipeline_id) return null;
  try {
    return await pipelineReader();
  } catch {
    return null;
  }
}

type PlanOfTrigger = ReturnType<typeof planMembers> & { unreadable: boolean; workflowConfirmedAt: string | null; workflowName: string | null; workflowMember: RequestPrincipal | undefined };

/**
 * The mandates a trigger's plan depends on (`planMembers`): the schedule's, and for
 * `run_workflow` the workflow's, found the way the run will find it (`getPipeline`) and read
 * by its exact id, with that workflow's confirmation. Never throws: a workflow whose authorship
 * cannot be read gives `unreadable`, and the run does not start.
 */
export async function planOfTrigger(task: TriggerRecord, runHistory: RunHistory | null): Promise<PlanOfTrigger> {
  return planOfTriggerWith(await readerFor(task), task, runHistory);
}

/** {@link planOfTrigger} with the reader in hand, without an await; a null reader reads as unreadable. */
export function planOfTriggerWith(read: PipelineReader | null, task: TriggerRecord, runHistory: RunHistory | null): PlanOfTrigger {
  const fromTrigger = planMandate(planAuthorshipOf(task));
  const only = (unreadable: boolean): ReturnType<typeof planMembers> & { unreadable: boolean; workflowConfirmedAt: null; workflowName: null; workflowMember: undefined } => ({ ...planMembers(fromTrigger, undefined), unreadable, workflowConfirmedAt: null, workflowName: null, workflowMember: undefined });
  if (task.effect !== 'run_workflow' || !task.pipeline_id) return only(false);
  if (read === null) return only(true);
  try {
    const planned = runHistory ? read(task.pipeline_id, runHistory) : undefined;
    // No workflow: the run itself reports it missing, and nothing of it runs.
    if (planned === undefined) return only(false);
    const a = runHistory?.getWorkflowAuthorship(planned.id);
    if (a === undefined) return only(true);
    const fromWorkflow = planMandate(planAuthorshipOfWorkflow(a));
    return { ...planMembers(fromTrigger, fromWorkflow), unreadable: false, workflowConfirmedAt: planned.confirmedAt ?? null, workflowName: planned.name, workflowMember: fromWorkflow?.principal };
  } catch {
    return only(true);
  }
}

/**
 * Whom a plan's run acts for once the owner's stamp holds, read the way the run reads it
 * (`planOfTrigger`, then the run's access gate): the mandate, or none. None for the owner's plan,
 * for a plan whose authorship cannot be read, for a bulk effect (its run carries its own planner),
 * for a plan one of whose members has ended or names no grant: that run does not start. None for a
 * paused plan either: it stays paused when the person's grant is extended, until the owner takes it
 * over, and from then on it runs as the owner (`plan-pause.ts`).
 */
export async function planActsFor(
  task: TriggerRecord,
  runHistory: RunHistory | null,
  isLive: (mandateId: string) => boolean,
): Promise<RequestPrincipal | undefined> {
  return planActsForWith(await readerFor(task), task, runHistory, isLive);
}

function planActsForWith(
  read: PipelineReader | null,
  task: TriggerRecord,
  runHistory: RunHistory | null,
  isLive: (mandateId: string) => boolean,
): RequestPrincipal | undefined {
  if (task.effect.startsWith('bulk_') || isPaused(task)) return undefined;
  const plan = planOfTriggerWith(read, task, runHistory);
  if (plan.unreadable || plan.of === undefined) return undefined;
  if (plan.members.some((m) => principalHasEnded(m, isLive))) return undefined;
  return plan.of;
}

/**
 * Who besides the owner may answer a plan's questions once it is stamped: whom its run acts for
 * ({@link planActsFor}), where that run can ask. An agent run asks through `ask_user` under that
 * principal; a watch has no tools. A workflow run asks only for an interactive workflow a schedule
 * may run (the run's own rule), found the way the run finds it (`getPipeline`), and never from a
 * webhook, which refuses an asking workflow outright.
 */
export async function planAsks(
  task: TriggerRecord,
  runHistory: RunHistory | null,
  isLive: (mandateId: string) => boolean,
): Promise<RequestPrincipal | undefined> {
  return planAsksWith(await pipelineReader(), task, runHistory, isLive);
}

/** {@link planAsks} with the reader in hand, without an await: for a confirm that writes what it read. */
export function planAsksWith(
  read: PipelineReader,
  task: TriggerRecord,
  runHistory: RunHistory | null,
  isLive: (mandateId: string) => boolean,
): RequestPrincipal | undefined {
  if (task.effect === 'run_workflow') {
    if (task.source === 'webhook' || !task.pipeline_id) return undefined;
    // A workflow that cannot be read throws on: the preview fails instead of saying no one else answers.
    const planned = runHistory ? read(task.pipeline_id, runHistory) : undefined;
    if (planned === undefined || !workflowAsksOnSchedule(planned)) return undefined;
  } else if (task.effect !== 'run_agent' || task.source === 'watch') {
    return undefined;
  }
  return planActsForWith(read, task, runHistory, isLive);
}

/** Whether a workflow's questions reach anyone on a schedule: an interactive one a schedule may run. */
export function workflowAsksOnSchedule(planned: { mode?: PipelineMode | undefined; steps: InlinePipelineStep[] }): boolean {
  return planned.mode === 'interactive' && isSchedulableWorkflow(planned);
}

/**
 * Who may be asked a workflow's questions besides the owner when it runs on a schedule, one entry
 * per person: whom each plan of it asks ({@link planAsks}), and whom a plan without a mark of its
 * own would ask, the workflow's mandate. Empty when the workflow's own mandate has ended or names no
 * grant (no plan of it runs), or the workflow has no authorship to read. A read of it that fails
 * throws on, as a workflow that cannot be read does for the plan's stamp: the preview fails instead
 * of saying that only the owner answers, and the run reads the authorship again for itself.
 */
export async function workflowAsks(
  workflowId: string,
  plans: readonly TriggerRecord[],
  runHistory: RunHistory | null,
  isLive: (mandateId: string) => boolean,
): Promise<RequestPrincipal[]> {
  return workflowAsksWith(await pipelineReader(), workflowId, plans, runHistory, isLive);
}

/** {@link workflowAsks} with the reader in hand, without an await: for the workflow's confirm. */
export function workflowAsksWith(
  read: PipelineReader,
  workflowId: string,
  plans: readonly TriggerRecord[],
  runHistory: RunHistory | null,
  isLive: (mandateId: string) => boolean,
): RequestPrincipal[] {
  const a = runHistory?.getWorkflowAuthorship(workflowId);
  if (a === undefined) return [];
  const own = planMandate(planAuthorshipOfWorkflow(a))?.principal;
  if (own !== undefined && principalHasEnded(own, isLive)) return [];
  const asked = new Map<string, RequestPrincipal>();
  if (own !== undefined) asked.set(principalTag(own), own);
  for (const t of plans) {
    if (t.effect !== 'run_workflow' || t.pipeline_id !== workflowId) continue;
    const p = planAsksWith(read, t, runHistory, isLive);
    if (p !== undefined) asked.set(principalTag(p), p);
  }
  return [...asked.values()];
}

export const FOREIGN_WORKFLOW_SCHEDULE_REFUSAL =
  'Not scheduled: this workflow holds steps another person with delegated access set up or last changed, so it cannot be scheduled for you as it is. '
  + 'To schedule this task yourself, describe in chat what it should do and ask lynox to write a new workflow for it instead of copying or changing this one; '
  + 'a newly written workflow is yours. Otherwise ask the owner to schedule this one.';
export const UNREADABLE_WORKFLOW_SCHEDULE_REFUSAL =
  'Not scheduled: lynox could not read who set up this workflow, so only the owner may schedule it. '
  + 'Ask the owner to schedule it, or describe in chat what it should do and ask lynox to write a new workflow for it; a newly written workflow is yours.';
export const UNREADABLE_OWN_WORKFLOW_SCHEDULE_REFUSAL =
  'Not scheduled: lynox could not read this saved workflow, so a task for it cannot run. '
  + 'Describe in chat what the task should do and ask lynox to write a new workflow for it.';
export const MISSING_WORKFLOW_SCHEDULE_REFUSAL =
  'Not scheduled: lynox found no saved workflow with this id. Check the id against the saved workflows, '
  + 'or describe in chat what the task should do and ask lynox to write a new workflow for it.';

/**
 * Why `principal` may not put a schedule on the workflow `workflowId` (its exact id), or null when
 * it may. A schedule on a workflow ties the mandates of both into one plan, which acts for whichever
 * of the two changed last (`planMembers`): a later change to the workflow by the other mandate moves
 * the schedule's runs to that mandate. Refused here is the tie itself. The owner may schedule any
 * workflow; a mandate its own, the owner's, and one it changed last (its change made it its own). A
 * copy saved through `WorkflowStore.upsertCopy` carries its source's mark and is refused like the
 * source; a workflow saved anew (an import, a capture) carries only its saver's. A workflow whose
 * authorship cannot be read is refused to anyone but the owner.
 */
export function foreignWorkflowScheduleRefusal(principal: RequestPrincipal, workflowId: string, runHistory: RunHistory | null | undefined): string | null {
  const kind = foreignWorkflowScheduleRefusalKind(principal, workflowId, runHistory);
  return kind === null ? null : kind === 'foreign' ? FOREIGN_WORKFLOW_SCHEDULE_REFUSAL : UNREADABLE_WORKFLOW_SCHEDULE_REFUSAL;
}

/** Which of the two refusals above applies, for a caller that words it itself (the library card, a status code). */
export type WorkflowScheduleRefusalKind = 'foreign' | 'unreadable';

/** The decision behind `foreignWorkflowScheduleRefusal`, without its text. */
export function foreignWorkflowScheduleRefusalKind(principal: RequestPrincipal, workflowId: string, runHistory: RunHistory | null | undefined): WorkflowScheduleRefusalKind | null {
  if (isOwnerPrincipal(principal)) return null;
  let a: ReturnType<RunHistory['getWorkflowAuthorship']>;
  try {
    a = runHistory?.getWorkflowAuthorship(workflowId);
  } catch {
    a = undefined;
  }
  if (a === undefined) return 'unreadable';
  const mark = planMandate(planAuthorshipOfWorkflow(a));
  if (mark === undefined || principalTag(mark.principal) === principalTag(principal)) return null;
  return 'foreign';
}
