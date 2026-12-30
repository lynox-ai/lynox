/**
 * What a run is told when a request of it would carry a token of a connection someone else made
 * with their own login (`memberConnectionRefusal`), collected for the run's end. The refusal is a
 * tool result, and a model that reads it may well finish its turn and report success; a scheduled
 * run would then end ✓ and the owner never learn why nothing reached the provider. So the line
 * that says it is noted where it is produced, and the worker ends the run with it.
 *
 * Outside a collecting run a note goes nowhere: a chat turn reads the refusal itself, and a saved
 * workflow's report picks the line up by its prefix (`collectWriteNotes`).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { registerRunScope } from './detached-context.js';
import type { ApiProfile } from './api-store.js';
import type { MandateEnds } from './mandate-ends.js';
import type { NoticeLanguage } from './notice-language.js';
import { memberRefusalCase, memberRefusalOwnerNote, memberRefusalText, sharedRefreshOwnerNote, sharedRefreshRefusal, type OwnerNote } from './profile-secret-view.js';
import { isOwnerPrincipal, type RequestPrincipal } from './request-principal.js';
import type { RecordedRunOf, RunRefusedLines } from '../types/pipeline.js';

/** Start of the line a member connection's refusal is written as. */
export const MEMBER_CONNECTION_PREFIX = 'Connection not used:';

/**
 * `triggers.last_run_member_notes` when a result may hold member-connection lines that were never
 * stored apart (`last_run_withheld`): set by the v112 migration and by a store erasure that removes
 * the lines. Carries nothing of the lines themselves; the next run end writes the column anew.
 */
export const MEMBER_LINES_WITHHELD = '{"withheld":true}';

/**
 * A run's collector. `notes`: the lines as recorded under its result (English, the owner's
 * wording where there is one, UX-065); `said`: each line in German, for a push in the owner's
 * language. `plan`: the trigger's title, which the owner's line names.
 */
interface Collector {
  readonly notes: Set<string>;
  readonly said: Map<string, string>;
  readonly plan: string | undefined;
  /** The collector of the run this one runs in, given each line as it is noted (`forward`). */
  readonly parent: Collector | undefined;
}

const collecting = new AsyncLocalStorage<Collector>();
registerRunScope(collecting);

/**
 * Run `fn` with a collector for the member-connection lines its requests produce. `forward`: each
 * line also goes to the collector of the run in progress as it is noted, not once `fn` ends, so a
 * run that stops waiting for `fn` (`raceRunAbort`) still ends with the lines noted until then.
 */
export function runCollectingMemberNotes<T>(fn: () => Promise<T>, plan?: string, opts?: { readonly forward: true }): { notes: ReadonlySet<string>; said: ReadonlyMap<string, string>; done: Promise<T> } {
  const collector: Collector = { notes: new Set(), said: new Map(), plan, parent: opts?.forward === true ? collecting.getStore() : undefined };
  return { notes: collector.notes, said: collector.said, done: collecting.run(collector, fn) };
}

/** The lines noted so far in the run in progress, as recorded; none outside one. */
export function currentMemberNotes(): readonly string[] {
  return [...(collecting.getStore()?.notes ?? [])];
}

/** The same lines in `language`, for the push: the German of a line is its owner's wording. */
export function currentMemberNotesIn(language: NoticeLanguage): readonly string[] {
  const store = collecting.getStore();
  if (store === undefined) return [];
  return [...store.notes].map((l) => (language === 'de' ? store.said.get(l) ?? l : l));
}

/**
 * How a run ends once it noted member-connection lines: they go under its result, and a run that
 * would end as a success instead halts — it did not reach the provider, and what is missing is
 * the owner's to give, so a retry would only meet the same refusal. Unchanged without notes.
 */
export function withMemberNotes<S extends string>(result: string, status: S, notes: readonly string[]): { result: string; status: S | 'halted' } {
  if (notes.length === 0) return { result, status };
  return { result: `${result}\n${notes.map((l) => `• ${l}`).join('\n')}`, status: status === 'success' ? 'halted' : status };
}

