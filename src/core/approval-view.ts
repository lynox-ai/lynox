/**
 * An approval entry as its card shows it: what the list route answers with, built from the
 * entry and the marks on the trigger and workflow it came from. Pure; the route reads the rows.
 *
 * The card carries the mail as it will go out, what the owner should weigh before sending it
 * (a mass send, a reply to someone the original did not name, a run that read foreign content),
 * where it came from, who set that up, and a code for how it ended. It never carries the
 * entry's hashed keys (dedup, family), its binding, or the stored result: those hold recipients
 * and subjects in a form that can be enumerated, or a provider's text that can name a recipient.
 * The card is built field by field from an allowlist, so a column added to the entry later
 * does not reach it.
 */

import { originCardMail } from './origin-notices.js';
import type { ApprovalEntry, ApprovalKind, ApprovalOrigin, ApprovalListScope, ApprovalSource, ApprovalStatus, StoredAddress, StoredContactCheck, StoredSenderCheck } from './approval-store.js';
import { isMandateTag, MANDATE_TAG_PREFIX, principalTag, unhandledPrincipal, type RequestPrincipal, isErasedMandateEmail } from './request-principal.js';
import { recipientSpread } from '../integrations/mail/send-core.js';
import { isOwnMark } from './foreign-marks.js';

/** Whose list is read: the owner sees every entry, a mandate only the ones filed under its own grant. */
export type ApprovalScope =
  | { readonly viewer: 'owner' }
  /** `tag` is the mandate's own tag (`principalTag`): a mark stamped with it is the reader's own,
   *  whichever of its grants stamped it (see {@link markGrantIn}). */
  | { readonly viewer: 'mandate'; readonly mandateId: string; readonly tag: string };

/**
 * The scope a principal reads the list in, or null when it reads nothing: a mandate whose login
 * names no grant (its entries cannot be told from another grant's), and any principal that is
 * neither the owner nor a mandate. Entries are matched by grant id, never by the mandate's tag:
 * a later grant for the same address is another grant and does not see the earlier one's
 * entries. A mark on what it does see is named by tag (see {@link markGrantIn}).
 */
export function approvalScopeOf(p: RequestPrincipal): ApprovalScope | null {
  switch (p.kind) {
    case 'owner': return { viewer: 'owner' };
    case 'mandate': return typeof p.mandateId === 'string' && p.mandateId !== '' ? { viewer: 'mandate', mandateId: p.mandateId, tag: principalTag(p) } : null;
    case 'cp-admin': return null;
    default: return unhandledPrincipal(p);
  }
}

/** The store's filter for a scope: the owner reads every entry, a mandate its own grant's. */
export function listScopeOf(scope: ApprovalScope): ApprovalListScope {
  return scope.viewer === 'owner' ? { kind: 'all' } : { kind: 'grant', mandateId: scope.mandateId };
}

/**
 * How an entry ended, as a code; null while it is open. Read from the stored result's reason or
 * the decision's, only when it is one of these; anything else is `other`. The result's text is
 * never passed on: a provider's error can name a recipient.
 */
export const APPROVAL_OUTCOMES = [
  'sent', 'discarded', 'moved_to_chat', 'mandate_ended', 'cleared_unknown',
  // The executor's reasons.
  'not_executable', 'checksum', 'mail_unavailable', 'account_not_configured', 'receive_only', 'account_changed',
  'sending_address_unavailable', 'dedup_window', 'deadline_before_send', 'trail_unavailable', 'send_timeout',
  'send_threw', 'executor_error', 'invalid_recipients', 'secret_in_body', 'cancelled', 'queued', 'rate_limit',
  'provider_error',
  // The sweep's reasons.
  'stale_claim', 'ttl', 'claim_window', 'flag_off', 'send_limit', 'retry',
  'other',
] as const;
export type ApprovalOutcome = (typeof APPROVAL_OUTCOMES)[number];
const OUTCOME_SET: ReadonlySet<string> = new Set(APPROVAL_OUTCOMES);

