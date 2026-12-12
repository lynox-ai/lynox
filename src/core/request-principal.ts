/**
 * Who sent a request — the principal an HTTP request acts as.
 *
 * The owner of the instance, or a person the owner let in for a bounded time (a
 * mandate). Until the recipient's login puts a principal into the session, every
 * authenticated request is the owner, so everything that reads this behaves as it
 * did before. The rules that read it are the ones that must hold the moment a
 * second kind of principal exists: only the owner stamps a schedule or approves a
 * run, and a schedule a mandate created or changed runs only after the owner
 * stamped it.
 *
 * A principal is stored on rows as a TAG: `owner`, `cp-admin`, or `mandate:<address>`. The
 * address is the mandate's identity across its renewals — not its id — so a person
 * who sets up and later accompanies the same account stays the same author.
 *
 * `cp-admin` is the control plane's admin bearer on an instance it provisioned (PRD
 * cp-admin-line §3.1). It is neither the owner nor a mandate: it reaches only the routes
 * registered for it, and every rule below names what it gets. A rule that asks "is this the
 * owner?" refuses it; a rule that reads a mandate's fields must not see it. The rules in this file
 * that tell the kinds apart switch on `kind` with a `never` check, so a new kind does not compile
 * until each of them is decided.
 */
export type RequestPrincipal =
  | { readonly kind: 'owner' }
  | {
      readonly kind: 'mandate';
      readonly email: string;
      /** How the mandate is shown (one line, as the control plane folded it). For the actor
       *  trail only; identity, tags and comparisons stay on `email`. */
      readonly display?: string | undefined;
      /** Which grant this login came from. For the actor trail, and the key the engine
       *  records the mandate's end under (`mandate-ends.ts`). */
      readonly mandateId?: string | undefined;
      /** When the mandate itself ends, unix seconds, as the web UI signed it into the session
       *  (not the session's own end, which comes much sooner). Absent in a cookie minted
       *  before the web UI signed it. */
      readonly mandateExp?: number | undefined;
    }
  | { readonly kind: 'cp-admin' };

/** The prefix every mandate tag carries; the due query matches on it in SQL. */
export const MANDATE_TAG_PREFIX = 'mandate:';

/** The tag of the control plane's admin bearer. Never a mandate tag, never the owner's. */
export const CP_ADMIN_TAG = 'cp-admin';

export const OWNER_PRINCIPAL: RequestPrincipal = Object.freeze({ kind: 'owner' as const });

export const CP_ADMIN_PRINCIPAL: RequestPrincipal = Object.freeze({ kind: 'cp-admin' as const });

/** Fails the compile where a switch over `RequestPrincipal['kind']` leaves a kind out. */
export function unhandledPrincipal(p: never): never {
  throw new Error(`Unhandled principal kind: ${String((p as { kind?: unknown }).kind)}`);
}

export function isOwnerPrincipal(p: RequestPrincipal): boolean {
  return p.kind === 'owner';
}

/** The grant id of a mandate principal, or undefined for any other kind and for a mandate whose
 *  login named none. A row stores it beside the principal's tag, and only from the same
 *  principal, so a tag never carries another mandate's grant. */
export function mandateIdOf(p: RequestPrincipal): string | undefined {
  return p.kind === 'mandate' ? p.mandateId : undefined;
}

/** The tag a row records for who created, changed or stamped it. */
export function principalTag(p: RequestPrincipal): string {
  switch (p.kind) {
    case 'owner': return 'owner';
    case 'mandate': return `${MANDATE_TAG_PREFIX}${p.email}`;
    case 'cp-admin': return CP_ADMIN_TAG;
    default: return unhandledPrincipal(p);
  }
}

/** The prefix of the tag a trigger's run writes with (`runAuthorTag`). */
export const TRIGGER_AUTHOR_PREFIX = 'trigger:';
/** The prefix of the tag a workflow step writes with (`workflowAuthorTag`). */
export const WORKFLOW_AUTHOR_PREFIX = 'workflow:';