/**
 * Whether the last run ended `halted` on these same lines, as a run that finished with them is
 * recorded, so the owner was told them once already. Asked only for a run that finished with
 * lines: a real halt is told whatever the run before noted (its reason is its own).
 */
export function memberNotesRepeat(last: { last_run_status?: string | null | undefined; last_run_member_notes?: readonly string[] | undefined }, notes: readonly string[]): boolean {
  return notes.length > 0 && last.last_run_status === 'halted' && notes.every((l) => last.last_run_member_notes?.includes(l) === true);
}

/** Whether {@link runEndFor} can read a run's end otherwise than its result: it has lines, a mark that it may hold some, or refused steps. */
export function hasMemberEnd(row: { last_run_member_notes?: readonly string[] | undefined; last_run_withheld?: true | undefined; last_run_refused?: RunRefusedLines | undefined }): boolean {
  return (row.last_run_member_notes ?? []).length > 0 || row.last_run_withheld === true || row.last_run_refused !== undefined;
}

/**
 * `triggers.last_run_member_notes` for a run end: its lines as an array, or, with refused steps, an
 * object that holds both (`{"lines": […], "owner": …, "named": …, "hidden": …, "read": true,
 * "forMandate": …, "runOf": …}`); for a run that records whose workflow it ran (`runOf`) without
 * refused steps, `{"lines": […], "runOf": …}`, also with no line; null for none of these. No migration. The object is read whole only by an engine that
 * knows it. With lines it also holds them joined as `migrated`, the key every engine from before
 * reads as lines (`memberNotesOf`): a release without the mark reads any other object as no line, so
 * after a rollback anyone but the owner would read the result whole, the owner's block included;
 * with the lines read, they read the sentence.
 */
export function memberNotesColumn(lines: readonly string[], refused: RunRefusedLines | undefined, runOf?: RecordedRunOf): string | null {
  // Whose workflow the run ran (`RecordedRunOf`) rides in the same object; without refused steps as
  // `{"lines": […], "migrated": …, "runOf": …}`: every engine from before reads its lines from
  // `migrated`; with no line an engine with the mark reads it as the mark.
  const of = runOf !== undefined ? { runOf } : {};
  const migrated = lines.length > 0 ? { migrated: lines.join('\n\u2022 ') } : {};
  if (refused !== undefined) {
    return JSON.stringify({ lines, ...migrated, owner: refused.owner, named: refused.named, hidden: refused.hidden, ...(refused.read === true ? { read: true } : {}), ...(refused.forMandate !== undefined ? { forMandate: refused.forMandate } : {}), ...of });
  }
  if (runOf !== undefined) return JSON.stringify({ lines, ...migrated, ...of });
  return lines.length > 0 ? JSON.stringify(lines) : null;
}

/** The mark (`MEMBER_LINES_WITHHELD`), keeping whose workflow the run ran where one was recorded. */
export function withheldColumn(runOf: RecordedRunOf | undefined): string {
  return runOf === undefined ? MEMBER_LINES_WITHHELD : JSON.stringify({ withheld: true, runOf });
}

/**
 * Whose workflow a stored run end records (`memberNotesColumn`); undefined where none is. A value
 * that is there but not exactly one of the known ones reads as `unreadable`: fail-closed.
 */
export function runOfColumn(parsed: object): RecordedRunOf | undefined {
  if (!('runOf' in parsed)) return undefined;
  const v = (parsed as { runOf?: unknown }).runOf;
  return v === 'workflow' || v === 'owner' ? v : 'unreadable';
}

/**
 * The refused steps of an object a run end stored (`memberNotesColumn`), with its lines; undefined
 * for any object that is not that form whole, which the caller reads as the mark.
 */