/**
 * The reasons a `failed` entry's draft may be loaded into the owner's chat to write it again. Each
 * is given before the provider is called: a send that threw or timed out ends `unknown`
 * (`approval-executor.ts`). The reason stored is the last attempt's; an entry that met
 * `dedup_window` on an earlier attempt is marked and not loaded either (`approvalResultSawDedup`).
 * Left out, though nothing went out either: `checksum` and
 * `not_executable` (the content is not what was filed, or is gone), `secret_in_body` (the body
 * holds something like a credential, which would reach the model), `dedup_window` (a matching
 * mail to the same people went out shortly before), `queued` (queued elsewhere, it may still go
 * out), and `other`. A list, not exclusions: a reason added later loads nothing until named here.
 */
export const APPROVAL_REWRITABLE_OUTCOMES: readonly ApprovalOutcome[] = [
  'account_not_configured', 'receive_only', 'account_changed', 'mandate_ended', 'invalid_recipients', 'rate_limit',
  'cancelled', 'mail_unavailable', 'sending_address_unavailable', 'deadline_before_send', 'trail_unavailable',
  'executor_error',
];

const DECIDED_OUTCOME: ReadonlyMap<string, ApprovalOutcome> = new Map([
  ['owner', 'discarded'],
  ['moved_to_chat', 'moved_to_chat'],
  ['mandate_ended', 'mandate_ended'],
  ['cleared_unknown', 'cleared_unknown'],
]);

/** The reason code in a stored result (`{ reason: … }`), or `other`. */
function resultReason(resultJson: string | null): ApprovalOutcome {
  if (resultJson === null) return 'other';
  let v: unknown;
  try { v = JSON.parse(resultJson); } catch { return 'other'; }
  if (typeof v !== 'object' || v === null) return 'other';
  const reason = (v as Record<string, unknown>)['reason'];
  return typeof reason === 'string' && OUTCOME_SET.has(reason) ? reason as ApprovalOutcome : 'other';
}

export function approvalOutcome(entry: Pick<ApprovalEntry, 'status' | 'resultJson' | 'decidedReason'>): ApprovalOutcome | null {
  switch (entry.status) {
    case 'pending': case 'approved': case 'executing': return null;
    case 'done': return 'sent';
    case 'rejected': return DECIDED_OUTCOME.get(entry.decidedReason ?? '') ?? 'other';
    case 'failed': case 'unknown': case 'expired': return resultReason(entry.resultJson);
    default: return 'other';
  }
}

/** The addresses in a stored list or a comma-joined string, trimmed and lower-cased. */
const comparable = (a: string): string => a.trim().toLowerCase();

/**
 * Whether a reply goes to someone the original did not name: its To or Cc holds an address
 * that is not among the original's From, To, Cc and Reply-To (a reply goes to the Reply-To by
 * default). An entry filed before the Reply-To was stored is compared without it. Always false
 * for a new mail, which has no original.
 */
export function replyRecipientDiffers(entry: Pick<ApprovalEntry, 'filing'>): boolean {
  const f = entry.filing;
  if (f === null || f.kind !== 'mail_reply') return false;
  const o = f.payload.original;
  const known = new Set([...o.from.split(','), ...o.to, ...o.cc, ...(o.replyTo ?? [])].map(comparable).filter((a) => a !== ''));
  return [...f.payload.to, ...f.payload.cc].some((a) => !known.has(comparable(a.address)));
}

/**
 * The plain addresses in a stored sender line: each comma-separated part that holds an address,
 * taken from inside its angle brackets when a display name precedes it, also when a comment in
 * parentheses follows them. A comma inside quotes does not split. Parts without an `@` (a display
 * name split at a bare comma) are dropped.
 */
export function plainAddresses(line: string): string[] {
  return line.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)
    .map((part) => {
      const bracketed = /<([^<>]*)>\s*(?:\([^()]*\)\s*)*$/.exec(part);
      return (bracketed !== null ? bracketed[1]! : part).trim();
    })
    .filter((a) => a.includes('@'));
}

/** The original's Reply-To addresses a reply goes to, when they are not its sender's. */
export interface ReplyToElsewhere {
  /** Each address in the reply's To or Cc that the original named as its Reply-To and not as its From. */
  replyTo: string[];
  /** The original's From addresses. */
  from: string[];
}