/**
 * The tag a run's own writes carry: the message it persists as its typed turn, and every row
 * it writes into the data store. A run a trigger started carries `trigger:<id>` whoever the
 * trigger runs for, the owner included: nobody typed that turn, and a later check must not
 * read it as something the owner wrote. Every other run carries its principal's tag. A trigger
 * named by its origin alone still gets the trigger tag, with `unknown` for the id.
 */
export function runAuthorTag(principal: RequestPrincipal, run?: { triggerId?: string | undefined; triggerOrigin?: string | undefined } | undefined): string {
  if (run?.triggerId !== undefined || run?.triggerOrigin !== undefined) return `${TRIGGER_AUTHOR_PREFIX}${run.triggerId ?? 'unknown'}`;
  return principalTag(principal);
}

/** The tag a workflow step's writes carry: never `owner`, whoever started the workflow. */
export function workflowAuthorTag(runId: string | undefined): string {
  return `${WORKFLOW_AUTHOR_PREFIX}${runId ?? 'unknown'}`;
}

/** The tag a run under the owner's principal records on a trigger when the run's author is not known. */
export const UNKNOWN_RUN_TAG = 'unknown';

/**
 * The writer a trigger records in `text_by` when the model wrote its title or description through
 * a tool. It names no principal: whoever's turn it was, the words are the model's, and a surface
 * that shows the text says so. A person who enters the text over the API is recorded by
 * {@link principalTag} instead.
 */
export const MODEL_TEXT_AUTHOR = 'lynox';

/**
 * Whether a recorded tag names a run rather than a person: a trigger's run, a workflow step, or a
 * run whose author is not known. A trigger such a run created or rewrote acts for the owner (it is
 * not someone else's plan), but its instruction is not words the owner wrote
 * ({@link ownerInstructionCounts}), and the owner's stamp does not make it so
 * (`TriggerStore.setConfirmedAt`).
 */
export function isRunTag(tag: string | null | undefined): boolean {
  return typeof tag === 'string'
    && (tag.startsWith(TRIGGER_AUTHOR_PREFIX) || tag.startsWith(WORKFLOW_AUTHOR_PREFIX) || tag === UNKNOWN_RUN_TAG);
}

/**
 * Whether a trigger waits for the owner's stamp because a mandate created or last changed
 * it (PRD customer-granted-operator-access §3.12, §3.13). Pure and exported so the rule is
 * asserted directly; the due query, the dispatch backstops and the task manager's schedule
 * writes all apply it. The last party decides — `edited_by` when set, the creator
 * otherwise — and an owner's stamp makes the owner that party (TriggerStore.setConfirmedAt).
 */
export function mandateNeedsOwnerStamp(t: { confirmed_at?: string | undefined; created_by?: string | undefined; edited_by?: string | undefined }): boolean {
  return !t.confirmed_at && isMandateTag(t.edited_by ?? t.created_by);
}

/** Whether a recorded tag names a mandate. A missing tag (a row from before tags, or one
 *  the engine itself wrote) is not a mandate. */
export function isMandateTag(tag: string | null | undefined): boolean {
  return typeof tag === 'string' && tag.startsWith(MANDATE_TAG_PREFIX);
}

/**
 * What a person erasure writes in place of the address of a person with access, in a plan's marks
 * and in a pause's record: this mark and the grant id, never an address. An address always holds
 * an `@` and the pseudonym never does, so neither can be read as the other.
 */
export const ERASED_MANDATE_MARK = '~';

/**
 * Whether a mandate's address, as a mark or a pause's record holds it, is a pseudonym a person
 * erasure wrote. Every output to the owner gives no address for it: one test for every place an
 * address leaves the engine.
 */
export function isErasedMandateEmail(email: string | null | undefined): boolean {
  return typeof email === 'string' && email.startsWith(ERASED_MANDATE_MARK) && !email.includes('@');
}

/** The pseudonym for one access, by its grant: two accesses of one person stay two. A grant id
 *  that is missing, or that could read as an address, gives the bare mark. */
export function erasedMandateEmail(grantId: string | null | undefined): string {
  return ERASED_MANDATE_MARK + (typeof grantId === 'string' && !grantId.includes('@') ? grantId : '');
}

/** A mandate's address as an output may name it: none for a pseudonym. */
export function shownMandateEmail(email: string): string {
  return isErasedMandateEmail(email) ? '' : email;
}