export function refusedOfColumn(parsed: object): { lines: string[]; refused: RunRefusedLines } | undefined {
  const o = parsed as { lines?: unknown; owner?: unknown; named?: unknown; hidden?: unknown; read?: unknown; forMandate?: unknown };
  const textOrNull = (v: unknown): v is string | null => v === null || (typeof v === 'string' && v !== '');
  if (!Array.isArray(o.lines) || !o.lines.every((l): l is string => typeof l === 'string')) return undefined;
  if (typeof o.owner !== 'string' || o.owner === '' || !textOrNull(o.named) || !textOrNull(o.hidden)) return undefined;
  if (o.read !== undefined && o.read !== true) return undefined;
  if (o.forMandate !== undefined && (typeof o.forMandate !== 'string' || o.forMandate === '')) return undefined;
  return { lines: o.lines, refused: { owner: o.owner, named: o.named, hidden: o.hidden, ...(o.read === true ? { read: true as const } : {}), ...(typeof o.forMandate === 'string' ? { forMandate: o.forMandate } : {}) } };
}

/**
 * Whether `reader` is the person a trigger's last run was for: the grant recorded at the run's end
 * (`forMandate`, the grant its push went to). Read from the run, not from the plan as it stands: a
 * person with access who edits the plan after the run is not who that run was for. None recorded:
 * nobody.
 */
export function runIsFor(reader: RequestPrincipal, refused: RunRefusedLines | undefined): boolean {
  return reader.kind === 'mandate' && reader.mandateId !== undefined && refused?.forMandate === reader.mandateId;
}

/** Who reads a run's end ({@link runEndFor}), and lynox's sentences in the instance's notice language. */
export interface RunEndReader {
  readonly owner: boolean;
  /** The reader is the person the run is for ({@link runIsFor}): they read the refused steps with plan and target. */
  readonly runFor: boolean;
  /** The fixed sentence for the end (`endForMandates`). */
  readonly forMandates: string;
  /** What the person the run is for was pushed after a refused page, without the run's text (`taskReadRefusedOwnerReport`). */
  readonly readRefusedReport: string;
}

/**
 * A run's end as `reader` reads it, on every reader of a trigger (the trigger routes, `task_list`).
 * The owner reads it as {@link lastRunResultFor} gives it: the result as stored. Anyone else, for a
 * run with refused steps, never the owner's lines: they name who set the plan up, a target from what
 * the run read, and the owner's way out. They read the lines the push gave them instead
 * (`grantRunNotice`), with plan and target only as the person the run is for:
 * - with member-connection lines: the fixed sentence, then the nameless lines, as the push says it;
 * - after a refused page (`read`): the sentence the push said without the run's text, then their
 *   lines, and nothing of the result, which may repeat the page's host;
 * - otherwise the result with the owner's block replaced by their lines. A block not found exactly
 *   once (a result cut short, erased, or rewritten) gives the fixed sentence, never the result.
 */
export function runEndFor(
  row: { last_run_result?: string | null | undefined; last_run_member_notes?: readonly string[] | undefined; last_run_withheld?: true | undefined; last_run_refused?: RunRefusedLines | undefined },
  reader: RunEndReader,
): string | undefined {
  return runEndRead(row, reader).text;
}

/**
 * {@link runEndFor} with whose text it gives. `own`: lynox's alone, a fixed sentence and lynox's
 * lines, with nothing of the run's result; false wherever any of the result is in it, and for the
 * named line after a refused page, which carries a recipient from what the run read.
 */
export interface RunEndText {
  readonly text: string | undefined;
  readonly own: boolean;
}