/**
 * Whether a reply goes to a Reply-To address of the original that is not the original's sender:
 * every address of the reply's To and Cc that is among the original's Reply-To and is not its
 * first From address, compared whole and case-insensitively (an address at the sender's
 * domain is still another address). Null for a new mail, for an original filed before its
 * Reply-To was stored, and when no such address is among the reply's recipients.
 */
export function replyToElsewhere(entry: Pick<ApprovalEntry, 'filing'>): ReplyToElsewhere | null {
  const f = entry.filing;
  if (f === null || f.kind !== 'mail_reply') return null;
  const o = f.payload.original;
  if (o.replyTo === undefined) return null;
  // The sender is the first From address, the same one a direct reply falls back to; a second
  // From address is not taken as the sender, so a Reply-To naming it still shows.
  const from = plainAddresses(o.from).slice(0, 1);
  const fromSet = new Set(from.map(comparable));
  const replyToSet = new Set(o.replyTo.flatMap(plainAddresses).map(comparable));
  const seen = new Set<string>();
  const hits: string[] = [];
  for (const a of [...f.payload.to, ...f.payload.cc]) {
    const key = comparable(a.address);
    if (seen.has(key) || !replyToSet.has(key) || fromSet.has(key)) continue;
    seen.add(key);
    hits.push(a.address.trim());
  }
  return hits.length === 0 ? null : { replyTo: hits, from };
}

/** A mandate's mark on the trigger or workflow an entry came from. */
export interface SetupMarks {
  /** The creating request's tag, and its grant id when that was a mandate. */
  createdBy: string | null;
  createdMandateId: string | null;
  /** The last mandate that changed it, and its grant id. */
  mandateEditor: string | null;
  mandateEditorId: string | null;
  /** Whether the owner took the creator's or the editor's mark over (`plan-takeover.ts`). */
  creatorCovered: boolean;
  editorCovered: boolean;
}

/**
 * A line on the card about who set the entry up. `set_up_by`: a mandate created the trigger or
 * the workflow; `last_changed_by`: a mandate changed it last; `test_run_by`: the entry was filed
 * for a mandate whose mark is on neither, so the run was its own try.
 */
export interface SetupLine {
  kind: 'set_up_by' | 'last_changed_by' | 'test_run_by';
  name: string;
  /** The owner took this mark over: the same line, said with "taken over" (never a second line). */
  takenOver: boolean;
}

interface Mark { kind: 'set_up_by' | 'last_changed_by'; tag: string; mandateId: string | null; takenOver: boolean }

function marksOf(m: SetupMarks | undefined): Mark[] {
  if (m === undefined) return [];
  const out: Mark[] = [];
  if (isMandateTag(m.createdBy)) out.push({ kind: 'set_up_by', tag: m.createdBy!, mandateId: m.createdMandateId, takenOver: m.creatorCovered });
  if (isMandateTag(m.mandateEditor)) out.push({ kind: 'last_changed_by', tag: m.mandateEditor!, mandateId: m.mandateEditorId, takenOver: m.editorCovered });
  return out;
}

/** How a mandate is named: by its grant id and its tag, which `nameOf` turns into a name. */
export type MandateNamer = (mandateId: string | null, tag: string | null) => string;

/** The grant a mark counts as in a scope, from its stored grant id and tag. */
export type MarkGrant = (mandateId: string | null, tag: string | null) => string | null;

/**
 * The grant a mark counts as for a reader. A mark stamped with a mandate's own tag is its own,
 * whichever grant for that address stamped it, or none: it counts as the grant the mandate reads
 * under. Which marks are its own is {@link isOwnMark}, the rule a helper's trigger fields are
 * masked by. Every other mark, and every mark the owner reads, keeps the grant id it was
 * stored with (the owner tells a person's grants apart).
 */
export function markGrantIn(scope: ApprovalScope): MarkGrant {
  if (scope.viewer !== 'mandate') return (mandateId) => mandateId;
  return (mandateId, tag) => (isOwnMark(tag, scope.tag) ? scope.mandateId : mandateId);
}

/**
 * Who set an entry up, from stored columns only. An entry filed for a mandate always names that
 * mandate: as the one who set it up or changed it last when its grant's mark is on the trigger
 * or the workflow, otherwise as the one whose test run it was. The marks of every other mandate
 * follow as lines of their own. The owner's own setup has no line.
 */
