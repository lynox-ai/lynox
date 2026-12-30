import { webhookAwaitsStampReason } from './worker-notices.js';
import type { PlannedPipeline } from '../types/pipeline.js';
import { inferPipelineMode, isSchedulableWorkflow } from '../orchestrator/human-in-the-loop.js';
import { storedForm, type GrantHasher } from './workflow-grant.js';
import { isMandateTag, type PlanAuthorship } from './request-principal.js';
import { targetsInText } from './owner-known-targets.js';
import { normalizeHostName } from './send-target.js';
import { placeholders } from '../orchestrator/placeholders.js';

/**
 * The owner's stamp on a workflow, bound to what it runs.
 * `confirmedAt` alone is a time: it says someone stamped, not what. The stamp beside it carries
 * the digest of the definition as stamped, so a change by any writer (a tool, a backfill, a
 * restored file, a raw edit) makes it stop holding, and the run check does not depend on a list
 * of writers. `at` repeats `confirmedAt`: a writer that moves one without the other breaks the stamp.
 */
export interface WorkflowStamp {
  readonly at: string;
  readonly digest: string;
  readonly binding: 'keyed' | 'unkeyed';
}

/**
 * Fill the defaults a stored definition may lack (rows from before the fields existed). Every
 * reader that judges a definition goes through this, so the digest at stamping and at the run
 * check is taken over the same form. Mutates and returns the input.
 */
export function withWorkflowDefaults(planned: PlannedPipeline): PlannedPipeline {
  planned.template ??= false;
  planned.parameters ??= [];
  planned.on_failure ??= 'stop';
  // A blob without a step list (hand-written, unreadable) is judged as one with none.
  if (planned.mode === undefined) planned.mode = inferPipelineMode(Array.isArray(planned.steps) ? planned.steps : []);
  return planned;
}

/**
 * The digest over what a run of the workflow does: its id, steps (the task text and a captured
 * step's literal call alike), mode, parameters, failure strategy, limits and contract. Name,
 * goal, the `executed` flag and the stamp itself are left out: they change nothing that runs.
 */
export function workflowStampDigest(hasher: GrantHasher, planned: PlannedPipeline): { digest: string; binding: 'keyed' | 'unkeyed' } {
  const copy = structuredClone(planned);
  // A blob without a step list (unreadable or hand-written) is digested as one with none, so
  // the digest never throws; such a workflow has nothing a stamp could hold over anyway.
  if (!Array.isArray(copy.steps)) copy.steps = [];
  const p = withWorkflowDefaults(copy);
  function* parts(): Generator<string> {
    yield 'workflow-stamp-v1';
    yield p.id;
    yield storedForm(p.steps);
    yield p.mode;
    yield storedForm(p.parameters);
    yield p.on_failure ?? 'stop';
    yield storedForm(p.limits);
    yield storedForm(p.capabilityContract);
  }
  return { digest: hasher.keyedHash(parts()), binding: hasher.hashIsKeyed ? 'keyed' : 'unkeyed' };
}

/** The stamp a definition carries, or null when it has none or it does not parse. */
export function stampOf(planned: PlannedPipeline): WorkflowStamp | null {
  const s = (planned as { stamp?: unknown }).stamp;
  if (s === null || typeof s !== 'object') return null;
  const { at, digest, binding } = s as Record<string, unknown>;
  if (typeof at !== 'string' || typeof digest !== 'string' || (binding !== 'keyed' && binding !== 'unkeyed')) return null;
  return { at, digest, binding };
}

/**
 * Whether the owner's stamp on this definition holds: a stamp is there, names the same time as
 * `confirmedAt`, was taken with this engine's hash, and its digest is the one of the definition
 * as it stands. Without a hasher nothing holds. A stamp without a digest does not hold either:
 * the boot pass gave every stamp from before the digest one, once (`stampExistingWorkflows`).
 */
export function workflowStampHolds(hasher: GrantHasher | null, planned: PlannedPipeline): boolean {
  if (hasher === null || typeof planned.confirmedAt !== 'string' || planned.confirmedAt === '') return false;
  const s = stampOf(planned);
  if (s === null || s.at !== planned.confirmedAt) return false;
  const now = workflowStampDigest(hasher, planned);
  return s.binding === now.binding && s.digest === now.digest;
}

/**
 * Where a workflow stands for an unattended run:
 * - `holds`: the owner's stamp holds, it runs.
 * - `awaits_owner_stamp`: a mandate set up or changed it (taken over or not) and the owner has not
 *   stamped its steps, or a stamp is there that does not hold (the steps changed after it). It waits for the owner to look at its
 *   steps and stamp them; nothing switches its schedule off.
 * - `unconfirmed`: the owner's own workflow, never stamped. The run check's older branch.
 */