function runEndRead(row: Parameters<typeof runEndFor>[0], reader: RunEndReader): RunEndText {
  const refused = row.last_run_refused;
  const lynox = (text: string): RunEndText => ({ text, own: true });
  if (!hasMemberEnd(row)) return { text: row.last_run_result ?? undefined, own: false };
  if (reader.owner) return { text: lastRunResultFor(row, true, reader.forMandates), own: false };
  // Anyone else, without refused steps: an end with lines or the mark reads as the sentence alone
  // (`lastRunResultFor`).
  if (refused === undefined) return lynox(reader.forMandates);
  // A workflow's block is stored bulleted, as its result holds it; an agent run's bare.
  const bullets = (lines: string | null): string | null => (lines === null ? null : lines.split('\n').map((l) => (l.startsWith('\u2022 ') ? l : `\u2022 ${l}`)).join('\n'));
  if ((row.last_run_member_notes ?? []).length > 0) {
    const hidden = bullets(refused.hidden);
    return lynox(hidden === null ? reader.forMandates : `${reader.forMandates}\n${hidden}`);
  }
  const theirs = reader.runFor ? refused.named : refused.hidden;
  // The person the run is for reads `named`, which carries a recipient lynox found in what the run
  // read: text from outside, so not lynox's alone. Only the nameless lines are.
  if (refused.read === true) {
    const text = theirs === null ? reader.readRefusedReport : `${reader.readRefusedReport}\n\n${theirs}`;
    return theirs === null || theirs === refused.hidden ? lynox(text) : { text, own: false };
  }
  const result = row.last_run_result ?? '';
  const at = result.indexOf(refused.owner);
  if (at < 0 || result.indexOf(refused.owner, at + 1) >= 0) return lynox(reader.forMandates);
  // The result itself, with the owner's block replaced: the run's text, not lynox's.
  return { text: `${result.slice(0, at)}${theirs ?? ''}${result.slice(at + refused.owner.length)}`, own: false };
}

/**
 * A run's end as `reader` reads it. The lines are stored apart from the result
 * (`last_run_member_notes`): the owner reads the result with its lines under it, as the run ended.
 * Anyone else reads, for an end with lines, `forMandates` in place of the result: the lines name
 * another member, their provider and profile, and the result is the model's reply, which the
 * refusal it read tells to say the same (`memberRefusalText`). The same for a result with the mark
 * that it may hold lines (`last_run_withheld`), where the caller passes the sentence that claims no
 * refused connection (`runEndForMandates`): the owner reads that result as stored. An end with
 * neither is the result, for every reader.
 */
export function lastRunResultFor(
  row: { last_run_result?: string | null | undefined; last_run_member_notes?: readonly string[] | undefined; last_run_withheld?: true | undefined },
  owner: boolean,
  forMandates: string,
): string | undefined {
  const notes = row.last_run_member_notes ?? [];
  const result = row.last_run_result ?? undefined;
  // A result that may still hold lines never stored apart (`last_run_withheld`): the owner reads it
  // as stored, with nothing added; anyone else the sentence.
  if (notes.length === 0) return owner || row.last_run_withheld !== true ? result : forMandates;
  if (!owner) return forMandates;
  return withMemberNotes(result ?? '', 'other', notes).result;
}

/**
 * {@link runEndFor} as `principal` reads a trigger's last run: the one function both readers of a
 * trigger call (the trigger routes, `task_list`). `sentences`: lynox's, in the instance's notice
 * language, for this row (`endForMandates`, `taskReadRefusedOwnerReport`).
 */
export function runEndAs(
  row: Parameters<typeof runEndFor>[0],
  principal: RequestPrincipal,
  sentences: { readonly forMandates: string; readonly readRefusedReport: string },
): string | undefined {
  return runEndShownAs(row, principal, sentences).text;
}

/** {@link runEndAs} with whose text it gives ({@link RunEndText}): a reader that withholds a run's text keeps lynox's. */
export function runEndShownAs(
  row: Parameters<typeof runEndFor>[0],
  principal: RequestPrincipal,
  sentences: { readonly forMandates: string; readonly readRefusedReport: string },
): RunEndText {
  return runEndRead(row, { owner: isOwnerPrincipal(principal), runFor: runIsFor(principal, row.last_run_refused), ...sentences });
}