export function setupLines(
  entry: Pick<ApprovalEntry, 'mandateId' | 'createdBy'>,
  trigger: SetupMarks | undefined,
  workflow: SetupMarks | undefined,
  nameOf: MandateNamer,
  grantOf: MarkGrant = (mandateId) => mandateId,
): SetupLine[] {
  // Each mark under the grant it counts as for the reader, so a person's two grants are one line
  // to themselves and the entry's own mark is found under either.
  const marks = [...marksOf(trigger), ...marksOf(workflow)].map((m) => ({ ...m, mandateId: grantOf(m.mandateId, m.tag) }));
  const lines: SetupLine[] = [];
  const seen = new Set<string>();
  const add = (kind: SetupLine['kind'], mandateId: string | null, tag: string | null, takenOver: boolean): void => {
    const key = `${kind}\u0000${mandateId ?? `tag:${tag ?? ''}`}`;
    if (seen.has(key)) return;
    seen.add(key);
    lines.push({ kind, name: nameOf(mandateId, tag), takenOver });
  };
  const forMandate = entry.mandateId !== null || isMandateTag(entry.createdBy);
  const own = (m: Mark): boolean => entry.mandateId !== null && m.mandateId === entry.mandateId;
  if (forMandate) {
    const matching = marks.filter(own);
    if (matching.length === 0) add('test_run_by', entry.mandateId, entry.createdBy, false);
    for (const m of matching) add(m.kind, entry.mandateId, entry.createdBy, m.takenOver);
  }
  for (const m of marks) if (!own(m)) add(m.kind, m.mandateId, m.tag, m.takenOver);
  return lines;
}

/** The address in a mandate tag, or null when the tag names no mandate. */
export function mandateAddressOf(tag: string | null): string | null {
  return isMandateTag(tag) ? tag!.slice(MANDATE_TAG_PREFIX.length) : null;
}

/** The name of a mandate that has neither a name it may be shown under nor an address. */
export const UNNAMED_MANDATE = 'unnamed mandate';

/** The name of a mandate a person erasure took the address of. */
export const ERASED_MANDATE = 'deleted person';

/**
 * How a mandate is named to another mandate: not by its name, not by its address. A mandate
 * learns that a mark is not its own, never whose it is (as the workflow library does).
 */
export const OTHER_MANDATE = 'other mandate';

/**
 * How a mark without a grant id and with another tag is named to a mandate: an older row from
 * before grant ids were stored. It is not the mandate's own; like another grant's mark, it says
 * not whose (the word differs only because no grant is known).
 */
export const SOME_MANDATE = 'some mandate';

/** The name a grant was last shown under in the actor trail, or null when it has none. */
export type DisplayNameOf = (mandateId: string) => string | null;

/**
 * How a scope names a mandate: by the name its grant was shown under, else by the address in
 * its tag, else {@link UNNAMED_MANDATE}, never by the raw grant id. The owner sees every grant's
 * name. A mandate sees its own so: a mark of its grant, or one stamped with its own tag by an
 * earlier or later grant for the same address (named as its own grant). Another grant's mark it
 * sees as {@link OTHER_MANDATE}, and a mark with another tag and no grant id as
 * {@link SOME_MANDATE}.
 */
export function mandateNamer(scope: ApprovalScope, displayNameOf: DisplayNameOf): MandateNamer {
  const grantOf = markGrantIn(scope);
  return (markId, tag) => {
    // A mark of the reader's own tag counts as its own grant and is named from that grant, never
    // from the one that stamped it.
    const mandateId = grantOf(markId, tag);
    if (scope.viewer === 'mandate' && mandateId === null) return SOME_MANDATE;
    if (scope.viewer === 'mandate' && mandateId !== scope.mandateId) return OTHER_MANDATE;
    // A person an erasure took the address of is not named by the name the audit kept either.
    const address = mandateAddressOf(tag);
    if (isErasedMandateEmail(address)) return ERASED_MANDATE;
    const display = mandateId !== null ? displayNameOf(mandateId) : null;
    if (display !== null && display !== '') return display;
    return address ?? UNNAMED_MANDATE;
  };
}