/**
 * Who wrote a plan's text (`text_by`) as an output to the owner may name it: a pseudonym's tag
 * becomes the prefix and the bare mark, so the heading can say a deleted person wrote it without
 * the grant id. Any other value is passed as it is.
 */
export function shownTextBy(tag: string): string {
  return isMandateTag(tag) && isErasedMandateEmail(tag.slice(MANDATE_TAG_PREFIX.length)) ? MANDATE_TAG_PREFIX + ERASED_MANDATE_MARK : tag;
}

/** A tag as an output may name it: a pseudonym's tag keeps the prefix and loses the rest. */
export function shownMandateTag(tag: string): string {
  return isMandateTag(tag) && isErasedMandateEmail(tag.slice(MANDATE_TAG_PREFIX.length)) ? MANDATE_TAG_PREFIX : tag;
}

/**
 * Whether a plan was set up or last changed by someone other than the owner: the last mandate
 * that changed it, else its creator. The owner's stamp and the owner's later edit leave
 * `mandate_editor` as it is, and so the text as written (PRD customer-granted-operator-access B6).
 * Fail-closed: any tag but the owner's (or none: a row from before tags, or the owner's agent)
 * counts. A run's tag ({@link isRunTag}) is not someone else: such a run acted under the owner's
 * principal, and a trigger it created is the owner's plan, as it was when that left no tag.
 */
export function setUpByOther(t: { created_by?: string | null | undefined; mandate_editor?: string | null | undefined }): boolean {
  const tag = t.mandate_editor ?? t.created_by;
  return !(tag === undefined || tag === null || tag === principalTag(OWNER_PRINCIPAL) || isRunTag(tag));
}

/** A mandate's address an escalation title or a diagnosis may name, and whether it set the plan up or changed it. */
export interface ShownMandate { readonly address: string; readonly changed: boolean }

/** A plain address: what an owner types when letting someone in. Anything else is not shown. */
const SHOWN_ADDRESS = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})+$/;

/**
 * The mandate an escalation's title may name: who changed the plan, if a mandate other
 * than its creator did, else the mandate that set it up. The engine sets these tags from the
 * grant, so the address is not the helper's text. `undefined` for a plan no mandate set up or
 * changed, an unknown tag, or an address of another shape; the title then says "someone you let in".
 */
export function shownMandate(t: { created_by?: string | null | undefined; mandate_editor?: string | null | undefined }): ShownMandate | undefined {
  const editor = t.mandate_editor ?? undefined;
  const changed = editor !== undefined && editor !== t.created_by;
  const tag = changed ? editor : t.created_by;
  if (tag === undefined || tag === null || !isMandateTag(tag)) return undefined;
  const address = tag.slice(MANDATE_TAG_PREFIX.length);
  return address.length <= 254 && SHOWN_ADDRESS.test(address) ? { address, changed } : undefined;
}

/**
 * Whether a request's principal may act on a row by who created it (PRD
 * customer-granted-operator-access §3.13 E1, E2, E7, E9, B6: a mandate reaches only what it set
 * up). The owner reaches every row. A mandate reaches a row only when the row records that very
 * mandate; a row with no tag, or the tag `owner`, is the owner's, since everything written before
 * tags existed was. A row that does not exist (`undefined`) belongs to no mandate: a mandate is
 * refused, so asking about something missing never reads as "its own".
 */
export function ownedBy(row: { readonly created_by?: string | null | undefined } | undefined, p: RequestPrincipal): boolean {
  switch (p.kind) {
    case 'owner': return true;
    case 'mandate': return row !== undefined && row.created_by === principalTag(p);
    // The control plane owns no row: it creates none on the routes it reaches.
    case 'cp-admin': return false;
    default: return unhandledPrincipal(p);
  }
}

/**
 * Whether a mandate's grant has ended, asked where only the grant's id is at hand (a release, a
 * question, a connection a mandate made): when there is no id, or the grant is not live. The rule
 * {@link principalHasEnded} applies to a mandate, so a place that holds an id and not a principal
 * asks the same question.
 */