export type WorkflowStampState = 'holds' | 'awaits_owner_stamp' | 'unconfirmed';

/**
 * Whether a mandate ever set up or changed the workflow, taken over or not. A takeover covers the
 * marks of a plan so it runs as the owner's, but the owner never saw the steps in it
 * (`plan-takeover.ts` shows the workflow by name): such steps still need the owner's own stamp act.
 */
export function mandateTouched(a: PlanAuthorship): boolean {
  return isMandateTag(a.created_by) || isMandateTag(a.mandate_editor);
}

export function workflowStampState(hasher: GrantHasher | null, planned: PlannedPipeline, authorship: PlanAuthorship | undefined): WorkflowStampState {
  if (workflowStampHolds(hasher, planned)) return 'holds';
  if (authorship !== undefined && mandateTouched(authorship)) return 'awaits_owner_stamp';
  return planned.confirmedAt ? 'awaits_owner_stamp' : 'unconfirmed';
}

/**
 * Why a new plan on a workflow would be refused for what the workflow is, whoever asks:
 * - `asks_more`: it may ask for something other than an answer from its owner (an ask_secret or
 *   ask_human step), so no schedule may run it (`isSchedulableWorkflow`);
 * - `not_saved`: it is not in the workflow library;
 * - `awaits_stamp`: it waits for the owner to review its steps (`awaits_owner_stamp`). Only where
 *   the caller refuses that (`stampRefused`): the chat refuses it to anyone, the page only to the
 *   owner. `stampState` is read only then.
 * In this order, the order `task_create` refuses in. `POST /api/tasks` finds a workflow that is not
 * saved missing (404) before it asks this rule, so a reader for the page asks that first. The one rule
 * `task_create`, `POST /api/tasks` and a completed, paused plan's way ask (U-522).
 */
export type NewPlanRefusalKind = 'asks_more' | 'not_saved' | 'awaits_stamp';

export function newPlanRefusalKind(
  planned: Pick<PlannedPipeline, 'mode' | 'steps' | 'template'>,
  stampState: () => WorkflowStampState,
  stampRefused: boolean,
): NewPlanRefusalKind | null {
  if (!isSchedulableWorkflow(planned)) return 'asks_more';
  if (planned.template !== true) return 'not_saved';
  if (stampRefused && stampState() === 'awaits_owner_stamp') return 'awaits_stamp';
  return null;
}

/**
 * The stamp to write for `planned` at `at`, or null when the stamp it carries already holds: a
 * stamp over unchanged steps moves nothing, so the lists of the workflow's schedules, bound to
 * this digest, stay valid (`plan-stamp.ts`).
 */
export function nextWorkflowStamp(hasher: GrantHasher, planned: PlannedPipeline, at: string): WorkflowStamp | null {
  if (workflowStampHolds(hasher, planned)) return null;
  const { digest, binding } = workflowStampDigest(hasher, planned);
  return { at, digest, binding };
}

/** What a run reads the stamp's state from: the run history, which holds the engine's hash and
 *  the workflow's marks (`RunHistory.workflowStampState`). */
export interface WorkflowStampSource {
  getRunHistory(): { workflowStampState(planned: PlannedPipeline): WorkflowStampState } | null;
}

/** {@link workflowStampState} for `planned` as the engine holds it. Without a run history nothing holds. */
export function workflowStampStateOf(engine: WorkflowStampSource, planned: PlannedPipeline): WorkflowStampState {
  return engine.getRunHistory()?.workflowStampState(planned) ?? workflowStampState(null, planned, undefined);
}

/** Why a workflow that waits for the owner's stamp did not run. Read by the owner and by an agent. */
export function workflowAwaitsStampResult(id: string): string {
  return `Not run: workflow "${id}" waits for its owner to review its steps — they were set up or changed by someone you let in, or changed after you stamped them. Review its steps under Automation → Workflows and stamp them; it runs after that.`;
}

/** Why a webhook's event of a workflow that waits for the owner's stamp was dropped (the notice
 *  tables read it back, `worker-notices.ts`). */
export function WEBHOOK_AWAITS_STAMP_REASON(id: string): string {
  return webhookAwaitsStampReason(id);
}

/**
 * The runner's own check, asked of the workflow exactly as it reads it: no edit can fall
 * between it and the run (`runSavedWorkflow`'s `checkWorkflow`). Null: it may run.
 */