export interface ApprovalCardMail {
  accountId: string;
  from: string;
  to: StoredAddress[];
  cc: StoredAddress[];
  bcc: StoredAddress[];
  subject: string;
  bodyText: string;
  /** For a reply: the mail it answers. `senderCheck`: the receiving server's check of its sender
   *  when the reply was filed; absent on an entry filed before it was stored. */
  original?: { from: string; subject: string; date: string; senderCheck?: StoredSenderCheck | undefined } | undefined;
  /** For a reply filed with bexio connected: per recipient, whether it stood there as a contact. */
  bexioContacts?: StoredContactCheck[] | undefined;
}

export interface ApprovalCard {
  id: string;
  kind: ApprovalKind;
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  executedAt: string | null;
  /** Milliseconds since filing, at the time of the read. */
  ageMs: number;
  /** What an approval presents. The owner's only: a mandate cannot decide. */
  checksum?: string | undefined;
  /** False for an entry this engine cannot send (unknown origin, unreadable payload, tombstone). */
  executable: boolean;
  /** The content was removed; the entry stays only to refuse the same mail again. */
  tombstoned: boolean;
  /** Why an approved entry waits: the send limit, or a retry after a failure that sent nothing. */
  held: 'send_limit' | 'retry' | null;
  /** Null when the payload is gone or does not read. */
  mail: ApprovalCardMail | null;
  massSend: boolean;
  recipientDiffers: boolean;
  /** For a reply that goes to the original's Reply-To where that is not its sender; else null. */
  replyToElsewhere: ReplyToElsewhere | null;
  afterUntrusted: boolean;
  /** Which sentence the card shows when `afterUntrusted` (U-209); null when it is not. */
  afterUntrustedBy: 'run' | 'instruction' | 'both' | null;
  /** Where the recipients the owner did not name come from, as the card's line in each language
   *  (`originCardMail`); null when every recipient was owner-known, or on a record from before. */
  targetOrigin: { de: string; en: string } | null;
  origin: { source: ApprovalSource; triggerId: string; runId: string; threadId?: string | undefined; eventId?: string | undefined } | null;
  outcome: ApprovalOutcome | null;
  setup: SetupLine[];
  /** The thread "Im Chat ändern" continues, or null for a new chat. The owner's only. */
  chatThreadId: string | null;
}

export interface ApprovalCardSources {
  scope: ApprovalScope;
  /** The marks on the origin trigger and on the workflow it runs; undefined when there is none. */
  trigger?: SetupMarks | undefined;
  workflow?: SetupMarks | undefined;
  /** The trail's name for a grant; which grants the card may name by it is the scope's to say. */
  displayNameOf: DisplayNameOf;
  now: number;
  /** Who opened a thread, whether it is contained, and whether a run in it has not ended yet; or
   *  undefined when there is no such thread. */
  threadOf?: ((threadId: string) => { createdBy: string | null; contained: boolean; runActive: boolean } | undefined) | undefined;
}

const copyAddresses = (list: ReadonlyArray<StoredAddress>): StoredAddress[] =>
  list.map((a) => (a.name !== undefined ? { name: a.name, address: a.address } : { address: a.address }));

function cardMail(entry: ApprovalEntry): ApprovalCardMail | null {
  const f = entry.filing;
  if (f === null) return null;
  const p = f.payload;
  const common = {
    accountId: p.accountId, from: p.fromAddress, to: copyAddresses(p.to), cc: copyAddresses(p.cc),
    subject: p.subject, bodyText: p.bodyText,
  };
  if (f.kind === 'mail_reply') {
    const r = f.payload;
    return {
      ...common, bcc: [],
      original: {
        from: r.original.from, subject: r.original.subject, date: r.original.date,
        ...(r.original.senderCheck !== undefined ? { senderCheck: r.original.senderCheck } : {}),
      },
      ...(r.bexioContacts !== undefined
        ? { bexioContacts: r.bexioContacts.map((c) => (c.names !== undefined ? { address: c.address, found: c.found, names: [...c.names] } : { address: c.address, found: c.found })) }
        : {}),
    };
  }
  return { ...common, bcc: copyAddresses(f.payload.bcc) };
}