export function grantHasEnded(mandateId: string | null | undefined, isLive: (mandateId: string) => boolean): boolean {
  return mandateId === undefined || mandateId === null || !isLive(mandateId);
}

/**
 * Whether the grant a principal acts under has ended (PRD customer-granted-operator-access
 * §3.13 B8): never for the owner; for a mandate, when it names no grant or its grant is not
 * live. A mandate without a grant cannot be told apart from an ended one, so it counts as
 * ended, and so does the control plane's admin bearer, which acts under no grant. `isLive` is
 * `MandateEnds.isLive`.
 */
export function principalHasEnded(p: RequestPrincipal, isLive: (mandateId: string) => boolean): boolean {
  switch (p.kind) {
    case 'owner': return false;
    case 'mandate': return grantHasEnded(p.mandateId, isLive);
    // It acts under no grant, so it counts as ended, like a mandate that names none: nothing that
    // asks for a live grant passes for it.
    case 'cp-admin': return true;
    default: return unhandledPrincipal(p);
  }
}

/**
 * Who shaped a plan, as its row records it: a trigger's columns, or a workflow's in the same
 * names. `mandate_editor` is the last mandate that changed the plan; neither the owner's stamp nor
 * the owner's edit replaces it, so a plan a mandate shaped still names that mandate after the
 * owner stamped it (`edited_by` then names the owner, which is why it is not read here).
 *
 * `covered_*` are the marks the owner took over (`plan-takeover.ts`), as they stood. They are
 * required, not optional, so that a literal that leaves them out does not compile: a reader that
 * missed them would count a taken-over mandate as a member again. Built through
 * {@link planAuthorshipOf} and {@link planAuthorshipOfWorkflow}.
 */
export interface PlanAuthorship {
  readonly created_by?: string | null | undefined;
  readonly created_mandate_id?: string | null | undefined;
  readonly created_at?: string | null | undefined;
  readonly mandate_editor?: string | null | undefined;
  readonly mandate_editor_id?: string | null | undefined;
  readonly mandate_edited_at?: string | null | undefined;
  readonly covered_created_by: string | null | undefined;
  readonly covered_created_id: string | null | undefined;
  readonly covered_created_at: string | null | undefined;
  readonly covered_edited_by: string | null | undefined;
  readonly covered_edited_id: string | null | undefined;
  readonly covered_edited_at: string | null | undefined;
}

/** The authorship columns of a row, in `PlanAuthorship`'s names, with the covered marks. */
export interface PlanAuthorshipRow {
  readonly created_by?: string | null | undefined;
  readonly created_mandate_id?: string | null | undefined;
  readonly created_at?: string | null | undefined;
  readonly mandate_editor?: string | null | undefined;
  readonly mandate_editor_id?: string | null | undefined;
  readonly mandate_edited_at?: string | null | undefined;
  readonly covered_created_by?: string | null | undefined;
  readonly covered_created_id?: string | null | undefined;
  readonly covered_created_at?: string | null | undefined;
  readonly covered_edited_by?: string | null | undefined;
  readonly covered_edited_id?: string | null | undefined;
  readonly covered_edited_at?: string | null | undefined;
}

/** A trigger's or a workflow's row as a {@link PlanAuthorship}: a missing covered mark is none. */
export function planAuthorshipOf(r: PlanAuthorshipRow): PlanAuthorship {
  return {
    created_by: r.created_by ?? null, created_mandate_id: r.created_mandate_id ?? null, created_at: r.created_at ?? null,
    mandate_editor: r.mandate_editor ?? null, mandate_editor_id: r.mandate_editor_id ?? null, mandate_edited_at: r.mandate_edited_at ?? null,
    covered_created_by: r.covered_created_by ?? null, covered_created_id: r.covered_created_id ?? null, covered_created_at: r.covered_created_at ?? null,
    covered_edited_by: r.covered_edited_by ?? null, covered_edited_id: r.covered_edited_id ?? null, covered_edited_at: r.covered_edited_at ?? null,
  };
}