export function workflowStampRefusal(engine: WorkflowStampSource, planned: PlannedPipeline): string | null {
  const state = workflowStampStateOf(engine, planned);
  if (state === 'holds') return null;
  return state === 'awaits_owner_stamp'
    ? workflowAwaitsStampResult(planned.id)
    : `Not run: workflow "${planned.id}" needs first-run confirmation by the owner.`;
}

/**
 * The hosts a workflow's steps name, as its stamp preview shows the steps: the host of each web
 * address (`http://` or `https://`) in a step's task and in the text values of its literal call
 * (`input_template`), as the exact token a read is compared by, sorted. A bare name is not taken:
 * in a step's text `report.pdf` is a file far more often than a site. An address a parameter fills
 * in at run time (`{{params.url}}`, or one that holds a placeholder anywhere) is dropped whole, so
 * no part of it is read as a host. Only steps the stamp digest covers are read, so a list taken
 * from a definition holds as long as its stamp does.
 */
const WEB_ADDRESS = /\bhttps?:\/\/[^\s<>"'`]+/giu;

export function workflowStepHosts(planned: Pick<PlannedPipeline, 'steps'>): string[] {
  const texts: string[] = [];
  const leaves = (v: unknown): void => {
    if (typeof v === 'string') texts.push(v);
    else if (Array.isArray(v)) for (const x of v) leaves(x);
    else if (v !== null && typeof v === 'object') for (const x of Object.values(v)) leaves(x);
  };
  for (const s of Array.isArray(planned.steps) ? planned.steps : []) {
    if (typeof s?.task === 'string') texts.push(s.task);
    leaves(s?.input_template);
  }
  // Each placeholder goes with the whole run of text around it up to the next whitespace on either
  // side: an address with a part filled in at run time names no host the owner saw, not even the
  // rest of it, and a placeholder with spaces inside its braces (`{{ params.path }}`, which the
  // runtime fills too) takes its address with it. Found by the runtime's own reader
  // (`placeholders`) on the whole text, in time linear in it: step text has no length cap, and the
  // library reads this on every load. Each character is scanned at most twice: the walks stop at
  // the end of the last dropped run. Each text on its own, as the runtime fills each one: braces
  // opened in one step and closed in the next are no placeholder, and drop nothing either step names.
  const kept: string[] = [];
  for (const piece of texts) {
    let at = 0;
    for (const p of placeholders(piece)) {
      if (p.end <= at) continue;
      let from = p.start;
      while (from > at && !/\s/u.test(piece[from - 1]!)) from--;
      let to = p.end;
      while (to < piece.length && !/\s/u.test(piece[to]!)) to++;
      if (from > at) kept.push(piece.slice(at, from));
      kept.push(' ');
      at = to;
    }
    kept.push(piece.slice(at), '\n');
  }
  const text = kept.join('');
  const addresses = text.match(WEB_ADDRESS) ?? [];
  return [...targetsInText(addresses.join('\n')).host].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The hosts the stamp a definition carries lists (only the owner's confirm from the preview
 *  writes them), or none when it lists none or the list does not parse. Says nothing of whether
 *  the stamp holds: {@link stampedReadHosts} asks that. */
function stampListedHosts(planned: PlannedPipeline): string[] {
  const s = (planned as { stamp?: unknown }).stamp;
  if (s === null || typeof s !== 'object') return [];
  const hosts = (s as { hosts?: unknown }).hosts;
  if (!Array.isArray(hosts)) return [];
  const out: string[] = [];
  for (const h of hosts) {
    const name = typeof h === 'string' ? normalizeHostName(h) : null;
    if (name !== null) out.push(name);
  }
  return out;
}

/**
 * The hosts a run of `planned` may read from without asking, because the owner was shown them when
 * stamping its steps: those the stamp lists, while the stamp holds on exactly this object, and only
 * those the steps still name (a list is never wider than the text it was taken from). Undefined
 * when there are none.
 */
export function stampedReadHosts(hasher: GrantHasher | null, planned: PlannedPipeline): ReadonlySet<string> | undefined {
  if (!workflowStampHolds(hasher, planned)) return undefined;
  const named = new Set(workflowStepHosts(planned));
  const hosts = new Set(stampListedHosts(planned).filter((h) => named.has(h)));
  return hosts.size > 0 ? hosts : undefined;
}

/** A copy of `planned` carrying the owner's stamp over its steps as they are, at `at`. */
export function withOwnerStamp<T extends PlannedPipeline>(hasher: GrantHasher, planned: T, at: string): T {
  const { digest, binding } = workflowStampDigest(hasher, planned);
  return { ...planned, confirmedAt: at, stamp: { at, digest, binding } };
}