/** Whether a run in progress collects the lines itself, so a report that also picks them up
 *  from tool results (`collectWriteNotes`) leaves them to it instead of listing them twice. */
export function collectingMemberNotes(): boolean {
  return collecting.getStore() !== undefined;
}

/**
 * Run `fn` outside the collector of the run in progress. For a step that is no request of the
 * run: the renewal before a request, whose refusal leaves the request going out on the stored
 * token, and which one run starts for every run waiting on the same profile.
 */
export function outsideMemberNotes<T>(fn: () => T): T {
  return collecting.exit(fn);
}

/**
 * Record `line` for the run in progress; nothing outside one. `owner`: the owner's wording of it,
 * given the run's plan, recorded in its place (the model keeps `line`); without one, or where it
 * gives none, the line itself is recorded, in both languages.
 */
export function noteMemberConnection(line: string, owner?: (plan: string | undefined) => OwnerNote | null): void {
  const store = collecting.getStore();
  if (store === undefined) return;
  const note = owner?.(store.plan) ?? null;
  const recorded = note?.en ?? line;
  const said = note?.de ?? line;
  for (let at: Collector | undefined = store; at !== undefined; at = at.parent) {
    at.notes.add(recorded);
    if (!at.said.has(recorded)) at.said.set(recorded, said);
  }
}

/** Pass the lines of an inner collector on to the run in progress, each with its German. */
export function relayMemberNotes(inner: { notes: ReadonlySet<string>; said: ReadonlyMap<string, string> }): void {
  for (const line of inner.notes) noteMemberConnection(line, () => ({ en: line, de: inner.said.get(line) ?? line }));
}

/**
 * The refusal of a request through `profile` that would carry a token of someone else's own
 * login, noted for the run, or null when the request may go on. Called where a token is about to
 * be sent, never where one is only looked at: a check that a slot holds something is no request.
 */
export function refuseMemberConnection(
  profile: ApiProfile,
  reader: RequestPrincipal,
  ends: Pick<MandateEnds, 'isLive'> | null,
  mode: 'read' | 'write' = 'read',
): string | null {
  const text = noteMemberRefusal(profile, reader, ends, mode);
  return text === null ? null : `${MEMBER_CONNECTION_PREFIX} ${text}`;
}

/**
 * The refusal's own words ({@link memberRefusalText}) for a refusal that is said in a sentence of
 * its own, not as a request's (a save that was not made), noted for the run as the request's is,
 * or null when nothing is refused. The note is the same prefixed line a request's refusal records,
 * with the same owner's wording.
 */
export function noteMemberRefusal(
  profile: ApiProfile,
  reader: RequestPrincipal,
  ends: Pick<MandateEnds, 'isLive'> | null,
  mode: 'read' | 'write' = 'read',
): string | null {
  const refusal = memberRefusalCase(profile, reader, ends, mode);
  if (refusal === null) return null;
  const text = memberRefusalText(refusal);
  noteMemberConnection(`${MEMBER_CONNECTION_PREFIX} ${text}`, (plan) => memberRefusalOwnerNote(refusal, plan));
  return text;
}

/**
 * The refusal of a token exchange through `via`, whose refresh slot belongs to `holder`, a
 * member's own-login connection: for every reader, the member included (`sharedRefreshRefusal`).
 * A reader the holder's own refusal covers is told that one.
 */
export function refuseSharedRefresh(
  holder: ApiProfile,
  via: ApiProfile,
  reader: RequestPrincipal,
  ends: Pick<MandateEnds, 'isLive'> | null,
): string {
  const theirs = refuseMemberConnection(holder, reader, ends, 'write');
  if (theirs !== null) return theirs;
  const line = `${MEMBER_CONNECTION_PREFIX} ${sharedRefreshRefusal(holder, via)}`;
  noteMemberConnection(line, (plan) => sharedRefreshOwnerNote(holder, via, plan));
  return line;
}