/** A workflow's authorship as `WorkflowStore.authorship` returns it, as a {@link PlanAuthorship}. */
export function planAuthorshipOfWorkflow(a: {
  readonly createdBy: string | null; readonly createdMandateId: string | null; readonly createdAt: string | null;
  readonly mandateEditor: string | null; readonly mandateEditorId: string | null; readonly mandateEditedAt: string | null;
  readonly coveredCreatedBy: string | null; readonly coveredCreatedId: string | null; readonly coveredCreatedAt: string | null;
  readonly coveredEditedBy: string | null; readonly coveredEditedId: string | null; readonly coveredEditedAt: string | null;
}): PlanAuthorship {
  return {
    created_by: a.createdBy, created_mandate_id: a.createdMandateId, created_at: a.createdAt,
    mandate_editor: a.mandateEditor, mandate_editor_id: a.mandateEditorId, mandate_edited_at: a.mandateEditedAt,
    covered_created_by: a.coveredCreatedBy, covered_created_id: a.coveredCreatedId, covered_created_at: a.coveredCreatedAt,
    covered_edited_by: a.coveredEditedBy, covered_edited_id: a.coveredEditedId, covered_edited_at: a.coveredEditedAt,
  };
}

/** Whether a mark is the one the owner took over: tag, grant id and time all equal, null-safe. */
function sameMark(tag: string | null | undefined, id: string | null | undefined, at: string | null | undefined,
  ctag: string | null | undefined, cid: string | null | undefined, cat: string | null | undefined): boolean {
  return (tag ?? null) !== null && (tag ?? null) === (ctag ?? null) && (id ?? null) === (cid ?? null) && (at ?? null) === (cat ?? null);
}

/** Whether the editor mark of this side is covered by the owner's takeover. */
export function editorCovered(a: PlanAuthorship): boolean {
  return sameMark(a.mandate_editor, a.mandate_editor_id, a.mandate_edited_at, a.covered_edited_by, a.covered_edited_id, a.covered_edited_at);
}

/** Whether the creator mark of this side is covered by the owner's takeover. */
export function creatorCovered(a: PlanAuthorship): boolean {
  return sameMark(a.created_by, a.created_mandate_id, a.created_at, a.covered_created_by, a.covered_created_id, a.covered_created_at);
}

/** The mandate a plan names, and when it last shaped the plan. */
export interface PlanMandate {
  readonly principal: Extract<RequestPrincipal, { kind: 'mandate' }>;
  /** Unix milliseconds; `-Infinity` when the row records no time (a change from before the
   *  column), so such a mark loses to any dated one. */
  readonly at: number;
}

function mandateOfTag(tag: string, mandateId: string | null | undefined): Extract<RequestPrincipal, { kind: 'mandate' }> {
  return { kind: 'mandate', email: tag.slice(MANDATE_TAG_PREFIX.length), ...(mandateId ? { mandateId } : {}) };
}

/** SQLite writes `YYYY-MM-DD HH:MM:SS` in UTC without a zone; an ISO string carries its own. */
function planTime(at: string | null | undefined): number {
  if (typeof at !== 'string' || at === '') return -Infinity;
  const t = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(at) ? `${at.replace(' ', 'T')}Z` : at);
  return Number.isNaN(t) ? -Infinity : t;
}

/**
 * The mandate a plan runs for: the last mandate that changed it, else the mandate that
 * created it, else none (the owner's plan). A mark the owner took over (`covered_*`) is skipped:
 * the takeover covers every mark of a side at once, so a covered side is the owner's. A mark
 * without a grant id keeps its principal with `mandateId` absent, which {@link principalHasEnded}
 * counts as ended: such a plan cannot be told live, so it does not run.
 */
export function planMandate(a: PlanAuthorship): PlanMandate | undefined {
  if (isMandateTag(a.mandate_editor) && !editorCovered(a)) return { principal: mandateOfTag(a.mandate_editor!, a.mandate_editor_id), at: planTime(a.mandate_edited_at) };
  if (isMandateTag(a.created_by) && !creatorCovered(a)) return { principal: mandateOfTag(a.created_by!, a.created_mandate_id), at: planTime(a.created_at) };
  return undefined;
}