/**
 * The thread "Im Chat ändern" continues: the run's own thread, when the run was a task's in a
 * thread the owner opened and the owner filed the entry. Everything else opens a new chat — a
 * workflow run has no thread, and continuing a mandate's thread would put the owner's turn into
 * a conversation the mandate's run had, foreign content included. A contained thread may not
 * send mail, so changing the draft there could not end in a send: a new chat. A thread that is
 * gone, or a reader that cannot say who opened it, also means a new chat. So does a thread a run
 * is still at work in: a run that filed goes on and writes its answer there, and a second session
 * on the same thread would interleave with it. Once the run has ended, the thread is continued.
 */
export function approvalChatThread(
  entry: Pick<ApprovalEntry, 'origin' | 'mandateId' | 'createdBy'>,
  threadOf: ApprovalCardSources['threadOf'],
): string | null {
  const o = entry.origin;
  if (o === null || o.source !== 'task' || o.threadId === undefined || o.threadId === '') return null;
  if (entry.mandateId !== null || isMandateTag(entry.createdBy)) return null;
  const thread = threadOf?.(o.threadId);
  if (thread === undefined || isMandateTag(thread.createdBy) || thread.contained || thread.runActive) return null;
  return o.threadId;
}

/**
 * Whether a run in a thread has not ended, as the card's `threadOf` reports it. When nothing can
 * tell — no run history, or a read that fails — it reads as at work, and the card offers a new
 * chat rather than a thread a run may still write to. A failed read is not logged.
 */
export function threadRunActive(
  runs: { hasActiveRunInSession(sessionId: string): boolean } | null,
  threadId: string,
): boolean {
  if (runs === null) return true;
  try {
    return runs.hasActiveRunInSession(threadId);
  } catch {
    return true;
  }
}

/** The side of `afterUntrusted` a stored origin records. A record filed before the sides were
 *  stored carries none and reads as the run's own, the sentence it was shown with. */
function untrustedBy(o: ApprovalOrigin | null | undefined): 'run' | 'instruction' | 'both' | null {
  if (o?.afterUntrusted !== true) return null;
  if (o.instructionUntrusted !== true) return 'run';
  return o.runUntrusted === true ? 'both' : 'instruction';
}

/** The card for one entry, as the scope may see it. */
export function approvalCard(entry: ApprovalEntry, src: ApprovalCardSources): ApprovalCard {
  const mail = cardMail(entry);
  const o = entry.origin;
  const created = Date.parse(entry.createdAt);
  return {
    id: entry.id,
    kind: entry.kind,
    status: entry.status,
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt,
    decidedAt: entry.decidedAt,
    executedAt: entry.executedAt,
    ageMs: Number.isFinite(created) ? Math.max(0, src.now - created) : 0,
    ...(src.scope.viewer === 'owner' ? { checksum: entry.checksum } : {}),
    executable: entry.executable,
    tombstoned: entry.tombstonedAt !== null,
    held: entry.heldReason === 'send_limit' || entry.heldReason === 'retry' ? entry.heldReason : null,
    mail,
    massSend: mail !== null && recipientSpread([...mail.to, ...mail.cc, ...mail.bcc]).isMassSend,
    recipientDiffers: replyRecipientDiffers(entry),
    replyToElsewhere: replyToElsewhere(entry),
    afterUntrusted: o?.afterUntrusted === true,
    afterUntrustedBy: untrustedBy(o),
    targetOrigin: o?.targetOrigin === undefined ? null : { de: originCardMail(o.targetOrigin.origin, 'de'), en: originCardMail(o.targetOrigin.origin, 'en') },
    origin: o === null ? null : {
      source: o.source, triggerId: o.triggerId, runId: o.runId,
      ...(o.threadId !== undefined ? { threadId: o.threadId } : {}),
      ...(o.eventId !== undefined ? { eventId: o.eventId } : {}),
    },
    outcome: approvalOutcome(entry),
    setup: setupLines(entry, src.trigger, src.workflow, mandateNamer(src.scope, src.displayNameOf), markGrantIn(src.scope)),
    chatThreadId: src.scope.viewer === 'owner' ? approvalChatThread(entry, src.threadOf) : null,
  };
}