/**
 * The one person with access an event's report goes to beside the owner: the mandate that created
 * the trigger, by its grant id, while the owner has not taken that mark over. Only the owner hears
 * it when another mandate changed the trigger since (a different grant id, not taken over), and
 * whenever a mark cannot be read whole: a creator or editor tag without its grant id, a grant id
 * without its tag, or an owner's copy of the creator mark that does not match it. Ids are compared,
 * never tags: a tag names an address, which a new grant can carry again.
 */
export function eventMandate(a: PlanAuthorship): Extract<RequestPrincipal, { kind: 'mandate' }> | undefined {
  const creatorId = a.created_mandate_id;
  if (!isMandateTag(a.created_by) || typeof creatorId !== 'string' || creatorId === '') return undefined;
  if (creatorCovered(a)) return undefined;
  if ((a.covered_created_by ?? null) !== null || (a.covered_created_id ?? null) !== null || (a.covered_created_at ?? null) !== null) return undefined;
  if ((a.mandate_editor ?? null) !== null || (a.mandate_editor_id ?? null) !== null) {
    const editorId = a.mandate_editor_id;
    if (!isMandateTag(a.mandate_editor) || typeof editorId !== 'string' || editorId === '') return undefined;
    if (!editorCovered(a) && editorId !== creatorId) return undefined;
  }
  return mandateOfTag(a.created_by!, creatorId);
}

/**
 * Which mandates a plan's run depends on, and which of them it runs for. A schedule names one
 * mandate, the workflow it runs may name another; the run goes ahead only while EVERY one of them
 * is live, so a mandate whose access ended cannot keep acting through a plan someone else touched
 * last. The one it runs for is the member that changed the plan last; a tie goes to the schedule.
 * No member: the owner's plan, `of` absent.
 */
export function planMembers(trigger: PlanMandate | undefined, workflow: PlanMandate | undefined): { readonly of?: PlanMandate['principal']; readonly members: readonly PlanMandate['principal'][] } {
  const marks = [trigger, workflow].filter((m): m is PlanMandate => m !== undefined);
  if (marks.length === 0) return { members: [] };
  const last = marks.reduce((a, b) => (b.at > a.at ? b : a));
  return { of: last.principal, members: marks.map((m) => m.principal) };
}

/**
 * The principal a recorded tag names, for a run that resumes after its request is gone. Only
 * ever narrows: a mandate tag gives the mandate (whose runs carry the tool lock), the control
 * plane's tag the control plane, anything else the owner. Never a proof of a hand: nothing that
 * grants a hand run may read it.
 */
export function principalFromTag(tag: string | null | undefined): RequestPrincipal {
  if (tag === CP_ADMIN_TAG) return CP_ADMIN_PRINCIPAL;
  return isMandateTag(tag) ? { kind: 'mandate', email: tag!.slice(MANDATE_TAG_PREFIX.length) } : OWNER_PRINCIPAL;
}

/**
 * Whether a trigger's instruction (its title and description) counts as words the owner wrote,
 * so the send targets it names are owner-known in that trigger's own run. Only when the owner set
 * it up (`created_by`), no turn that had read outside content created or rewrote it
 * (`created_untrusted`, which an edit only adds to), no mandate ever changed it
 * (`mandate_editor`, which only a mandate's change writes and nothing clears: neither the owner's
 * later edit nor a confirmation takes it back, since confirming agrees to the run, not to its
 * targets), and the last party that changed it is the owner. A trigger from before these columns
 * names no creator and does not count, nor does one a run created or last rewrote: its tag is the
 * run's ({@link isRunTag}). What its run reads or produces never counts.
 */
export function ownerInstructionCounts(t: {
  readonly created_by?: string | null | undefined;
  readonly created_untrusted?: string | null | undefined;
  readonly edited_by?: string | null | undefined;
  readonly mandate_editor?: string | null | undefined;
}): boolean {
  const untrusted = t.created_untrusted;
  return t.created_by === principalTag(OWNER_PRINCIPAL)
    && (untrusted === undefined || untrusted === null || untrusted === '' || untrusted === 'none')
    && (t.mandate_editor === undefined || t.mandate_editor === null)
    && (t.edited_by === undefined || t.edited_by === null || t.edited_by === principalTag(OWNER_PRINCIPAL));
}
